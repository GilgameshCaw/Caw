// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

// ARC-FUTURE-1 v2 (audit 2026-06-14): proof-of-non-existence challenge. The
// bounded-lookahead alone doesn't protect a LOW-volume network — an attacker can
// submit a full 256-checkpoint range (8k actions) that the slow source won't
// produce within the 2-day window, so it's un-challengeable until finalize. The
// relay now reads the source's live networkActionCount and relays the highest
// REAL checkpoint; the archive slashes any PENDING submission whose endCheckpointId
// exceeds it. These tests drive _processNonExistence (the archive's resolve path)
// through a harness that exposes the self-gated call + a submission injector.

import "forge-std/Test.sol";
import "../contracts/CawActionsArchive.sol";
import "../contracts/CawChallengeRelay.sol";
import "../contracts/MockLayerZeroEndpoint.sol";
import { MessagingParams, MessagingFee, MessagingReceipt } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";

/// @dev Harness exposing the self-gated _processNonExistence and a way to inject
///      a PENDING submission without building a full valid action blob.
contract ArchiveHarness is CawActionsArchive {
    constructor(address ep, address pe) CawActionsArchive(ep, pe) {}

    function harnessInjectSubmission(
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
        // Mirror submitReplication's bookkeeping enough for the slash loop.
        validatorSubmissions[submitter].push(submissionId);
        validatorSubmissionsIndexPlusOne[submissionId] = validatorSubmissions[submitter].length;
        pendingCount[submitter] += 1;
    }

    // Build the MSG_NONEXISTENCE payload and route it through the self-call the
    // same way _lzReceive -> _processChallenge would.
    function harnessDeliverNonExistence(
        uint256 submissionId,
        uint32 networkId,
        uint256 sourceMaxCheckpoint,
        address rewardTo,
        uint64 sourceObservedAt
    ) public {
        bytes memory payload = abi.encode(
            uint8(2),
            submissionId,
            networkId,
            sourceMaxCheckpoint,
            rewardTo,
            sourceObservedAt
        );
        this._processChallenge(payload);
    }

    // Convenience overload forwarding a valid post-buffer observation timestamp.
    function harnessDeliverNonExistence(
        uint256 submissionId,
        uint32 networkId,
        uint256 sourceMaxCheckpoint,
        address rewardTo
    ) external {
        harnessDeliverNonExistence(
            submissionId,
            networkId,
            sourceMaxCheckpoint,
            rewardTo,
            uint64(block.timestamp + NONEXIST_CLOCK_BUFFER + 1)
        );
    }

    // Measure gas of _processChallenge for a MSG_NONEXISTENCE payload.
    function harnessDeliverNonExistenceMeasured(
        uint256 submissionId,
        uint32 networkId,
        uint256 sourceMaxCheckpoint,
        address rewardTo,
        uint64 sourceObservedAt
    ) external returns (uint256 gasUsed) {
        bytes memory payload = abi.encode(
            uint8(2),
            submissionId,
            networkId,
            sourceMaxCheckpoint,
            rewardTo,
            sourceObservedAt
        );
        uint256 gasBefore = gasleft();
        this._processChallenge(payload);
        gasUsed = gasBefore - gasleft();
    }

    // Direct access to the shared slash helper. slashIncoherentRoot now routes
    // through _executeSlash (re-audit 2026-06-14, SIR-PUSH-1), so exercising the
    // helper with a reverting rewardTo proves the incoherent-root slash path can
    // no longer be DoS'd by a non-payable challenger.
    function harnessExecuteSlash(address validator, uint256 submissionId, address rewardTo) external {
        _executeSlash(validator, submissionId, 0, rewardTo);
    }
}

/// @dev A reward recipient that reverts on raw ETH receipt — the kind of
///      contract-wallet challenger that, under the old push-pattern
///      slashIncoherentRoot, would have reverted the entire slash.
contract RevertingReceiver {
    receive() external payable { revert("no ETH"); }

    function claim(CawActionsArchive archive, address to) external {
        archive.claimReward(to);
    }
}

