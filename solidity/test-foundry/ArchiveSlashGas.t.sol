// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawActionsArchive.sol";
import "../contracts/CawChallengeRelay.sol";
import "../contracts/MockLayerZeroEndpoint.sol";
import {Origin} from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";

contract ArchiveSlashGasHarness is CawActionsArchive {
    constructor(address ep, address pe) CawActionsArchive(ep, pe) {}

    function harnessInjectSubmissionWithClaims(
        uint256 submissionId,
        address submitter,
        uint32 networkId,
        uint64 startCp,
        uint64 endCp
    ) external {
        submissions[submissionId] = Submission({
            submitter: submitter,
            merkleRoot: bytes32(uint256(1)),
            networkId: networkId,
            startCheckpointId: startCp,
            endCheckpointId: endCp,
            finalizedAt: uint64(block.timestamp + CHALLENGE_PERIOD),
            status: Status.PENDING,
            dataCommitment: bytes32(0)
        });
        for (uint64 cp = startCp; cp <= endCp; cp++) {
            _checkpointClaimed[networkId][cp] = submissionId;
        }
        validatorSubmissions[submitter].push(submissionId);
        validatorSubmissionsIndexPlusOne[submissionId] = validatorSubmissions[submitter].length;
        pendingCount[submitter] += 1;
    }

    function harnessSimulateLzReceive(
        Origin calldata origin,
        bytes calldata payload,
        bytes calldata extraData
    ) external {
        _lzReceive(origin, bytes32(uint256(1)), payload, address(0), extraData);
    }
}

abstract contract ArchiveSlashGasBase is Test {
    ArchiveSlashGasHarness archive;
    CawChallengeRelay relay;
    MockLayerZeroEndpoint lzEp;
    address pathwayExpander = makeAddr("pathwayExpander");
    address attacker = makeAddr("attacker");
    address relayer = makeAddr("relayer");
    uint32 constant NETWORK_ID = 1;
    uint32 constant L2_EID = 40245;

    function _baseSetUp() internal {
        lzEp = new MockLayerZeroEndpoint(L2_EID);
        archive = new ArchiveSlashGasHarness(address(lzEp), pathwayExpander);
        relay = new CawChallengeRelay(address(lzEp), address(1), pathwayExpander);
        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        archive.deposit{value: 0.05 ether}();
    }
}

/// @notice Cold-storage gas measurement for an 8-checkpoint non-existence slash.
///         Submissions are populated in setUp() so the slash runs against cold slots.
contract ArchiveSlashGas8CpColdTest is ArchiveSlashGasBase {
    function setUp() public {
        _baseSetUp();
        archive.harnessInjectSubmissionWithClaims(1, attacker, NETWORK_ID, 11, 18);
    }

    function test_nonExistence_slashes_8_checkpoints_within_NONEXIST_GAS_cold() public {
        uint256 gasLimit = relay.NONEXIST_GAS();
        Origin memory origin = Origin({srcEid: L2_EID, sender: bytes32(uint256(1)), nonce: 1});
        bytes memory payload = abi.encode(uint8(2), uint256(1), NETWORK_ID, uint256(5), relayer);

        uint256 g0 = gasleft();
        archive.harnessSimulateLzReceive{gas: gasLimit}(origin, payload, "");
        uint256 gasUsed = g0 - gasleft();
        emit log_named_uint("8 cp cold gasUsed (lazy release)", gasUsed);

        assertLt(gasUsed, gasLimit, "8 cp cold slash must fit inside relay.NONEXIST_GAS()");
        (, , , , , , CawActionsArchive.Status status, ) = archive.submissions(1);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.SLASHED));
        assertEq(archive.stakes(attacker), 0);
        // View helpers reflect released claim + active cooldown
        assertEq(archive.checkpointClaimed(NETWORK_ID, 11), 0);
        assertEq(archive.checkpointClaimReopensAt(NETWORK_ID, 11), uint64(block.timestamp + archive.CLAIM_COOLDOWN()));
        assertFalse(archive.isRangeAvailable(NETWORK_ID, 11, 18));

        // After cooldown expires, range becomes available again
        vm.warp(block.timestamp + archive.CLAIM_COOLDOWN());
        assertTrue(archive.isRangeAvailable(NETWORK_ID, 11, 18));
    }
}

