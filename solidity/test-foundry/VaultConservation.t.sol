// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

// =============================================================================
// VaultConservation.t.sol — Foundry invariant test
//
// Properties:
//   1. CawProfile.totalCaw == ghost_realDeposited - ghost_realWithdrawn
//      after EVERY deposit, spend-and-distribute, and withdraw operation.
//   2. Vault solvency: CAW.balanceOf(cawProfile) >= cawProfile.totalCaw().
//   3. L2 mirror matches L1: cawProfileLedger.totalCaw() == cawProfile.totalCaw().
//   4. Per-peer accounting: cawProfile.cawDepositedByPeer(MAINNET_LZ_ID) == cawProfile.totalCaw()
//      and == CAW.balanceOf(cawProfile) - sum(withdrawable) (handler_withdraw completes
//      setWithdrawable + withdrawTo in one step, so sumWithdrawable is 0 between calls).
//   5. L2 actor solvency (accounting for rounding):
//      sum(cawProfileLedger.cawBalanceOf(tokenIds[i])) <= cawProfileLedger.totalCaw().
//   6. rewardMultiplier is monotonically non-decreasing (>= 1e18 and >= ghost_maxMultiplier).
//
// Setup: full bypassLZ co-deployment (CawProfile ↔ CawProfileLedger on the same
//        Foundry chain). Uses MintableCaw as the ERC-20. Real CawNetworkManager,
//        real CawProfile, real CawProfileLedger — no mocks for the core vault logic.
//
// Withdrawal & redistribution paths:
//   - handler_withdraw exercises the real L2→L1 bypassLZ path:
//     cawProfileLedger.withdraw -> cawProfileLedger.setWithdrawable -> cawProfile.withdrawTo.
//   - handler_spendAndDistribute exercises cawProfileLedger.spendAndDistribute to
//     advance rewardMultiplier while conserving totalCaw.
// =============================================================================

import "forge-std/Test.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

// ---------------------------------------------------------------------------
// Inline stubs
// ---------------------------------------------------------------------------

contract StubBuyAndBurn_VC {
    receive() external payable {}
    function swapAndSplit(uint256 /*minCawOut*/, address /*recipient*/)
        external payable returns (uint256)
    { return 0; }
}

contract StubCawProfileURI_VC {
    function generate(string memory) external pure returns (string memory) { return ""; }
}

// ---------------------------------------------------------------------------
// Handler — inherits Test so vm.* and bound() are available.
// ---------------------------------------------------------------------------
contract VaultConservationHandler is Test {
    CawProfile        public cawProfile;
    CawProfileLedger  public cawProfileLedger;
    MintableCaw       public cawToken;

    address[5] public actors;
    uint32[5]  public tokenIds;
    uint32     public networkId;

    uint256 public ghost_realDeposited;
    uint256 public ghost_realWithdrawn;
    uint256 public ghost_withdrawCalls;
    uint256 public ghost_spendCalls;
    uint256 public ghost_maxMultiplier = 1e18;

    address internal constant CAW_ACTIONS = address(0xdead);
    uint32  internal constant MAINNET_LZ_ID = 1;
    uint256 internal constant MAX_AMOUNT = 1_000_000 ether;

    constructor(
        CawProfile       _cawProfile,
        CawProfileLedger _cawProfileLedger,
        MintableCaw      _cawToken,
        address[5] memory _actors,
        uint32[5]  memory _tokenIds,
        uint32 _networkId
    ) {
        cawProfile       = _cawProfile;
        cawProfileLedger = _cawProfileLedger;
        cawToken         = _cawToken;
        actors           = _actors;
        tokenIds         = _tokenIds;
        networkId        = _networkId;
    }

    function _findFundedActor(uint256 startIdx) internal view returns (uint256 idx, uint256 l2Bal) {
        for (uint256 i = 0; i < 5; i++) {
            uint256 candidate = (startIdx + i) % 5;
            uint256 bal = cawProfileLedger.cawBalanceOf(tokenIds[candidate]);
            if (bal > 0) {
                return (candidate, bal);
            }
        }
        return (startIdx, 0);
    }

    function handler_deposit(uint256 actorSeed, uint256 amountSeed) external {
        uint256 idx   = bound(actorSeed, 0, 4);
        address actor = actors[idx];
        uint32  tid   = tokenIds[idx];

        uint256 available = cawToken.balanceOf(actor);
        if (available == 0) return;
        uint256 amount = bound(amountSeed, 1, available > MAX_AMOUNT ? MAX_AMOUNT : available);

        vm.startPrank(actor);
        cawToken.approve(address(cawProfile), amount);
        cawProfile.depositFor(networkId, tid, amount, MAINNET_LZ_ID, 0);
        vm.stopPrank();

        ghost_realDeposited += amount;
    }

    /// @notice Exercise the real bypassLZ L2→L1 withdrawal path for a funded actor.
    function handler_withdraw(uint256 actorSeed, uint256 amountSeed) external {
        uint256 startIdx = bound(actorSeed, 0, 4);
        (uint256 idx, uint256 l2Bal) = _findFundedActor(startIdx);
        if (l2Bal == 0) return;

        address actor = actors[idx];
        uint32  tid   = tokenIds[idx];
        uint256 amount = bound(amountSeed, 1, l2Bal > MAX_AMOUNT ? MAX_AMOUNT : l2Bal);

        uint32[] memory tids = new uint32[](1);
        tids[0] = tid;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = amount;

        vm.startPrank(CAW_ACTIONS);
        cawProfileLedger.withdraw(tid, amount);
        cawProfileLedger.setWithdrawable(tids, amounts, 0);
        vm.stopPrank();

        vm.prank(actor);
        cawProfile.withdrawTo(networkId, tid, actor, 0, 0);

        ghost_realWithdrawn += amount;
        ghost_withdrawCalls++;
    }

    /// @notice Exercise pure-redistribution spendAndDistribute to advance rewardMultiplier.
    function handler_spendAndDistribute(uint256 actorSeed, uint256 amountSeed) external {
        uint256 startIdx = bound(actorSeed, 0, 4);
        (uint256 idx, uint256 l2Bal) = _findFundedActor(startIdx);
        if (l2Bal == 0) return;

        uint32  tid    = tokenIds[idx];
        uint256 amount = bound(amountSeed, 1, l2Bal > MAX_AMOUNT ? MAX_AMOUNT : l2Bal);
        uint256 beforeMult = cawProfileLedger.rewardMultiplier();

        vm.prank(CAW_ACTIONS);
        cawProfileLedger.spendAndDistribute(tid, amount, amount);

        uint256 afterMult = cawProfileLedger.rewardMultiplier();
        assertGe(afterMult, beforeMult, "rewardMultiplier decreased");
        if (afterMult > ghost_maxMultiplier) {
            ghost_maxMultiplier = afterMult;
        }
        ghost_spendCalls++;
    }

    function handler_replenish(uint256 actorSeed) external {
        uint256 idx = bound(actorSeed, 0, 4);
        cawToken.mint(actors[idx], 1_000_000 ether);
    }
}