/// @dev Minimal ICawActionsCheckpoints mock for end-to-end relay tests.
contract MockCawActionsCheckpoints is ICawActionsCheckpoints {
    mapping(uint32 => uint256) public actionCount;

    function setActionCount(uint32 networkId, uint256 count) external {
        actionCount[networkId] = count;
    }

    function networkHashAtCheckpoint(uint32, uint256) external pure returns (bytes32) {
        return bytes32(0);
    }

    function networkActionCount(uint32 networkId) external view returns (uint256) {
        return actionCount[networkId];
    }
}

/// @dev Byte-length-priced LZ endpoint mock used to verify quoteNonExistence
///      encodes the exact payload size sent by relayNonExistence.
contract SizedFeeEndpoint {
    uint256 public constant BASE_FEE = 1e14;
    uint256 public constant FEE_PER_BYTE = 1e12;

    uint256 public lastPayloadLength;
    uint256 public lastNativeFee;

    function setDelegate(address) external {}

    function quote(MessagingParams calldata _params, address) external pure returns (MessagingFee memory) {
        uint256 fee = BASE_FEE + _params.message.length * FEE_PER_BYTE;
        return MessagingFee({ nativeFee: fee, lzTokenFee: 0 });
    }

    function send(
        MessagingParams calldata _params,
        address _refundAddress
    ) external payable returns (MessagingReceipt memory) {
        uint256 fee = BASE_FEE + _params.message.length * FEE_PER_BYTE;
        require(msg.value >= fee, "insufficient fee");
        lastPayloadLength = _params.message.length;
        lastNativeFee = fee;
        if (msg.value > fee) {
            (bool ok,) = _refundAddress.call{value: msg.value - fee}("");
            require(ok, "refund failed");
        }
        return MessagingReceipt({
            guid: bytes32(uint256(1)),
            nonce: 1,
            fee: MessagingFee({ nativeFee: fee, lzTokenFee: 0 })
        });
    }
}

