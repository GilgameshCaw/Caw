// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawActions.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

// =============================================================================
// ImplicitTipOracleFallback.t.sol
//
// Regression tests for Audit #21:
//   When CawActions._getTipCost() returns 0 (tip oracle dormant, tip oracle
//   stale > 24h, or networkTipTargetWei == 0), session-key implicit tips must
//   fall back to `ba.perActionTipRate` (the session ceiling) in both the fast
//   path (L1707) and recipient path (L1752), matching the specification comment
//   at CawActions.sol:1239-1242.
//
// Does NOT use vm.etch(0x0100, ...).
// =============================================================================

contract ImplicitTipOracleFallbackTest is Test {
    uint32 constant NETWORK_ID   = 1;
    uint32 constant SENDER_ID    = 10;
    uint32 constant RECIPIENT_ID = 20;
    uint32 constant VALIDATOR_ID = 99;

    uint256 constant OWNER_PK   = 0xA11CE1;
    uint256 constant SESSION_PK = 0x5E55101;

    uint8 constant ACTION_CAW = 0;

    uint64 constant CEILING = 500; // whole CAW per action
    uint256 constant CAW_BASE_COST = 5000; // whole CAW protocol cost for ActionType.CAW
    uint256 constant INITIAL_BALANCE = 100_000 * 1e18; // 100,000 CAW in wei

    bytes32 constant DELEGATION_TYPEHASH = keccak256(
        "SessionDelegation(address sessionKey,uint64 expiry,uint8 scopeBitmap,uint256 spendLimit,uint64 perActionTipRate,uint256 nonce)"
    );
    bytes32 constant ACTIONDATA_TYPEHASH = keccak256(
        "ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)"
    );

    MockLayerZeroEndpoint lzEndpoint;
    CawProfileLedger      ledger;
    CawActions            actions;

    address owner;
    address sessionKey;
    address tipOracleEOA;

    function setUp() public {
        vm.warp(1_750_000_000);

        owner        = vm.addr(OWNER_PK);
        sessionKey   = vm.addr(SESSION_PK);
        tipOracleEOA = makeAddr("tipOracle");

        lzEndpoint = new MockLayerZeroEndpoint(40245);

        address predictedLedger  = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        address predictedActions = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);

        ledger = new CawProfileLedger(
            30101,
            address(lzEndpoint),
            address(0),
            address(this),     // _cawProfile = test contract (onlyOnMainnet)
            predictedActions,
            address(0xbeef),   // _erc1271Sibling dummy
            true,              // _bypassLZ
            address(this)
        );
        require(address(ledger) == predictedLedger, "ledger addr mismatch");

        actions = new CawActions(
            address(ledger),
            address(0),
            bytes32(0),
            address(0),
            tipOracleEOA,      // _capOracle = EOA controlled by tests
            0,
            0
        );
        require(address(actions) == predictedActions, "actions addr mismatch");

        // Mint & fund sender, recipient, and validator
        ledger.mint(SENDER_ID, owner, "sender", uint64(block.number));
        ledger.deposit(NETWORK_ID, SENDER_ID, INITIAL_BALANCE, address(0));

        ledger.mint(RECIPIENT_ID, makeAddr("recipient"), "recipient", uint64(block.number));
        ledger.auth(NETWORK_ID, RECIPIENT_ID, address(0));

        ledger.mint(VALIDATOR_ID, address(this), "validator", uint64(block.number));
        ledger.auth(NETWORK_ID, VALIDATOR_ID, address(0));
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _uq(uint256 weiPerCaw) internal pure returns (uint192) {
        return uint192((weiPerCaw * (2 ** 112)) / 1e18);
    }

    function _registerWalletSession(uint64 tipRate) internal {
        uint64 expiry = uint64(block.timestamp + 30 days);
        uint8 scope = 0xBF; // all bits except WITHDRAW
        uint256 spendLimit = 1_000_000; // whole CAW
        uint256 nonce = ledger.sessionNonce(owner);
        bytes32 domain = ledger.eip712DomainHash();

        bytes32 structHash = keccak256(abi.encode(
            DELEGATION_TYPEHASH,
            sessionKey,
            expiry,
            scope,
            spendLimit,
            tipRate,
            nonce
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domain, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);

        ledger.registerSession(
            owner,
            sessionKey,
            expiry,
            scope,
            spendLimit,
            tipRate,
            nonce,
            abi.encodePacked(r, s, v)
        );
    }

    function _packCaw(
        uint32 cawonce,
        uint32[] memory recipients,
        uint64[] memory amounts
    ) internal pure returns (bytes memory) {
        bytes memory out = abi.encodePacked(
            uint16(1),
            ACTION_CAW,
            SENDER_ID,
            uint32(0), // receiverId
            uint32(0), // receiverCawonce
            NETWORK_ID,
            cawonce,
            uint8(recipients.length),
            uint8(amounts.length)
        );
        for (uint256 i = 0; i < recipients.length; i++) {
            out = abi.encodePacked(out, recipients[i]);
        }
        for (uint256 i = 0; i < amounts.length; i++) {
            out = abi.encodePacked(out, amounts[i]);
        }
        out = abi.encodePacked(out, uint16(0)); // textLength = 0
        return out;
    }

    function _signCaw(
        uint32 cawonce,
        uint32[] memory recipients,
        uint64[] memory amounts
    ) internal view returns (bytes memory) {
        bytes32 recipHash = keccak256(abi.encodePacked(recipients));
        bytes32 amtHash   = keccak256(abi.encodePacked(amounts));
        bytes32 textHash  = keccak256(new bytes(0));

        bytes32 structHash = keccak256(abi.encode(
            ACTIONDATA_TYPEHASH,
            uint256(ACTION_CAW),
            uint256(SENDER_ID),
            uint256(0),
            uint256(0),
            uint256(NETWORK_ID),
            uint256(cawonce),
            recipHash,
            amtHash,
            textHash
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", actions.eip712DomainHash(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SESSION_PK, digest);

        return abi.encodePacked(uint16(1), uint16(1), v, r, s);
    }

    function _execCaw(
        uint32 cawonce,
        uint32[] memory recipients,
        uint64[] memory amounts
    ) internal {
        bytes memory packed = _packCaw(cawonce, recipients, amounts);
        bytes memory sigs   = _signCaw(cawonce, recipients, amounts);
        actions.processActions(VALIDATOR_ID, packed, sigs, 0, 0);
    }

    // -------------------------------------------------------------------------
    // Case 1: Tip Oracle dormant (tipState.ratio == 0), fast path (recipients=[])
    // -------------------------------------------------------------------------
    function test_case1_dormantOracle_fastPath_fallsBackToCeiling() public {
        _registerWalletSession(CEILING);
        // Set a non-zero networkTipTargetWei, but leave tipState.ratio == 0 (dormant)
        ledger.setNetworkTipTarget(NETWORK_ID, 2e11, 1);

        (, uint192 ratio) = actions.tipState();
        assertEq(ratio, 0, "tipState.ratio must be 0 (dormant)");

        uint256 senderBefore    = ledger.cawBalanceOf(SENDER_ID);
        uint256 validatorBefore = ledger.cawBalanceOf(VALIDATOR_ID);
        uint256 spentBefore     = actions.sessionSpent(owner, sessionKey);

        _execCaw(1, new uint32[](0), new uint64[](0));

        assertEq(ledger.cawBalanceOf(SENDER_ID), senderBefore - uint256(CEILING) * 1e18, "sender debited ceiling");
        assertEq(ledger.cawBalanceOf(VALIDATOR_ID), validatorBefore + uint256(CEILING) * 1e18, "validator credited ceiling");
        assertEq(actions.sessionSpent(owner, sessionKey), spentBefore + CAW_BASE_COST + CEILING, "sessionSpent incremented by base + ceiling");
    }

    // -------------------------------------------------------------------------
    // Case 2: Tip Oracle stale (block.timestamp - lastUpdatedAt > 24h), fast path
    // -------------------------------------------------------------------------
    function test_case2_staleOracle_fastPath_fallsBackToCeiling() public {
        _registerWalletSession(CEILING);
        // 2e11 wei / (1e9 wei/CAW) = 200 CAW (< ceiling 500) when fresh
        ledger.setNetworkTipTarget(NETWORK_ID, 2e11, 1);
        vm.prank(tipOracleEOA);
        actions.setTipRatio(_uq(1e9));

        // Warp past 24h staleness threshold
        vm.warp(block.timestamp + 24 hours + 1);

        uint256 senderBefore    = ledger.cawBalanceOf(SENDER_ID);
        uint256 validatorBefore = ledger.cawBalanceOf(VALIDATOR_ID);
        uint256 spentBefore     = actions.sessionSpent(owner, sessionKey);

        _execCaw(1, new uint32[](0), new uint64[](0));

        assertEq(ledger.cawBalanceOf(SENDER_ID), senderBefore - uint256(CEILING) * 1e18, "sender debited ceiling when stale");
        assertEq(ledger.cawBalanceOf(VALIDATOR_ID), validatorBefore + uint256(CEILING) * 1e18, "validator credited ceiling when stale");
        assertEq(actions.sessionSpent(owner, sessionKey), spentBefore + CAW_BASE_COST + CEILING, "sessionSpent incremented by base + ceiling when stale");
    }

    // -------------------------------------------------------------------------
    // Case 3: networkTipTargetWei == 0, recipient path (recipients=[r1], amounts=[100])
    // -------------------------------------------------------------------------
    function test_case3_zeroNetworkTipTarget_recipientPath_fallsBackToCeiling() public {
        _registerWalletSession(CEILING);
        // Oracle is fresh, but networkTipTargetWei == 0 -> target == 0
        vm.prank(tipOracleEOA);
        actions.setTipRatio(_uq(1e9));
        assertEq(ledger.networkTipTargetWei(NETWORK_ID), 0, "networkTipTargetWei must be 0");

        uint32[] memory recipients = new uint32[](1);
        recipients[0] = RECIPIENT_ID;
        uint64[] memory amounts = new uint64[](1);
        amounts[0] = 100;

        uint256 senderBefore    = ledger.cawBalanceOf(SENDER_ID);
        uint256 recipientBefore = ledger.cawBalanceOf(RECIPIENT_ID);
        uint256 validatorBefore = ledger.cawBalanceOf(VALIDATOR_ID);
        uint256 spentBefore     = actions.sessionSpent(owner, sessionKey);

        _execCaw(1, recipients, amounts);

        assertEq(ledger.cawBalanceOf(SENDER_ID), senderBefore - (100 + uint256(CEILING)) * 1e18, "sender debited amount + ceiling");
        assertEq(ledger.cawBalanceOf(RECIPIENT_ID), recipientBefore + 100 * 1e18, "recipient credited 100");
        assertEq(ledger.cawBalanceOf(VALIDATOR_ID), validatorBefore + uint256(CEILING) * 1e18, "validator credited ceiling");
        assertEq(actions.sessionSpent(owner, sessionKey), spentBefore + CAW_BASE_COST + 100 + CEILING, "sessionSpent incremented by base + amount + ceiling");
    }

    // -------------------------------------------------------------------------
    // Case 4: Tip Oracle active, 0 < target < ceiling -> uses target
    // -------------------------------------------------------------------------
    function test_case4_activeOracle_targetBelowCeiling_usesTarget() public {
        _registerWalletSession(CEILING);
        // 2e11 wei / (1e9 wei/CAW) = 200 CAW (< ceiling 500)
        ledger.setNetworkTipTarget(NETWORK_ID, 2e11, 1);
        vm.prank(tipOracleEOA);
        actions.setTipRatio(_uq(1e9));

        uint256 expectedTip = 200;
        uint256 senderBefore    = ledger.cawBalanceOf(SENDER_ID);
        uint256 validatorBefore = ledger.cawBalanceOf(VALIDATOR_ID);
        uint256 spentBefore     = actions.sessionSpent(owner, sessionKey);

        _execCaw(1, new uint32[](0), new uint64[](0));

        assertEq(ledger.cawBalanceOf(SENDER_ID), senderBefore - expectedTip * 1e18, "sender debited target (200)");
        assertEq(ledger.cawBalanceOf(VALIDATOR_ID), validatorBefore + expectedTip * 1e18, "validator credited target (200)");
        assertEq(actions.sessionSpent(owner, sessionKey), spentBefore + CAW_BASE_COST + expectedTip, "sessionSpent incremented by base + target (200)");
    }

    // -------------------------------------------------------------------------
    // Case 5: Tip Oracle active, target >= ceiling -> capped at ceiling
    // -------------------------------------------------------------------------
    function test_case5_activeOracle_targetAtOrAboveCeiling_capsAtCeiling() public {
        _registerWalletSession(CEILING);
        // 1e12 wei / (1e9 wei/CAW) = 1000 CAW (>= ceiling 500)
        ledger.setNetworkTipTarget(NETWORK_ID, 1e12, 1);
        vm.prank(tipOracleEOA);
        actions.setTipRatio(_uq(1e9));

        uint256 senderBefore    = ledger.cawBalanceOf(SENDER_ID);
        uint256 validatorBefore = ledger.cawBalanceOf(VALIDATOR_ID);
        uint256 spentBefore     = actions.sessionSpent(owner, sessionKey);

        _execCaw(1, new uint32[](0), new uint64[](0));

        assertEq(ledger.cawBalanceOf(SENDER_ID), senderBefore - uint256(CEILING) * 1e18, "sender debited ceiling (500)");
        assertEq(ledger.cawBalanceOf(VALIDATOR_ID), validatorBefore + uint256(CEILING) * 1e18, "validator credited ceiling (500)");
        assertEq(actions.sessionSpent(owner, sessionKey), spentBefore + CAW_BASE_COST + CEILING, "sessionSpent incremented by base + ceiling (500)");
    }

    // -------------------------------------------------------------------------
    // Case 6: perActionTipRate == 0 -> implicit tip remains 0
    // -------------------------------------------------------------------------
    function test_case6_zeroPerActionTipRate_noImplicitTip() public {
        _registerWalletSession(0);
        ledger.setNetworkTipTarget(NETWORK_ID, 2e11, 1);
        vm.prank(tipOracleEOA);
        actions.setTipRatio(_uq(1e9));

        uint256 senderBefore    = ledger.cawBalanceOf(SENDER_ID);
        uint256 validatorBefore = ledger.cawBalanceOf(VALIDATOR_ID);
        uint256 spentBefore     = actions.sessionSpent(owner, sessionKey);

        _execCaw(1, new uint32[](0), new uint64[](0));

        assertEq(ledger.cawBalanceOf(SENDER_ID), senderBefore, "sender balance unchanged");
        assertEq(ledger.cawBalanceOf(VALIDATOR_ID), validatorBefore, "validator balance unchanged");
        assertEq(actions.sessionSpent(owner, sessionKey), spentBefore + CAW_BASE_COST, "sessionSpent incremented by base cost only (no implicit tip)");
    }
}
