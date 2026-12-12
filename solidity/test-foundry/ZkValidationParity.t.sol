// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawActions.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MockLayerZeroEndpoint.sol";
import "../contracts/test-helpers/MockSP1Verifier.sol";

/// @title ZkValidationParityTest
/// @notice Verifies validation parity across processActions (sig path),
///         safeProcessActions, and processActionsWithZkSigs (ZK path).
contract ZkValidationParityTest is Test {
    uint32 constant NETWORK_ID   = 1;
    uint32 constant TOKEN_A      = 10;
    uint32 constant VALIDATOR_ID = 99;
    uint8  constant ACTION_UNFOLLOW = 5;

    uint256 constant OWNER_PK = 0xA11CE1;
    bytes32 constant DUMMY_VKEY = bytes32(uint256(0x1234));

    bytes32 constant ACTION_DATA_TYPEHASH = keccak256(
        "ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)"
    );
    bytes32 constant ACTION_BATCH_TYPEHASH = keccak256(
        "ActionBatch(uint32 senderId,uint32 firstCawonce,uint32 actionCount,bytes32 actionsHash)"
    );

    MockLayerZeroEndpoint lzEndpoint;
    MockSP1Verifier       zkVerifier;
    CawProfileLedger      ledger;
    CawActions            actions;
    address               owner;

    function setUp() public {
        owner = vm.addr(OWNER_PK);
        lzEndpoint = new MockLayerZeroEndpoint(40245);
        zkVerifier = new MockSP1Verifier();

        address predictedLedger  = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        address predictedActions = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);

        ledger = new CawProfileLedger(
            30101,
            address(lzEndpoint),
            address(0),
            address(this),
            predictedActions,
            address(0xbeef),
            true,
            address(this)
        );
        require(address(ledger) == predictedLedger, "ledger addr mismatch");

        actions = new CawActions(
            address(ledger),
            address(zkVerifier),
            DUMMY_VKEY,
            address(0),
            address(0),
            0,
            0
        );
        require(address(actions) == predictedActions, "actions addr mismatch");

        ledger.mint(TOKEN_A, owner, "tokenA", uint64(block.number));
        ledger.auth(NETWORK_ID, TOKEN_A, address(0));

        ledger.mint(VALIDATOR_ID, address(this), "validator", uint64(block.number));
        ledger.auth(NETWORK_ID, VALIDATOR_ID, address(0));
    }

    // -----------------------------------------------------------------------
    // Packing & signing helpers
    // -----------------------------------------------------------------------

    function _packSingleActionBody(uint32 senderId, uint32 cawonce) internal pure returns (bytes memory) {
        return abi.encodePacked(
            ACTION_UNFOLLOW,       // actionType (1)
            senderId,              // senderId (4)
            uint32(0),             // receiverId (4)
            uint32(0),             // receiverCawonce (4)
            NETWORK_ID,            // networkId (4)
            cawonce,               // cawonce (4)
            uint8(0),              // recipients.length (1)
            uint8(0),              // amounts.length (1)
            uint16(0)              // text.length (2)
        );
    }

    function _packOneAction(uint32 senderId, uint32 cawonce) internal pure returns (bytes memory) {
        return abi.encodePacked(uint16(1), _packSingleActionBody(senderId, cawonce));
    }

    function _packTwoActions(uint32 senderId, uint32 cawonce1, uint32 cawonce2) internal pure returns (bytes memory) {
        return abi.encodePacked(
            uint16(2),
            _packSingleActionBody(senderId, cawonce1),
            _packSingleActionBody(senderId, cawonce2)
        );
    }

    function _signSingleAction(uint32 senderId, uint32 cawonce) internal view returns (bytes memory) {
        bytes32 emptyHash = keccak256("");
        bytes32 structHash = keccak256(abi.encode(
            ACTION_DATA_TYPEHASH,
            ACTION_UNFOLLOW,
            senderId,
            uint32(0),
            uint32(0),
            NETWORK_ID,
            cawonce,
            emptyHash,
            emptyHash,
            emptyHash
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", actions.eip712DomainHash(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);
        return abi.encodePacked(uint16(1), uint16(1), v, r, s);
    }

    function _signBatchTwoActions(
        uint32 senderId,
        uint32 cawonce1,
        uint32 cawonce2
    ) internal view returns (bytes memory) {
        bytes32 h1 = keccak256(_packSingleActionBody(senderId, cawonce1));
        bytes32 h2 = keccak256(_packSingleActionBody(senderId, cawonce2));
        bytes32 actionsHash = keccak256(abi.encodePacked(h1, h2));
        bytes32 structHash = keccak256(abi.encode(
            ACTION_BATCH_TYPEHASH,
            senderId,
            cawonce1,
            uint32(2),
            actionsHash
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", actions.eip712DomainHash(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);
        return abi.encodePacked(uint16(1), uint16(2), v, r, s);
    }

    function _signersBytes(address signer, uint256 count) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < count; i++) {
            out = abi.encodePacked(out, signer);
        }
    }

    // -----------------------------------------------------------------------
    // 1. Happy paths: 1-action and 2-action contiguous batch (sig vs ZK)
    // -----------------------------------------------------------------------

    function test_happyPath_singleAction_sigAndZk() public {
        bytes memory packed1 = _packOneAction(TOKEN_A, 1);
        bytes memory sigs1 = _signSingleAction(TOKEN_A, 1);
        actions.processActions(VALIDATOR_ID, packed1, sigs1, 0, 0);

        bytes memory packed2 = _packOneAction(TOKEN_A, 2);
        bytes memory sigs2 = _signSingleAction(TOKEN_A, 2);
        actions.processActionsWithZkSigs(
            VALIDATOR_ID,
            packed2,
            sigs2,
            _signersBytes(owner, 1),
            "",
            0,
            0
        );
    }

    function test_happyPath_twoActionContiguousBatch_sigAndZk() public {
        bytes memory packedSig = _packTwoActions(TOKEN_A, 1, 2);
        bytes memory sigsSig = _signBatchTwoActions(TOKEN_A, 1, 2);
        actions.processActions(VALIDATOR_ID, packedSig, sigsSig, 0, 0);

        bytes memory packedZk = _packTwoActions(TOKEN_A, 3, 4);
        bytes memory sigsZk = _signBatchTwoActions(TOKEN_A, 3, 4);
        actions.processActionsWithZkSigs(
            VALIDATOR_ID,
            packedZk,
            sigsZk,
            _signersBytes(owner, 2),
            "",
            0,
            0
        );
    }

    // -----------------------------------------------------------------------
    // 2. packedActions.length < 2 and actionCount == 0 -> NoActions (all 3)
    // -----------------------------------------------------------------------

    function test_revert_shortOrZeroPackedActions_NoActions_allThreeEntries() public {
        bytes memory validSig = _signSingleAction(TOKEN_A, 1);
        bytes memory signers0 = "";

        bytes[3] memory badPacked = [
            bytes(""),
            bytes(hex"01"),
            abi.encodePacked(uint16(0))
        ];

        for (uint256 i = 0; i < badPacked.length; i++) {
            vm.expectRevert(CawActions.NoActions.selector);
            actions.processActions(VALIDATOR_ID, badPacked[i], validSig, 0, 0);

            vm.expectRevert(CawActions.NoActions.selector);
            actions.safeProcessActions(VALIDATOR_ID, badPacked[i], validSig, 0, 0);

            vm.expectRevert(CawActions.NoActions.selector);
            actions.processActionsWithZkSigs(VALIDATOR_ID, badPacked[i], validSig, signers0, "", 0, 0);
        }
    }

    // -----------------------------------------------------------------------
    // 3. actionCount == 257 -> TooManyActions (all 3)
    // -----------------------------------------------------------------------

    function test_revert_actionCount257_TooManyActions_allThreeEntries() public {
        bytes memory packed257 = abi.encodePacked(uint16(257));
        bytes memory validSig = _signSingleAction(TOKEN_A, 1);

        vm.expectRevert(CawActions.TooManyActions.selector);
        actions.processActions(VALIDATOR_ID, packed257, validSig, 0, 0);

        vm.expectRevert(CawActions.TooManyActions.selector);
        actions.safeProcessActions(VALIDATOR_ID, packed257, validSig, 0, 0);

        vm.expectRevert(CawActions.TooManyActions.selector);
        actions.processActionsWithZkSigs(VALIDATOR_ID, packed257, validSig, "", "", 0, 0);
    }

    // -----------------------------------------------------------------------
    // 4. sigs / packedSigs truncated:
    //    < 2 bytes -> BadSigGroupCount
    //    2 + 66 bytes -> SigsIncomplete
    // -----------------------------------------------------------------------

    function test_revert_sigsShorterThan2_BadSigGroupCount_allThreeEntries() public {
        bytes memory packed = _packOneAction(TOKEN_A, 1);
        bytes memory signers = _signersBytes(owner, 1);

        bytes[2] memory shortSigs = [bytes(""), bytes(hex"01")];
        for (uint256 i = 0; i < shortSigs.length; i++) {
            vm.expectRevert(CawActions.BadSigGroupCount.selector);
            actions.processActions(VALIDATOR_ID, packed, shortSigs[i], 0, 0);

            vm.expectRevert(CawActions.BadSigGroupCount.selector);
            actions.safeProcessActions(VALIDATOR_ID, packed, shortSigs[i], 0, 0);

            vm.expectRevert(CawActions.BadSigGroupCount.selector);
            actions.processActionsWithZkSigs(VALIDATOR_ID, packed, shortSigs[i], signers, "", 0, 0);
        }
    }

    function test_revert_sigsTruncated66_SigsIncomplete_allThreeEntries() public {
        bytes memory packed = _packOneAction(TOKEN_A, 1);
        bytes memory fullSig = _signSingleAction(TOKEN_A, 1);
        bytes memory truncatedSig = new bytes(2 + 66);
        for (uint256 i = 0; i < 2 + 66; i++) {
            truncatedSig[i] = fullSig[i];
        }
        bytes memory signers = _signersBytes(owner, 1);

        vm.expectRevert(CawActions.SigsIncomplete.selector);
        actions.processActions(VALIDATOR_ID, packed, truncatedSig, 0, 0);

        vm.expectRevert(CawActions.SigsIncomplete.selector);
        actions.safeProcessActions(VALIDATOR_ID, packed, truncatedSig, 0, 0);

        vm.expectRevert(CawActions.SigsIncomplete.selector);
        actions.processActionsWithZkSigs(VALIDATOR_ID, packed, truncatedSig, signers, "", 0, 0);
    }

    // -----------------------------------------------------------------------
    // 5. sigs / packedSigs trailing 1 byte (2 + 67 + 1) -> TrailingBytes (all 3)
    // -----------------------------------------------------------------------

    function test_revert_sigsTrailingByte_TrailingBytes_allThreeEntries() public {
        bytes memory packed = _packOneAction(TOKEN_A, 1);
        bytes memory sigWithTrailing = abi.encodePacked(_signSingleAction(TOKEN_A, 1), uint8(0xaa));
        bytes memory signers = _signersBytes(owner, 1);

        vm.expectRevert(CawActions.TrailingBytes.selector);
        actions.processActions(VALIDATOR_ID, packed, sigWithTrailing, 0, 0);

        vm.expectRevert(CawActions.TrailingBytes.selector);
        actions.safeProcessActions(VALIDATOR_ID, packed, sigWithTrailing, 0, 0);

        vm.expectRevert(CawActions.TrailingBytes.selector);
        actions.processActionsWithZkSigs(VALIDATOR_ID, packed, sigWithTrailing, signers, "", 0, 0);
    }

    // -----------------------------------------------------------------------
    // 6. packedActions trailing 1 byte -> TrailingBytes (all 3)
    // -----------------------------------------------------------------------

    function test_revert_packedActionsTrailingByte_TrailingBytes_allThreeEntries() public {
        bytes memory packedWithTrailing = abi.encodePacked(_packOneAction(TOKEN_A, 1), uint8(0xbb));
        bytes memory sigs = _signSingleAction(TOKEN_A, 1);
        bytes memory signers = _signersBytes(owner, 1);

        vm.expectRevert(CawActions.TrailingBytes.selector);
        actions.processActions(VALIDATOR_ID, packedWithTrailing, sigs, 0, 0);

        vm.expectRevert(CawActions.TrailingBytes.selector);
        actions.safeProcessActions(VALIDATOR_ID, packedWithTrailing, sigs, 0, 0);

        vm.expectRevert(CawActions.TrailingBytes.selector);
        actions.processActionsWithZkSigs(VALIDATOR_ID, packedWithTrailing, sigs, signers, "", 0, 0);
    }

    // -----------------------------------------------------------------------
    // 7. cawonce = type(uint32).max and 0 in 2-action batch -> NonContiguousCawonces
    // -----------------------------------------------------------------------

    function test_revert_cawonceWrapAround_NonContiguousCawonces() public {
        bytes memory packedWrap = _packTwoActions(TOKEN_A, type(uint32).max, 0);
        bytes memory sigsWrap = _signBatchTwoActions(TOKEN_A, type(uint32).max, 0);

        vm.expectRevert(CawActions.NonContiguousCawonces.selector);
        actions.processActions(VALIDATOR_ID, packedWrap, sigsWrap, 0, 0);
    }
}
