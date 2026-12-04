// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "./AuditRegressions2026_06_10.t.sol";

/// @notice Regression tests for CawProfile.depositFor() syncing Ledger.ownerOf
///         on the bypassLZ (lzDestId == mainnetLzId) path.
///
///         Plain CawProfile.mint() does not mirror ownerOf to CawProfileLedger.
///         Before this fix, depositFor() passed address(0) to ledger.deposit(),
///         leaving ownerOf == address(0) on plain-minted tokens even after
///         depositing and authenticating on the network.
contract DepositForOwnerSyncTest is AuditRegressionBase {
    function test_plainMint_thenDepositFor_syncsLedgerOwnerOf() public {
        // 1. Plain mint: L1 owner is USER, Ledger ownerOf is still address(0)
        cawProfile.mint(NETWORK_ID, USER, "plain", TOKEN_ID, 0);
        assertEq(cawProfile.ownerOf(TOKEN_ID), USER);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), address(0), "precondition: ledger ownerOf 0");

        // 2. Third-party depositFor on bypassLZ path (lzDestId == MAINNET_LZ_ID)
        uint256 depositAmt = 200 ether;
        cawToken.approve(address(cawProfile), depositAmt);
        cawProfile.depositFor(NETWORK_ID, TOKEN_ID, depositAmt, MAINNET_LZ_ID, 0);

        // 3. Ledger ownerOf must now be synced to USER (and authenticated = true)
        assertEq(
            cawProfileLedger.ownerOf(TOKEN_ID),
            USER,
            "depositFor must sync Ledger.ownerOf for plain-minted tokens"
        );
        assertTrue(cawProfileLedger.authenticated(NETWORK_ID, TOKEN_ID));
        assertEq(cawProfileLedger.ownerSessionEpoch(USER), 0, "initial owner sync must not bump epoch");
    }

    function test_plainMint_thenDeposit_syncsLedgerOwnerOf() public {
        cawProfile.mint(NETWORK_ID, USER, "plain2", TOKEN_ID, 0);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), address(0));

        uint256 depositAmt = 100 ether;
        vm.startPrank(USER);
        cawToken.approve(address(cawProfile), depositAmt);
        cawProfile.deposit(NETWORK_ID, TOKEN_ID, depositAmt, MAINNET_LZ_ID, 0);
        vm.stopPrank();

        assertEq(
            cawProfileLedger.ownerOf(TOKEN_ID),
            USER,
            "deposit() must sync Ledger.ownerOf for plain-minted tokens"
        );
        assertEq(cawProfileLedger.ownerSessionEpoch(USER), 0);
    }

    function test_existingOwner_depositFor_laterBlock_doesNotBumpEpochOrRewriteStamp() public {
        // Token already has Ledger.ownerOf == USER via mintAndDeposit
        _mintAndDeposit(USER, TOKEN_ID, 100 ether);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER);
        assertEq(cawProfileLedger.ownerSessionEpoch(USER), 0);
        uint64 stampBefore = cawProfileLedger.lastOwnerUpdateBlock(TOKEN_ID);

        // Advance block so _setOwnerOf would run if not skipped
        vm.roll(block.number + 1);

        uint256 topUp = 50 ether;
        cawToken.approve(address(cawProfile), topUp);
        cawProfile.depositFor(NETWORK_ID, TOKEN_ID, topUp, MAINNET_LZ_ID, 0);

        // Owner unchanged -> epoch must NOT bump and lastOwnerUpdateBlock must NOT be rewritten
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER);
        assertEq(cawProfileLedger.ownerSessionEpoch(USER), 0, "same-owner depositFor must not bump epoch");
        assertEq(
            cawProfileLedger.lastOwnerUpdateBlock(TOKEN_ID),
            stampBefore,
            "same-owner depositFor must skip redundant _setOwnerOf"
        );
    }

    function test_depositFor_thenSameBlockTransfer_updatesLedgerOwnerAndBumpsEpoch() public {
        address user2 = makeAddr("user2");

        // Plain mint -> depositFor -> same-block transfer to user2
        cawProfile.mint(NETWORK_ID, USER, "sameblk-dep", TOKEN_ID, 0);
        uint256 depositAmt = 1 wei;
        cawToken.approve(address(cawProfile), depositAmt);
        cawProfile.depositFor(NETWORK_ID, TOKEN_ID, depositAmt, MAINNET_LZ_ID, 0);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER);

        // Transfer in the exact same block
        vm.prank(USER);
        cawProfile.transferFrom(USER, user2, TOKEN_ID);

        assertEq(cawProfile.ownerOf(TOKEN_ID), user2);
        assertEq(
            cawProfileLedger.ownerOf(TOKEN_ID),
            user2,
            "same-block transfer after depositFor must update Ledger.ownerOf"
        );
        assertEq(cawProfileLedger.ownerSessionEpoch(USER), 1, "previous owner session epoch must bump");
    }

    function test_authenticate_thenSameBlockTransfer_updatesLedgerOwnerAndBumpsEpoch() public {
        address user2 = makeAddr("user2");

        // Plain mint -> authenticate -> same-block transfer to user2 (reproduces existing master bug)
        cawProfile.mint(NETWORK_ID, USER, "sameblk-auth", TOKEN_ID, 0);
        vm.startPrank(USER);
        cawProfile.authenticate(NETWORK_ID, TOKEN_ID, MAINNET_LZ_ID, 0);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER);

        cawProfile.transferFrom(USER, user2, TOKEN_ID);
        vm.stopPrank();

        assertEq(cawProfile.ownerOf(TOKEN_ID), user2);
        assertEq(
            cawProfileLedger.ownerOf(TOKEN_ID),
            user2,
            "same-block transfer after authenticate must update Ledger.ownerOf"
        );
        assertEq(cawProfileLedger.ownerSessionEpoch(USER), 1, "previous owner session epoch must bump");
    }

    function test_sameBlockChainedTransfer_updatesLedgerOwnerToFinalHolder() public {
        address user2 = makeAddr("user2");
        address user3 = makeAddr("user3");

        _mintAndDeposit(USER, TOKEN_ID, 100 ether);
        vm.roll(block.number + 1);

        // Chained transfers USER -> user2 -> user3 in the exact same block
        vm.prank(USER);
        cawProfile.transferFrom(USER, user2, TOKEN_ID);
        vm.prank(user2);
        cawProfile.transferFrom(user2, user3, TOKEN_ID);

        assertEq(cawProfile.ownerOf(TOKEN_ID), user3);
        assertEq(
            cawProfileLedger.ownerOf(TOKEN_ID),
            user3,
            "same-block chained transfer must leave Ledger.ownerOf at final holder"
        );
        assertEq(cawProfileLedger.ownerSessionEpoch(USER), 1);
        assertEq(cawProfileLedger.ownerSessionEpoch(user2), 1);
    }

    function _likeActionDigest(
        uint32 senderId,
        uint32 receiverId,
        uint32 networkId,
        uint32 cawonce
    ) internal view returns (bytes32) {
        bytes32 ACTIONDATA_TYPEHASH = keccak256(
            "ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)"
        );
        bytes32 emptyHash = keccak256("");
        bytes32 structHash = keccak256(abi.encode(
            ACTIONDATA_TYPEHASH,
            uint256(1), // LIKE
            uint256(senderId),
            uint256(receiverId),
            uint256(0),
            uint256(networkId),
            uint256(cawonce),
            emptyHash,
            emptyHash,
            emptyHash
        ));
        return keccak256(abi.encodePacked("\x19\x01", cawActions.eip712DomainHash(), structHash));
    }

    function test_cawActions_rejectsPreviousOwner_afterSameBlockTransfer() public {
        // Fund TOKEN_ID with enough CAW for LIKE action (baseline 5,000 CAW)
        cawProfile.mint(NETWORK_ID, USER, "act-auth", TOKEN_ID, 0);
        uint256 depositAmt = 10_000 ether;
        cawToken.approve(address(cawProfile), depositAmt);
        cawProfile.depositFor(NETWORK_ID, TOKEN_ID, depositAmt, MAINNET_LZ_ID, 0);

        // Also ensure validator (TOKEN_ID2) exists on Ledger
        _mintAndDeposit(USER2, TOKEN_ID2, 100 ether);

        // Same-block transfer of TOKEN_ID from USER (pk=0xA1) -> USER2 (pk=0xA2)
        vm.prank(USER);
        cawProfile.transferFrom(USER, USER2, TOKEN_ID);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER2);

        uint32 cawonce0 = uint32(cawActions.nextCawonce(TOKEN_ID));
        bytes memory groupBytes = _packAction(1, TOKEN_ID, TOKEN_ID2, NETWORK_ID, cawonce0); // LIKE
        bytes32 digest = _likeActionDigest(TOKEN_ID, TOKEN_ID2, NETWORK_ID, cawonce0);

        // 1. Previous owner (USER, pk=0xA1) signs the action -> CawActions must reject it
        (uint8 vOld, bytes32 rOld, bytes32 sOld) = vm.sign(0xA1, digest);
        vm.prank(address(cawActions));
        vm.expectRevert();
        cawActions.processGroupSingle(
            TOKEN_ID2,
            groupBytes,
            vOld,
            rOld,
            sOld,
            1,
            address(0)
        );
        assertEq(cawActions.nextCawonce(TOKEN_ID), cawonce0, "previous owner action must not execute");

        // 2. New owner (USER2, pk=0xA2) signs the same action -> CawActions must accept it
        (uint8 vNew, bytes32 rNew, bytes32 sNew) = vm.sign(0xA2, digest);
        vm.prank(address(cawActions));
        cawActions.processGroupSingle(
            TOKEN_ID2,
            groupBytes,
            vNew,
            rNew,
            sNew,
            1,
            address(0)
        );
        assertEq(cawActions.nextCawonce(TOKEN_ID), cawonce0 + 1, "new owner action must succeed");
    }

    function test_setOwnerOf_preservesCL4_accessControl_zeroStamp_and_staleStamp() public {
        address attacker = makeAddr("attacker");

        _mintAndDeposit(USER, TOKEN_ID, 100 ether);
        vm.roll(100);
        vm.prank(USER);
        cawProfile.transferFrom(USER, USER2, TOKEN_ID);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER2);
        assertEq(cawProfileLedger.lastOwnerUpdateBlock(TOKEN_ID), 100);

        // 1. Non-cawProfile caller reverts with NotMainnet()
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSignature("NotMainnet()"));
        cawProfileLedger.setOwnerOf(TOKEN_ID, attacker, 100);

        // 2. stamp == 0 is safely ignored (no underflow, owner & stamp unchanged)
        vm.prank(address(cawProfile));
        cawProfileLedger.setOwnerOf(TOKEN_ID, attacker, 0);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER2);
        assertEq(cawProfileLedger.lastOwnerUpdateBlock(TOKEN_ID), 100);

        // 3. Stale stamp (< lastOwnerUpdateBlock) is rejected (CL-4 invariant preserved)
        vm.prank(address(cawProfile));
        cawProfileLedger.setOwnerOf(TOKEN_ID, attacker, 99);
        assertEq(cawProfileLedger.ownerOf(TOKEN_ID), USER2);
        assertEq(cawProfileLedger.lastOwnerUpdateBlock(TOKEN_ID), 100);
    }
}