contract ArchiveNonExistenceTest is Test {
    ArchiveHarness archive;
    MockLayerZeroEndpoint lzEp;
    address pathwayExpander = makeAddr("pathwayExpander");
    address attacker = makeAddr("attacker");
    address relayer  = makeAddr("relayer");
    uint32 constant NETWORK_ID = 1;
    uint32 constant L2_EID = 40245;

    function setUp() public {
        lzEp = new MockLayerZeroEndpoint(L2_EID);
        archive = new ArchiveHarness(address(lzEp), pathwayExpander);
        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        archive.deposit{value: 0.05 ether}();
    }

    // The lethal low-volume case: attacker submits checkpoints 11–266 while the
    // source has only reached checkpoint 16. A non-existence proof slashes them
    // and pays the relayer the stake.
    function test_overReachingSubmission_isSlashed() public {
        archive.harnessInjectSubmission(1, attacker, NETWORK_ID, 11, 266);

        // Source's real height = 16 (only checkpoints 1..16 exist).
        archive.harnessDeliverNonExistence(1, NETWORK_ID, 16, relayer);

        // Slashed: status SLASHED, stake zeroed, reward CREDITED to relayer (pull).
        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(1);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.SLASHED), "over-reaching submission slashed");
        assertEq(archive.stakes(attacker), 0, "attacker stake zeroed");
        // NONEXIST-1: reward is pull-pattern (credited, not pushed).
        assertEq(archive.pendingReward(relayer), 0.05 ether, "relayer reward credited");

        // Relayer claims to a fresh address.
        uint256 relayerBalBefore = relayer.balance;
        vm.prank(relayer);
        archive.claimReward(relayer);
        assertEq(relayer.balance, relayerBalBefore + 0.05 ether, "relayer claims the slashed stake");
        assertEq(archive.pendingReward(relayer), 0, "reward cleared after claim");
    }

    // ARC-NEX-1: a fraudulent validator self-relaying their own non-existence
    // slash (rewardTo = themselves) is rejected — they can't recover their stake.
    function test_selfSlash_rejected() public {
        archive.harnessInjectSubmission(9, attacker, NETWORK_ID, 11, 266);
        // _executeSlash reverts "Self-slash forbidden"; _processChallenge runs it
        // via this._processNonExistence, so the revert bubbles out of the harness call.
        vm.expectRevert();
        archive.harnessDeliverNonExistence(9, NETWORK_ID, 16, attacker);
        // Submission untouched, stake intact.
        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(9);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.PENDING), "self-slash did not slash");
        assertEq(archive.stakes(attacker), 0.05 ether, "stake intact after rejected self-slash");
    }

    // An HONEST submission entirely within the source's real height is NOT slashed
    // (a non-existence proof against it is a no-op).
    function test_honestSubmission_notSlashed() public {
        archive.harnessInjectSubmission(2, attacker, NETWORK_ID, 1, 16);

        archive.harnessDeliverNonExistence(2, NETWORK_ID, 16, relayer);

        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(2);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.PENDING), "in-range submission untouched");
        assertEq(archive.stakes(attacker), 0.05 ether, "honest stake intact");
    }

    // Boundary: endCheckpointId exactly equal to the source height is in-range
    // (the checkpoint exists), so NOT slashed.
    function test_exactHeight_notSlashed() public {
        archive.harnessInjectSubmission(3, attacker, NETWORK_ID, 10, 16);
        archive.harnessDeliverNonExistence(3, NETWORK_ID, 16, relayer);
        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(3);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.PENDING), "endCp == height is in-range");
    }

    // SIR-PUSH-1 regression (re-audit 2026-06-14): slashIncoherentRoot now routes
    // through _executeSlash, so a challenger that reverts on ETH receipt no longer
    // reverts the slash. The slash lands unconditionally and the reward is credited
    // (pull) for later claim to a payable address — proving the incoherent-root
    // path is no longer DoS-able by a contract-wallet challenger.
    function test_slash_withRevertingRewardTo_stillLands() public {
        RevertingReceiver challenger = new RevertingReceiver();
        archive.harnessInjectSubmission(4, attacker, NETWORK_ID, 11, 266);

        // Slash crediting the reverting challenger. Under the old push pattern this
        // would have reverted; with the pull pattern it must succeed.
        archive.harnessExecuteSlash(attacker, 4, address(challenger));

        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(4);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.SLASHED), "slash lands despite reverting rewardTo");
        assertEq(archive.stakes(attacker), 0, "attacker stake zeroed");
        assertEq(archive.pendingReward(address(challenger)), 0.05 ether, "reward credited to reverting challenger");

        // The challenger reverts on its own address but can claim to a payable EOA.
        challenger.claim(archive, relayer);
        assertEq(relayer.balance, 0.05 ether, "reward claimed to a payable address");
        assertEq(archive.pendingReward(address(challenger)), 0, "reward cleared after claim");
    }

    function test_preflightNonExistence_beforeSubmission_dropped() public {
        vm.warp(1_700_000_000);
        uint64 sourceObservedAt = uint64(block.timestamp);

        vm.warp(block.timestamp + 30);
        uint256 submissionId = 10;
        archive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 1, 20);

        vm.expectEmit(true, false, false, true, address(archive));
        emit CawActionsArchive.ChallengeDropped(submissionId, 6);
        archive.harnessDeliverNonExistence(submissionId, NETWORK_ID, 10, relayer, sourceObservedAt);

        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(submissionId);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.PENDING), "preflight observation must not slash");
        assertEq(archive.stakes(attacker), 0.05 ether, "honest validator stake intact");
        assertEq(archive.pendingReward(relayer), 0, "relayer reward remains zero");
    }

    function test_clockBufferBoundary_beforeAndExact_dropped_after_slashes() public {
        uint64 t = 1_700_000_000;
        vm.warp(t);
        uint256 submissionId = 11;
        archive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 1, 20);

        uint64 buffer = archive.NONEXIST_CLOCK_BUFFER();

        // 1s before boundary -> dropped (reason 6)
        vm.expectEmit(true, false, false, true, address(archive));
        emit CawActionsArchive.ChallengeDropped(submissionId, 6);
        archive.harnessDeliverNonExistence(submissionId, NETWORK_ID, 10, relayer, t + buffer - 1);
        ( , , , , , , CawActionsArchive.Status statusBefore, ) = archive.submissions(submissionId);
        assertEq(uint8(statusBefore), uint8(CawActionsArchive.Status.PENDING), "before boundary stays PENDING");
        assertEq(archive.stakes(attacker), 0.05 ether, "stake intact before boundary");

        // Exact boundary -> dropped (reason 6)
        vm.expectEmit(true, false, false, true, address(archive));
        emit CawActionsArchive.ChallengeDropped(submissionId, 6);
        archive.harnessDeliverNonExistence(submissionId, NETWORK_ID, 10, relayer, t + buffer);
        ( , , , , , , CawActionsArchive.Status statusExact, ) = archive.submissions(submissionId);
        assertEq(uint8(statusExact), uint8(CawActionsArchive.Status.PENDING), "exact boundary stays PENDING");
        assertEq(archive.stakes(attacker), 0.05 ether, "stake intact at exact boundary");

        // 1s after boundary -> slashes
        archive.harnessDeliverNonExistence(submissionId, NETWORK_ID, 10, relayer, t + buffer + 1);
        ( , , , , , , CawActionsArchive.Status statusAfter, ) = archive.submissions(submissionId);
        assertEq(uint8(statusAfter), uint8(CawActionsArchive.Status.SLASHED), "after boundary slashes");
        assertEq(archive.stakes(attacker), 0, "stake zeroed after slash");
        assertEq(archive.pendingReward(relayer), 0.05 ether, "relayer credited after slash");
    }

    function test_legacyFiveFieldPayload_failsClosed() public {
        uint32 srcEid = 40245;
        uint32 dstEid = 40231;
        MockLayerZeroEndpoint srcEp = new MockLayerZeroEndpoint(srcEid);
        MockLayerZeroEndpoint dstEp = new MockLayerZeroEndpoint(dstEid);
        ArchiveHarness wiredArchive = new ArchiveHarness(address(dstEp), pathwayExpander);

        address fakeRelay = makeAddr("fakeRelay");
        wiredArchive.setPeer(srcEid, bytes32(uint256(uint160(fakeRelay))));
        srcEp.setDestLzEndpoint(address(wiredArchive), address(dstEp));

        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        wiredArchive.deposit{value: 0.05 ether}();

        vm.warp(1_700_000_000);
        uint256 submissionId = 12;
        wiredArchive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 1, 20);

        // Legacy 5-field MSG_NONEXISTENCE payload (missing sourceObservedAt)
        bytes memory legacyPayload = abi.encode(uint8(2), submissionId, NETWORK_ID, uint256(10), relayer);

        vm.expectEmit(false, false, false, false, address(wiredArchive));
        emit CawActionsArchive.ChallengeDeliveryFailed(legacyPayload, bytes(""));

        Origin memory origin = Origin({
            srcEid: srcEid,
            sender: bytes32(uint256(uint160(fakeRelay))),
            nonce: 1
        });
        vm.prank(address(dstEp));
        wiredArchive.lzReceive(origin, bytes32(uint256(1)), legacyPayload, address(0), bytes(""));

        ( , , , , , , CawActionsArchive.Status status, ) = wiredArchive.submissions(submissionId);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.PENDING), "legacy payload must not slash");
        assertEq(wiredArchive.stakes(attacker), 0.05 ether, "stake intact on legacy payload");
    }

    function test_relayToArchive_endToEnd_payloadParity() public {
        uint32 srcEid = 40245;
        uint32 dstEid = 40231;
        MockLayerZeroEndpoint srcEp = new MockLayerZeroEndpoint(srcEid);
        MockLayerZeroEndpoint dstEp = new MockLayerZeroEndpoint(dstEid);

        MockCawActionsCheckpoints mockActions = new MockCawActionsCheckpoints();
        // 10 checkpoints exist on source (10 * 32 = 320 actions)
        mockActions.setActionCount(NETWORK_ID, 10 * 32);

        CawChallengeRelay relay = new CawChallengeRelay(address(srcEp), address(mockActions), pathwayExpander);
        ArchiveHarness wiredArchive = new ArchiveHarness(address(dstEp), pathwayExpander);

        relay.setPeer(dstEid, bytes32(uint256(uint160(address(wiredArchive)))));
        wiredArchive.setPeer(srcEid, bytes32(uint256(uint160(address(relay)))));

        srcEp.setDestLzEndpoint(address(wiredArchive), address(dstEp));
        dstEp.setDestLzEndpoint(address(relay), address(srcEp));

        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        wiredArchive.deposit{value: 0.05 ether}();

        uint64 submittedAt = 1_700_000_000;
        vm.warp(submittedAt);
        uint256 submissionId = 13;
        wiredArchive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 11, 12);

        vm.deal(relayer, 1 ether);

        // 1) Pre-flight observation (before submission timestamp) -> dropped with reason 6
        vm.warp(submittedAt - 30);
        MessagingFee memory feePreflight = relay.quoteNonExistence(dstEid, submissionId, NETWORK_ID, false);
        vm.expectEmit(true, false, false, true, address(wiredArchive));
        emit CawActionsArchive.ChallengeDropped(submissionId, 6);
        vm.prank(relayer);
        relay.relayNonExistence{value: feePreflight.nativeFee}(dstEid, submissionId, NETWORK_ID);

        ( , , , , , , CawActionsArchive.Status statusPreflight, ) = wiredArchive.submissions(submissionId);
        assertEq(uint8(statusPreflight), uint8(CawActionsArchive.Status.PENDING), "preflight relay must not slash");
        assertEq(wiredArchive.stakes(attacker), 0.05 ether, "stake intact after preflight relay");
        assertEq(wiredArchive.pendingReward(relayer), 0, "no reward on preflight relay");

        // 2) Post-buffer observation (submittedAt + NONEXIST_CLOCK_BUFFER + 1) -> slashes
        vm.warp(submittedAt + wiredArchive.NONEXIST_CLOCK_BUFFER() + 1);
        MessagingFee memory feePostBuffer = relay.quoteNonExistence(dstEid, submissionId, NETWORK_ID, false);
        vm.prank(relayer);
        relay.relayNonExistence{value: feePostBuffer.nativeFee}(dstEid, submissionId, NETWORK_ID);

        ( , , , , , , CawActionsArchive.Status statusPost, ) = wiredArchive.submissions(submissionId);
        assertEq(uint8(statusPost), uint8(CawActionsArchive.Status.SLASHED), "post-buffer relay slashes");
        assertEq(wiredArchive.stakes(attacker), 0, "attacker stake zeroed");
        assertEq(wiredArchive.pendingReward(relayer), 0.05 ether, "relayer credited");
    }

    function test_quoteNonExistence_matchesSentPayload_andGasWithinBudget() public {
        uint32 dstEid = 40231;
        SizedFeeEndpoint sizedEp = new SizedFeeEndpoint();
        MockCawActionsCheckpoints mockActions = new MockCawActionsCheckpoints();
        mockActions.setActionCount(NETWORK_ID, 10 * 32);

        CawChallengeRelay relay = new CawChallengeRelay(address(sizedEp), address(mockActions), pathwayExpander);
        relay.setPeer(dstEid, bytes32(uint256(uint160(address(archive)))));

        uint256 submissionId = 14;
        MessagingFee memory q = relay.quoteNonExistence(dstEid, submissionId, NETWORK_ID, false);

        vm.deal(relayer, 1 ether);
        vm.prank(relayer);
        relay.relayNonExistence{value: q.nativeFee}(dstEid, submissionId, NETWORK_ID);

        assertEq(sizedEp.lastPayloadLength(), 192, "6-field MSG_NONEXISTENCE payload is 192 bytes");
        assertEq(sizedEp.lastNativeFee(), q.nativeFee, "quoted fee matches sent payload fee");

        // Measure actual gas of _processChallenge on a single-checkpoint over-reaching slash
        uint64 submittedAt = 1_700_000_000;
        vm.warp(submittedAt);
        archive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 20, 20);
        uint256 gasUsed = archive.harnessDeliverNonExistenceMeasured(
            submissionId,
            NETWORK_ID,
            10,
            relayer,
            submittedAt + archive.NONEXIST_CLOCK_BUFFER() + 1
        );
        console2.log("MSG_NONEXISTENCE single-checkpoint slash gasUsed:", gasUsed);
        assertLt(gasUsed, relay.NONEXIST_GAS(), "non-existence slash gas must stay below NONEXIST_GAS");
    }

    function test_reason6_isRetryable_afterBufferElapses() public {
        uint64 t = 1_700_000_000;
        vm.warp(t);
        uint256 submissionId = 15;
        archive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 11, 266);

        // Attempt before buffer elapses (T + 10 minutes) -> dropped with reason 6
        vm.expectEmit(true, false, false, true, address(archive));
        emit CawActionsArchive.ChallengeDropped(submissionId, 6);
        archive.harnessDeliverNonExistence(submissionId, NETWORK_ID, 16, relayer, t + 10 minutes);

        ( , , , , , , CawActionsArchive.Status statusEarly, ) = archive.submissions(submissionId);
        assertEq(uint8(statusEarly), uint8(CawActionsArchive.Status.PENDING), "early observation stays PENDING");
        assertEq(archive.stakes(attacker), 0.05 ether, "stake intact after early drop");
        assertEq(archive.pendingReward(relayer), 0, "no reward on early drop");

        // Retry after buffer elapses (T + NONEXIST_CLOCK_BUFFER + 1) -> slashes
        archive.harnessDeliverNonExistence(
            submissionId,
            NETWORK_ID,
            16,
            relayer,
            t + archive.NONEXIST_CLOCK_BUFFER() + 1
        );

        ( , , , , , , CawActionsArchive.Status statusRetry, ) = archive.submissions(submissionId);
        assertEq(uint8(statusRetry), uint8(CawActionsArchive.Status.SLASHED), "retry after buffer slashes");
        assertEq(archive.stakes(attacker), 0, "stake zeroed on retry");
        assertEq(archive.pendingReward(relayer), 0.05 ether, "relayer credited on retry");
    }

    function testFuzz_staleOrPreflightObservation_neverSlashes(
        uint64 submitTime,
        uint64 observedAt,
        uint64 endCp,
        uint256 sourceMaxCp
    ) public {
        uint64 challengePeriod = uint64(archive.CHALLENGE_PERIOD());
        uint64 buffer = archive.NONEXIST_CLOCK_BUFFER();
        submitTime = uint64(bound(submitTime, 1, type(uint64).max - challengePeriod - buffer - 1));
        endCp = uint64(bound(endCp, 2, 1000));
        sourceMaxCp = bound(sourceMaxCp, 0, endCp - 1);
        observedAt = uint64(bound(observedAt, 0, submitTime + buffer));

        vm.warp(submitTime);
        uint256 submissionId = 100;
        archive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 1, endCp);

        vm.expectEmit(true, false, false, true, address(archive));
        emit CawActionsArchive.ChallengeDropped(submissionId, 6);
        archive.harnessDeliverNonExistence(submissionId, NETWORK_ID, sourceMaxCp, relayer, observedAt);

        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(submissionId);
        assertEq(uint8(status), uint8(CawActionsArchive.Status.PENDING), "stale/preflight must stay PENDING");
        assertEq(archive.stakes(attacker), 0.05 ether, "stake must remain intact");
        assertEq(archive.pendingReward(relayer), 0, "relayer reward must stay zero");
    }

    function testFuzz_postBuffer_honestVsOverReaching(
        uint64 submitTime,
        uint64 deltaAfterBuffer,
        uint64 endCp,
        uint256 sourceMaxCp
    ) public {
        uint64 challengePeriod = uint64(archive.CHALLENGE_PERIOD());
        uint64 buffer = archive.NONEXIST_CLOCK_BUFFER();
        submitTime = uint64(bound(submitTime, 1, type(uint64).max - challengePeriod - buffer - 10 days));
        deltaAfterBuffer = uint64(bound(deltaAfterBuffer, 1, 10 days));
        uint64 observedAt = submitTime + buffer + deltaAfterBuffer;
        endCp = uint64(bound(endCp, 1, 1000));
        sourceMaxCp = bound(sourceMaxCp, 0, 1500);

        vm.warp(submitTime);
        uint256 submissionId = 101;
        archive.harnessInjectSubmission(submissionId, attacker, NETWORK_ID, 1, endCp);

        archive.harnessDeliverNonExistence(submissionId, NETWORK_ID, sourceMaxCp, relayer, observedAt);

        ( , , , , , , CawActionsArchive.Status status, ) = archive.submissions(submissionId);
        if (endCp <= sourceMaxCp) {
            assertEq(uint8(status), uint8(CawActionsArchive.Status.PENDING), "honest submission stays PENDING");
            assertEq(archive.stakes(attacker), 0.05 ether, "honest stake intact");
            assertEq(archive.pendingReward(relayer), 0, "no reward for honest submission");
        } else {
            assertEq(uint8(status), uint8(CawActionsArchive.Status.SLASHED), "over-reaching submission slashed");
            assertEq(archive.stakes(attacker), 0, "over-reaching stake zeroed");
            assertEq(archive.pendingReward(relayer), 0.05 ether, "relayer credited for over-reaching slash");
        }
    }
}