/// @notice Cold-storage gas measurement for the worst-case 16 full submissions (4,096 cp).
///         Submissions are populated in setUp() so the slash runs against cold slots.
contract ArchiveSlashGas16FullColdTest is ArchiveSlashGasBase {
    function setUp() public {
        _baseSetUp();
        for (uint256 i = 1; i <= 16; i++) {
            uint64 startCp = uint64((i - 1) * 256 + 1);
            archive.harnessInjectSubmissionWithClaims(i, attacker, NETWORK_ID, startCp, startCp + 255);
        }
    }

    function test_nonExistence_slashes_16_full_submissions_4096_cp_within_NONEXIST_GAS_cold() public {
        uint256 gasLimit = relay.NONEXIST_GAS();
        Origin memory origin = Origin({srcEid: L2_EID, sender: bytes32(uint256(1)), nonce: 1});
        bytes memory payload = abi.encode(uint8(2), uint256(1), NETWORK_ID, uint256(0), relayer);

        uint256 g0 = gasleft();
        archive.harnessSimulateLzReceive{gas: gasLimit}(origin, payload, "");
        uint256 gasUsed = g0 - gasleft();
        emit log_named_uint("16 full submissions (4096 cp) cold gasUsed (lazy release)", gasUsed);

        assertLt(gasUsed, gasLimit, "Worst-case 16 full submissions (cold) must fit inside relay.NONEXIST_GAS()");
        for (uint256 i = 1; i <= 16; i++) {
            (, , , , , , CawActionsArchive.Status status, ) = archive.submissions(i);
            assertEq(uint8(status), uint8(CawActionsArchive.Status.SLASHED));
        }
        assertEq(archive.stakes(attacker), 0);
        assertEq(archive.checkpointClaimed(NETWORK_ID, 1), 0);
        assertEq(archive.checkpointClaimed(NETWORK_ID, 4096), 0);
        assertFalse(archive.isRangeAvailable(NETWORK_ID, 1, 10));

        vm.warp(block.timestamp + archive.CLAIM_COOLDOWN());
        assertTrue(archive.isRangeAvailable(NETWORK_ID, 1, 10));
    }
}

