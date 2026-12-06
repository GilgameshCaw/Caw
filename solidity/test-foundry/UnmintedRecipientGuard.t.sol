// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Origin} from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import "./AuditRegressions2026_06_10.t.sol";

/**
 * @title UnmintedRecipientGuardTest
 * @notice Regression tests for Audit #19:
 *         CawProfileLedger.spendDistributeAndAddTokensToBalance and
 *         CawProfileLedger.addTokensToBalance must revert with ZeroOwner()
 *         when crediting > 0 CAW to an unminted tokenId (ownerOf == address(0)),
 *         without breaking WITHDRAW, cross-chain lzDepositMintSession, or
 *         existing access-control error precedence (NotCa / Unauth).
 */
contract UnmintedRecipientGuardTest is AuditRegressionBase {
    uint8 constant ACT_CAW      = 0;
    uint8 constant ACT_LIKE     = 1;
    uint8 constant ACT_RECAW    = 3;
    uint8 constant ACT_FOLLOW   = 4;
    uint8 constant ACT_WITHDRAW = 6;

    uint32 constant UNMINTED_ID = 9999;

    function _packActionWithRecipients(
        uint8 actionType,
        uint32 senderId,
        uint32 receiverId,
        uint32 networkId,
        uint32 cawonce,
        uint32[] memory recipients,
        uint64[] memory amounts
    ) internal pure returns (bytes memory) {
        bytes memory head = abi.encodePacked(
            actionType,
            senderId,
            receiverId,
            uint32(0), // receiverCawonce
            networkId,
            cawonce,
            uint8(recipients.length),
            uint8(amounts.length)
        );
        for (uint256 i = 0; i < recipients.length; i++) {
            head = abi.encodePacked(head, recipients[i]);
        }
        for (uint256 i = 0; i < amounts.length; i++) {
            head = abi.encodePacked(head, amounts[i]);
        }
        return abi.encodePacked(head, uint16(0)); // empty text
    }

    function _runSingle(bytes memory actionBytes) internal {
        vm.prank(ERC1271_SIBLING);
        cawActions.processGroupSingle(
            TOKEN_ID,   // validatorId (USER's minted token)
            actionBytes,
            0,
            bytes32(uint256(1)),
            bytes32(0),
            1,
            USER
        );
    }

    /// @notice Case 1: LIKE to unminted receiverId reverts ZeroOwner() and rolls back sender balance.
    function test_case1_like_unmintedReceiver_revertsZeroOwner_andRollsBackBalance() public {
        _mintAndDeposit(USER, TOKEN_ID, 1_000_000 ether);
        uint256 balBefore = cawProfileLedger.cawBalanceOf(TOKEN_ID);

        bytes memory act = _packAction(ACT_LIKE, TOKEN_ID, UNMINTED_ID, NETWORK_ID, 1);
        vm.expectRevert(CawProfileLedger.ZeroOwner.selector);
        _runSingle(act);

        assertEq(cawProfileLedger.cawBalanceOf(TOKEN_ID), balBefore, "sender balance must roll back");
    }

    /// @notice Case 2: RECAW to unminted receiverId reverts ZeroOwner().
    function test_case2_recaw_unmintedReceiver_revertsZeroOwner() public {
        _mintAndDeposit(USER, TOKEN_ID, 1_000_000 ether);

        bytes memory act = _packAction(ACT_RECAW, TOKEN_ID, UNMINTED_ID, NETWORK_ID, 1);
        vm.expectRevert(CawProfileLedger.ZeroOwner.selector);
        _runSingle(act);
    }

    /// @notice Case 3: FOLLOW to unminted receiverId reverts ZeroOwner().
    function test_case3_follow_unmintedReceiver_revertsZeroOwner() public {
        _mintAndDeposit(USER, TOKEN_ID, 1_000_000 ether);

        bytes memory act = _packAction(ACT_FOLLOW, TOKEN_ID, UNMINTED_ID, NETWORK_ID, 1);
        vm.expectRevert(CawProfileLedger.ZeroOwner.selector);
        _runSingle(act);
    }

    /// @notice Case 4: Tip (amt > 0) to unminted recipients[i] reverts ZeroOwner().
    function test_case4_tip_unmintedRecipient_revertsZeroOwner() public {
        _mintAndDeposit(USER, TOKEN_ID, 1_000_000 ether);

        uint32[] memory recs = new uint32[](1);
        recs[0] = UNMINTED_ID;
        uint64[] memory amts = new uint64[](1);
        amts[0] = 500; // 500 whole CAW

        bytes memory act = _packActionWithRecipients(ACT_CAW, TOKEN_ID, 0, NETWORK_ID, 1, recs, amts);
        vm.expectRevert(CawProfileLedger.ZeroOwner.selector);
        _runSingle(act);
    }

    /// @notice Case 5: LIKE / RECAW / FOLLOW to minted recipient succeed and credit recipient balance.
    function test_case5_mintedReceiver_likeRecawFollow_succeed() public {
        _mintAndDeposit(USER,  TOKEN_ID,  1_000_000 ether);
        _mintAndDeposit(USER2, TOKEN_ID2, 1_000_000 ether);

        // Enable network tip target and tip oracle ratio so session implicit tip is non-zero
        vm.prank(address(cawProfile));
        cawProfileLedger.setNetworkTipTarget(NETWORK_ID, 1e15, 1);
        vm.prank(address(cawActions.capOracle()));
        cawActions.setTipRatio(uint192(1 << 80));

        uint256 balBefore = cawProfileLedger.cawBalanceOf(TOKEN_ID2);
        _runSingle(_packAction(ACT_LIKE,   TOKEN_ID, TOKEN_ID2, NETWORK_ID, 1));
        uint256 balAfterLike = cawProfileLedger.cawBalanceOf(TOKEN_ID2);
        assertGt(balAfterLike, balBefore, "LIKE must credit minted recipient");

        _runSingle(_packAction(ACT_RECAW,  TOKEN_ID, TOKEN_ID2, NETWORK_ID, 2));
        uint256 balAfterRecaw = cawProfileLedger.cawBalanceOf(TOKEN_ID2);
        assertGt(balAfterRecaw, balAfterLike, "RECAW must credit minted recipient");

        _runSingle(_packAction(ACT_FOLLOW, TOKEN_ID, TOKEN_ID2, NETWORK_ID, 3));
        uint256 balAfterFollow = cawProfileLedger.cawBalanceOf(TOKEN_ID2);
        assertGt(balAfterFollow, balAfterRecaw, "FOLLOW must credit minted recipient");
    }

    /// @notice Case 6: Tip to minted recipients[i] succeeds and credits recipient.
    function test_case6_mintedRecipient_tip_succeeds() public {
        _mintAndDeposit(USER,  TOKEN_ID,  1_000_000 ether);
        _mintAndDeposit(USER2, TOKEN_ID2, 1_000_000 ether);

        // Enable network tip target and tip oracle ratio so session implicit tip is non-zero
        vm.prank(address(cawProfile));
        cawProfileLedger.setNetworkTipTarget(NETWORK_ID, 1e15, 1);
        vm.prank(address(cawActions.capOracle()));
        cawActions.setTipRatio(uint192(1 << 80));

        uint256 balBefore = cawProfileLedger.cawBalanceOf(TOKEN_ID2);
        uint32[] memory recs = new uint32[](1);
        recs[0] = TOKEN_ID2;
        uint64[] memory amts = new uint64[](1);
        amts[0] = 500;

        _runSingle(_packActionWithRecipients(ACT_CAW, TOKEN_ID, 0, NETWORK_ID, 1, recs, amts));
        // TOKEN_ID2 receives the global CAW distribution (5000 CAW) + direct tip (500 CAW)
        assertGe(cawProfileLedger.cawBalanceOf(TOKEN_ID2) - balBefore, 500 ether, "tip must credit minted recipient");
        assertGt(cawProfileLedger.cawBalanceOf(TOKEN_ID2) - balBefore, 5000 ether, "total credit must include direct tip");
    }

    /// @notice Case 7: WITHDRAW with dummy recipients[0]=0 and amounts=[withdrawAmt, tipAmt] succeeds.
    function test_case7_withdraw_dummyRecipientZero_succeeds() public {
        _mintAndDeposit(USER,  TOKEN_ID,  1_000_000 ether);
        _mintAndDeposit(USER2, TOKEN_ID2, 1_000_000 ether);

        // Enable network tip target and tip oracle ratio so session implicit tip is non-zero
        vm.prank(address(cawProfile));
        cawProfileLedger.setNetworkTipTarget(NETWORK_ID, 1e15, 1);
        vm.prank(address(cawActions.capOracle()));
        cawActions.setTipRatio(uint192(1 << 80));

        uint32[] memory recs = new uint32[](1);
        recs[0] = 0; // dummy recipient for WITHDRAW
        uint64[] memory amts = new uint64[](2);
        amts[0] = 1000; // withdraw amount (whole CAW)
        amts[1] = 100;  // validator tip (whole CAW)

        uint256 balBefore = cawProfileLedger.cawBalanceOf(TOKEN_ID);
        _runSingle(_packActionWithRecipients(ACT_WITHDRAW, TOKEN_ID, 0, NETWORK_ID, 1, recs, amts));
        assertLt(cawProfileLedger.cawBalanceOf(TOKEN_ID), balBefore, "WITHDRAW must debit sender balance");
    }

    /// @notice Case 8: Cross-chain lzDepositMintSession (addToBalance before updateOwners) still succeeds.
    function test_case8_crossChain_lzDepositMintSession_stillSucceeds() public {
        uint32 L1_EID = 1;
        uint32 L2_CROSS_EID = 2;
        address l1Peer = makeAddr("l1Peer");
        MockLayerZeroEndpoint lzEp = new MockLayerZeroEndpoint(L2_CROSS_EID);
        CawProfileLedger crossLedger = new CawProfileLedger(
            L2_CROSS_EID,
            address(lzEp),
            address(0),
            l1Peer,
            address(cawActions),
            ERC1271_SIBLING,
            false,
            address(this)
        );
        vm.prank(crossLedger.owner());
        crossLedger.setPeer(L1_EID, bytes32(uint256(uint160(l1Peer))));

        uint32 freshId = 77;
        uint32[] memory tids = new uint32[](1);
        tids[0] = freshId;
        address[] memory owns = new address[](1);
        owns[0] = USER;
        uint64[] memory stamps = new uint64[](1);
        stamps[0] = 1;

        bytes memory inner = abi.encodeWithSelector(
            CawProfileLedger.lzDepositMintSession.selector,
            NETWORK_ID, freshId, 100 ether, "freshuser",
            address(0), uint64(0), uint256(0), uint64(0),
            tids, owns, stamps
        );
        bytes memory payload = abi.encodePacked(bytes32(0), bytes4(0), inner);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(l1Peer))),
            nonce: 1
        });

        vm.prank(address(lzEp));
        crossLedger.lzReceive(origin, bytes32(uint256(1)), payload, address(this), "");

        assertEq(crossLedger.ownerOf(freshId), USER);
        assertEq(crossLedger.cawBalanceOf(freshId), 100 ether);
    }

    /// @notice Case 9: Unauthorized callers still revert with Unauth() / NotCa() before ZeroOwner().
    function test_case9_unauthorizedCallers_preserveUnauthAndNotCa() public {
        address attacker = makeAddr("attacker");

        vm.prank(attacker);
        vm.expectRevert(CawProfileLedger.Unauth.selector);
        cawProfileLedger.addTokensToBalance(UNMINTED_ID, 100);

        vm.prank(attacker);
        vm.expectRevert(CawProfileLedger.NotCa.selector);
        cawProfileLedger.spendDistributeAndAddTokensToBalance(TOKEN_ID, 100, 50, UNMINTED_ID, 50);
    }

    /// @notice Case 10: Session-key implicit validator tip credits a synced validatorId,
    ///         while an unsynced validatorId reverts InvalidValidator() before ZeroOwner().
    function test_case10_validatorImplicitTip_syncedSucceeds_unsyncedRevertsInvalidValidator() public {
        _mintAndDeposit(USER,  TOKEN_ID,  1_000_000 ether);
        _mintAndDeposit(USER2, TOKEN_ID2, 1_000_000 ether);

        // Enable network tip target and tip oracle ratio so session implicit tip is non-zero
        vm.prank(address(cawProfile));
        cawProfileLedger.setNetworkTipTarget(NETWORK_ID, 1e15, 1);
        vm.prank(address(cawActions.capOracle()));
        cawActions.setTipRatio(uint192(1 << 80));

        uint256 sessionPk = 0x5E55104;
        address sessionKey = vm.addr(sessionPk);
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint64 tipRate = 500; // 500 whole CAW implicit tip per action

        // Register wallet-scoped session for USER (pk = 0xA1 from AuditRegressionBase)
        bytes32 DELEGATION_TYPEHASH = keccak256(
            "SessionDelegation(address sessionKey,uint64 expiry,uint8 scopeBitmap,uint256 spendLimit,uint64 perActionTipRate,uint256 nonce)"
        );
        bytes32 regDigest = keccak256(abi.encodePacked(
            "\x19\x01",
            cawProfileLedger.eip712DomainHash(),
            keccak256(abi.encode(DELEGATION_TYPEHASH, sessionKey, expiry, uint8(0xBF), uint256(1_000_000), tipRate, uint256(0)))
        ));
        (uint8 rv, bytes32 rr, bytes32 rs) = vm.sign(0xA1, regDigest);
        cawProfileLedger.registerSession(USER, sessionKey, expiry, 0xBF, 1_000_000, tipRate, 0, abi.encodePacked(rr, rs, rv));

        bytes32 ACTIONDATA_TYPEHASH = keccak256(
            "ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)"
        );
        bytes32 emptyRecipHash = keccak256(abi.encodePacked(new uint32[](0)));
        bytes32 emptyAmtHash   = keccak256(abi.encodePacked(new uint64[](0)));
        bytes32 emptyTextHash  = keccak256(new bytes(0));

        // 1. Synced validatorId (TOKEN_ID2) succeeds and receives implicit tip
        bytes memory act1 = _packAction(ACT_CAW, TOKEN_ID, 0, NETWORK_ID, 1);
        bytes32 d1 = keccak256(abi.encodePacked(
            "\x19\x01",
            cawActions.eip712DomainHash(),
            keccak256(abi.encode(
                ACTIONDATA_TYPEHASH, uint256(ACT_CAW), uint256(TOKEN_ID), uint256(0),
                uint256(0), uint256(NETWORK_ID), uint256(1), emptyRecipHash, emptyAmtHash, emptyTextHash
            ))
        ));
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(sessionPk, d1);

        uint256 valBalBefore = cawProfileLedger.cawBalanceOf(TOKEN_ID2);
        bytes memory sig1 = abi.encodePacked(uint16(1), uint16(1), v1, r1, s1);
        cawActions.processActions(TOKEN_ID2, abi.encodePacked(uint16(1), act1), sig1, 0, 0);
        // TOKEN_ID2 receives global distribution (5000 CAW) + implicit validator tip (500 CAW)
        assertGt(cawProfileLedger.cawBalanceOf(TOKEN_ID2) - valBalBefore, 5000 ether, "synced validator must receive implicit tip");

        // 2. Unsynced validatorId (UNMINTED_ID) reverts InvalidValidator() before ZeroOwner()
        bytes memory act2 = _packAction(ACT_CAW, TOKEN_ID, 0, NETWORK_ID, 2);
        bytes32 d2 = keccak256(abi.encodePacked(
            "\x19\x01",
            cawActions.eip712DomainHash(),
            keccak256(abi.encode(
                ACTIONDATA_TYPEHASH, uint256(ACT_CAW), uint256(TOKEN_ID), uint256(0),
                uint256(0), uint256(NETWORK_ID), uint256(2), emptyRecipHash, emptyAmtHash, emptyTextHash
            ))
        ));
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(sessionPk, d2);
        bytes memory sig2 = abi.encodePacked(uint16(1), uint16(1), v2, r2, s2);

        vm.expectRevert(CawActions.InvalidValidator.selector);
        cawActions.processActions(UNMINTED_ID, abi.encodePacked(uint16(1), act2), sig2, 0, 0);
    }
}