// ---------------------------------------------------------------------------
// Invariant test
// ---------------------------------------------------------------------------
contract VaultConservationTest is Test {
    CawProfile           cawProfile;
    CawProfileLedger     cawProfileLedger;
    MintableCaw          cawToken;
    CawNetworkManager    networkManager;
    StubBuyAndBurn_VC    buyAndBurn;
    StubCawProfileURI_VC uriGen;

    VaultConservationHandler handler;

    uint32 constant MAINNET_LZ_ID = 1;
    uint32 constant NETWORK_ID    = 1;

    address[5] actors;
    uint32[5]  tokenIds;

    /// @notice Satisfies ICawWithdrawGate so CawProfile.withdrawTo succeeds when
    ///         this test contract acts as the minter.
    function checkWithdrawAllowed(uint32, address) external pure {}

    function setUp() public {
        // ── Pre-deployment nonce prediction ───────────────────────────────────
        // CawProfileLedger (nonce+6) needs CawProfile's address at construct time.
        // CawProfile (nonce+7) needs CawProfileLedger's address at construct time.
        // Deploy order: cawToken(+0) → buyAndBurn(+1) → uriGen(+2) → lzL1(+3) →
        //               lzL2(+4) → networkManager(+5) → cawProfileLedger(+6) →
        //               cawProfile(+7).
        uint256 baseNonce = vm.getNonce(address(this));
        address predictedLedger  = vm.computeCreateAddress(address(this), baseNonce + 6);
        address predictedProfile = vm.computeCreateAddress(address(this), baseNonce + 7);

        cawToken   = new MintableCaw();           // nonce+0
        buyAndBurn = new StubBuyAndBurn_VC();     // nonce+1
        uriGen     = new StubCawProfileURI_VC();  // nonce+2

        MockLayerZeroEndpoint lzL1 = new MockLayerZeroEndpoint(MAINNET_LZ_ID); // nonce+3
        MockLayerZeroEndpoint lzL2 = new MockLayerZeroEndpoint(2);             // nonce+4

        networkManager = new CawNetworkManager(address(buyAndBurn));           // nonce+5

        // nonce+6: CawProfileLedger — takes predicted CawProfile address so it can
        // call setOwnerOf / deposit / etc. directly (bypassLZ co-deployment mode).
        cawProfileLedger = new CawProfileLedger(  // nonce+6
            MAINNET_LZ_ID,
            address(lzL2),
            address(0),           // capOracle dormant
            predictedProfile,     // _cawProfile: predicted at nonce+7
            address(0xdead),      // _cawActions: pranked by handler for withdraw/spendAndDistribute
            address(0xcafe),      // _erc1271Sibling: dummy
            true,                 // _bypassLZ: co-deployment mode
            address(this)         // _pathwayExpander: test contract acts as it
        );
        require(address(cawProfileLedger) == predictedLedger, "ledger nonce mismatch");

        // nonce+7: CawProfile — takes the already-deployed CawProfileLedger address.
        // Minter immutable on CawProfile post-V2; test address acts as the
        // minter so the test contract can call mint() directly and implement
        // ICawWithdrawGate.checkWithdrawAllowed.
        cawProfile = new CawProfile(  // nonce+7
            address(cawToken), address(uriGen), address(buyAndBurn),
            address(networkManager), address(lzL1), MAINNET_LZ_ID, address(0),
            address(cawProfileLedger), address(0xEAFEEDA1), address(this)
        );
        require(address(cawProfile) == predictedProfile, "profile nonce mismatch");

        networkManager.createNetwork("TestNet", address(this), 2, 0, 0, 0, 0, 5e11);

        for (uint256 i = 0; i < 5; i++) {
            actors[i]   = vm.addr(i + 1);
            tokenIds[i] = uint32(i + 1);
            cawToken.mint(actors[i], 10_000_000 ether);
            cawProfile.mint(
                NETWORK_ID, actors[i],
                string(abi.encodePacked("user", vm.toString(i + 1))),
                tokenIds[i], 0
            );
        }

        handler = new VaultConservationHandler(
            cawProfile, cawProfileLedger, cawToken,
            actors, tokenIds, NETWORK_ID
        );

        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](4);
        selectors[0] = handler.handler_deposit.selector;
        selectors[1] = handler.handler_withdraw.selector;
        selectors[2] = handler.handler_spendAndDistribute.selector;
        selectors[3] = handler.handler_replenish.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function test_withdrawAndMultiplierProgress() public {
        handler.handler_deposit(0, 500_000 ether);
        handler.handler_deposit(1, 500_000 ether);
        handler.handler_spendAndDistribute(0, 100_000 ether);
        handler.handler_withdraw(1, 200_000 ether);

        assertGt(handler.ghost_withdrawCalls(), 0, "expected real withdraw execution");
        assertGt(handler.ghost_spendCalls(), 0, "expected spendAndDistribute execution");
        assertGt(cawProfileLedger.rewardMultiplier(), 1e18, "expected rewardMultiplier to advance");

        invariant_vaultConservation();
        invariant_vaultSolvency();
        invariant_l2MirrorMatchesL1();
        invariant_rewardMultiplierNonDecreasing();
        invariant_peerDepositAccountingMatchesTotalCaw();
        invariant_l2ActorBalancesBoundedByTotalCaw();
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_vaultConservation() public view {
        uint256 expected = handler.ghost_realDeposited() - handler.ghost_realWithdrawn();
        assertEq(
            cawProfile.totalCaw(),
            expected,
            "VaultConservation: totalCaw != deposited - withdrawn"
        );
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_vaultSolvency() public view {
        assertGe(
            cawToken.balanceOf(address(cawProfile)),
            cawProfile.totalCaw(),
            "Solvency: vault CAW balance < totalCaw"
        );
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_l2MirrorMatchesL1() public view {
        assertEq(
            cawProfileLedger.totalCaw(),
            cawProfile.totalCaw(),
            "L2Mirror: cawProfileLedger.totalCaw != cawProfile.totalCaw"
        );
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_rewardMultiplierNonDecreasing() public view {
        uint256 mult = cawProfileLedger.rewardMultiplier();
        assertGe(mult, 1e18, "rewardMultiplier fell below initial value");
        assertGe(mult, handler.ghost_maxMultiplier(), "rewardMultiplier regressed below ghost max");
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_peerDepositAccountingMatchesTotalCaw() public view {
        uint256 peerDeposited = cawProfile.cawDepositedByPeer(MAINNET_LZ_ID);
        assertEq(
            peerDeposited,
            cawProfile.totalCaw(),
            "PeerAccounting: cawDepositedByPeer(MAINNET_LZ_ID) != totalCaw"
        );
        // Single-step withdrawal assumption: handler_withdraw invokes setWithdrawable
        // and withdrawTo atomically in the same call, so pending withdrawable sums to 0
        // between handler calls; we still subtract sumWithdrawable explicitly to match
        // the canonical vault balance equation.
        uint256 sumWithdrawable = 0;
        for (uint256 i = 0; i < 5; i++) {
            sumWithdrawable += cawProfile.withdrawable(tokenIds[i]);
        }
        assertEq(
            peerDeposited,
            cawToken.balanceOf(address(cawProfile)) - sumWithdrawable,
            "PeerAccounting: cawDepositedByPeer != vaultBalance - sumWithdrawable"
        );
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_l2ActorBalancesBoundedByTotalCaw() public view {
        uint256 sumBalances = 0;
        for (uint256 i = 0; i < 5; i++) {
            sumBalances += cawProfileLedger.cawBalanceOf(tokenIds[i]);
        }
        assertLe(
            sumBalances,
            cawProfileLedger.totalCaw(),
            "L2Solvency: sum(cawBalanceOf) > cawProfileLedger.totalCaw"
        );
    }
}