contract ArchiveSlashGasTest is ArchiveSlashGasBase {
    function setUp() public {
        _baseSetUp();
    }

    function test_reclaim_after_slash_cooldown_by_another_validator() public {
        address validatorB = makeAddr("validatorB");
        vm.deal(validatorB, 1 ether);
        vm.prank(validatorB);
        archive.deposit{value: 0.05 ether}();

        // 1. Validator A claims cp 1..1
        archive.harnessInjectSubmissionWithClaims(1, attacker, NETWORK_ID, 1, 1);
        assertEq(archive.checkpointClaimed(NETWORK_ID, 1), 1);

        // 2. Validator A is slashed
        Origin memory origin = Origin({srcEid: L2_EID, sender: bytes32(uint256(1)), nonce: 1});
        bytes memory payload = abi.encode(uint8(2), uint256(1), NETWORK_ID, uint256(0), relayer);
        archive.harnessSimulateLzReceive{gas: relay.NONEXIST_GAS()}(origin, payload, "");

        // Minimal valid packedActions for 1 checkpoint (uint16 count + 32 actions * 25 zero bytes)
        bytes memory oneCpPacked = abi.encodePacked(uint16(32), new bytes(32 * 25));
        bytes32[] memory oneCpR = new bytes32[](32);

        // 3. During cooldown, Validator B's submitReplication must revert with "Claim cooldown"
        vm.prank(validatorB);
        vm.expectRevert("Claim cooldown");
        archive.submitReplication(NETWORK_ID, 1, 1, oneCpPacked, oneCpR, bytes32(uint256(2)), bytes32(0));

        // 4. After cooldown expires, Validator B's submitReplication succeeds
        vm.warp(block.timestamp + archive.CLAIM_COOLDOWN());
        vm.prank(validatorB);
        archive.submitReplication(NETWORK_ID, 1, 1, oneCpPacked, oneCpR, bytes32(uint256(2)), bytes32(0));

        // 5. New submission cleanly owns cp 1; old SLASHED submission does not interfere
        uint256 newSid = archive.checkpointClaimed(NETWORK_ID, 1);
        assertGt(newSid, 0);
        assertFalse(archive.isRangeAvailable(NETWORK_ID, 1, 1));
        (address subB, , , , , , CawActionsArchive.Status statusB, ) = archive.submissions(newSid);
        assertEq(subB, validatorB);
        assertEq(uint8(statusB), uint8(CawActionsArchive.Status.PENDING));
    }

    function test_multiple_slashes_same_checkpoint_updates_cooldown() public {
        address validatorB = makeAddr("validatorB");
        address validatorC = makeAddr("validatorC");
        vm.deal(validatorB, 1 ether);
        vm.deal(validatorC, 1 ether);
        vm.prank(validatorB);
        archive.deposit{value: 0.05 ether}();
        vm.prank(validatorC);
        archive.deposit{value: 0.05 ether}();

        bytes memory oneCpPacked = abi.encodePacked(uint16(32), new bytes(32 * 25));
        bytes32[] memory oneCpR = new bytes32[](32);
        Origin memory origin = Origin({srcEid: L2_EID, sender: bytes32(uint256(1)), nonce: 1});
        uint256 gasLimit = relay.NONEXIST_GAS();

        // Round 1: Validator A claims cp 1 -> slashed
        archive.harnessInjectSubmissionWithClaims(1, attacker, NETWORK_ID, 1, 1);
        archive.harnessSimulateLzReceive{gas: gasLimit}(
            origin,
            abi.encode(uint8(2), uint256(1), NETWORK_ID, uint256(0), relayer),
            ""
        );

        // Round 2: After cooldown, Validator B re-claims cp 1 -> slashed again
        vm.warp(block.timestamp + archive.CLAIM_COOLDOWN());
        vm.prank(validatorB);
        archive.submitReplication(NETWORK_ID, 1, 1, oneCpPacked, oneCpR, bytes32(uint256(2)), bytes32(0));
        uint256 sidB = archive.checkpointClaimed(NETWORK_ID, 1);
        assertGt(sidB, 0);

        uint64 secondSlashReopen = uint64(block.timestamp + archive.CLAIM_COOLDOWN());
        archive.harnessSimulateLzReceive{gas: gasLimit}(
            origin,
            abi.encode(uint8(2), sidB, NETWORK_ID, uint256(0), relayer),
            ""
        );
        assertEq(archive.checkpointClaimed(NETWORK_ID, 1), 0);
        assertEq(archive.checkpointClaimReopensAt(NETWORK_ID, 1), secondSlashReopen);

        // Round 3: Validator C blocked during 2nd cooldown, succeeds after it expires
        vm.prank(validatorC);
        vm.expectRevert("Claim cooldown");
        archive.submitReplication(NETWORK_ID, 1, 1, oneCpPacked, oneCpR, bytes32(uint256(3)), bytes32(0));

        vm.warp(secondSlashReopen);
        vm.prank(validatorC);
        archive.submitReplication(NETWORK_ID, 1, 1, oneCpPacked, oneCpR, bytes32(uint256(3)), bytes32(0));
        uint256 sidC = archive.checkpointClaimed(NETWORK_ID, 1);
        assertGt(sidC, sidB);
    }
}
