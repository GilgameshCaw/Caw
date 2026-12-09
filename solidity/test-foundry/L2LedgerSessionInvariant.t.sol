// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

/// @dev Handler for CawProfileLedger L2 balance conservation (zero-burn CawActions pattern)
///      and wallet-scoped session revocation / expiry invariants.
contract L2LedgerSessionHandler is Test {
    CawProfileLedger public ledger;
    address public actionsAddr;
    address[] public owners;
    uint32[] public activeTokens; // 1..4 (eligible for deposits/actions)
    uint32 public constant UNDEPOSITED_TOKEN = 5; // never deposited or tipped

    uint256 public ghostDeposited;
    uint256 public ghostWithdrawn;
    uint256 public maxRoundingDust;
    uint64 public stampCounter = 1;

    mapping(bytes4 => uint256) public successCount;

    address public constant SESSION_KEY = address(0x5E55104);
    mapping(address => uint256) public sessionLimitByOwner;
    mapping(address => uint64) public sessionExpiryByOwner;
    mapping(address => bool) public sessionRevokedByOwner;
    uint256 public effectiveExpiredChecks;
    bool public expiredSessionMisbehaved;

    constructor(
        CawProfileLedger _ledger,
        address _actionsAddr,
        address[] memory _owners,
        uint32[] memory _activeTokens
    ) {
        ledger = _ledger;
        actionsAddr = _actionsAddr;
        owners = _owners;
        activeTokens = _activeTokens;
    }

    function _token(uint256 seed) internal view returns (uint32) {
        return activeTokens[seed % activeTokens.length];
    }

    function _owner(uint256 seed) internal view returns (address) {
        return owners[seed % owners.length];
    }

    function deposit(uint256 tokenSeed, uint256 wholeAmount) external {
        uint32 tid = _token(tokenSeed);
        wholeAmount = bound(wholeAmount, 1, 100_000);
        uint256 weiAmount = wholeAmount * 1e18;
        address owner = ledger.ownerOf(tid);
        ledger.deposit(1, tid, weiAmount, owner);
        ghostDeposited += weiAmount;
        // addToBalance -> setCawBalance truncates shares by at most 1 share (< rewardMultiplier / 1e18 + 2 wei)
        maxRoundingDust += ledger.rewardMultiplier() / 1e18 + 2;
        successCount[msg.sig]++;
    }

    /// @dev Mirrors real CawActions zero-burn conservation: amountToSpend == amountToDistribute + recipientAmount
    function actionSpendAndDistribute(
        uint256 tokenSeed,
        uint256 recipientSeed,
        uint256 wholeDist,
        uint256 wholeTip
    ) external {
        uint32 tid = _token(tokenSeed);
        uint32 rid = _token(recipientSeed);
        uint256 balWhole = ledger.cawBalanceOf(tid) / 1e18;
        if (balWhole < 2) return;

        wholeDist = bound(wholeDist, 0, balWhole / 2);
        wholeTip = bound(wholeTip, 0, balWhole - wholeDist);
        uint256 wholeSpend = wholeDist + wholeTip;
        if (wholeSpend == 0) return;

        uint256 rmBefore = ledger.rewardMultiplier();
        uint256 totalBefore = ledger.totalCaw();
        uint256 balBefore = ledger.cawBalanceOf(tid);
        uint256 denom = totalBefore > balBefore ? totalBefore - balBefore : 0;

        vm.prank(actionsAddr);
        try ledger.spendDistributeAndAddTokensToBalance(tid, wholeSpend, wholeDist, rid, wholeTip) {
            uint256 rmAfter = ledger.rewardMultiplier();
            // Derivation (CawProfileLedger L402, L513, L352):
            //   1) rewardMultiplier += rm * dist / denom truncates delta_rm by < 1,
            //      losing at most denom * 1 / rmBefore wei across holders (only when multiplier grows).
            //   2) setCawBalance(tid, ...) truncates shares by < 1, losing at most rmAfter / 1e18 + 2 wei.
            //   3) addToBalance(rid, tip) -> setCawBalance adds another <= rmAfter / 1e18 + 2 wei when tip > 0.
            if (denom >= wholeDist * 1e18 && denom > 0) {
                // Existing share-truncation dust scales proportionally with rmAfter / rmBefore
                maxRoundingDust = (maxRoundingDust * rmAfter) / rmBefore + 1 + denom / rmBefore + rmAfter / 1e18 + 2;
            } else {
                maxRoundingDust += rmAfter / 1e18 + 2;
            }
            if (wholeTip > 0) {
                maxRoundingDust += rmAfter / 1e18 + 2;
            }
            successCount[msg.sig]++;
        } catch {}
    }

    function withdrawToL1(uint256 tokenSeed, uint256 wholeAmount) external {
        uint32 tid = _token(tokenSeed);
        uint256 balWhole = ledger.cawBalanceOf(tid) / 1e18;
        if (balWhole == 0) return;
        wholeAmount = bound(wholeAmount, 1, balWhole);

        vm.prank(actionsAddr);
        try ledger.withdrawTokens(tid, wholeAmount) {
            ghostWithdrawn += wholeAmount * 1e18;
            maxRoundingDust += ledger.rewardMultiplier() / 1e18 + 2;
            successCount[msg.sig]++;
        } catch {}
    }

    function registerWalletSession(uint256 ownerSeed, uint64 duration, uint256 limit) external {
        address owner = _owner(ownerSeed);
        duration = uint64(bound(duration, 60, 2 days));
        limit = bound(limit, 1 ether, 100_000 ether);
        uint64 expiry = uint64(block.timestamp + duration);

        ledger.registerSessionFromL1(owner, SESSION_KEY, expiry, limit, 0);
        sessionLimitByOwner[owner] = limit;
        sessionExpiryByOwner[owner] = expiry;
        sessionRevokedByOwner[owner] = false;
        successCount[msg.sig]++;
    }

    function revokeWalletSession(uint256 ownerSeed) external {
        address owner = _owner(ownerSeed);
        vm.prank(owner);
        try ledger.revokeSession(SESSION_KEY) {
            sessionRevokedByOwner[owner] = true;
            successCount[msg.sig]++;
        } catch {}
    }

    function transferTokenOwner(uint256 tokenSeed, uint256 newOwnerSeed) external {
        uint32 tid = _token(tokenSeed);
        address prevOwner = ledger.ownerOf(tid);
        address newOwner = _owner(newOwnerSeed);
        vm.roll(block.number + 1);
        ledger.setOwnerOf(tid, newOwner, uint64(block.number));
        // _setOwnerOf bumps ownerSessionEpoch[prevOwner] when ownership changes,
        // automatically invalidating prevOwner's wallet-scoped sessions.
        if (prevOwner != address(0) && prevOwner != newOwner) {
            sessionRevokedByOwner[prevOwner] = true;
        }
        successCount[msg.sig]++;
    }

    function warpAndRoll(uint64 dt) external {
        dt = uint64(bound(dt, 1 hours, 3 days));
        vm.warp(block.timestamp + dt);
        vm.roll(block.number + 1);
        _verifyExpiredSessions();
        successCount[msg.sig]++;
    }

    function checkExpiredSession(uint256 ownerSeed) external {
        address o = _owner(ownerSeed);
        uint64 expectedExpiry = sessionExpiryByOwner[o];
        if (expectedExpiry == 0 || sessionRevokedByOwner[o]) return;
        if (block.timestamp < expectedExpiry) {
            vm.warp(expectedExpiry);
            vm.roll(block.number + 1);
        }
        _verifyExpiredSessions();
        successCount[msg.sig]++;
    }

    function _verifyExpiredSessions() internal {
        for (uint256 i = 0; i < owners.length; i++) {
            address o = owners[i];
            uint64 expectedExpiry = sessionExpiryByOwner[o];
            if (expectedExpiry > 0 && !sessionRevokedByOwner[o] && block.timestamp >= expectedExpiry) {
                CawProfileLedger.StoredSession memory s = ledger.validSession(o, SESSION_KEY);
                // Record state must retain stored expiry, and runtime expiry check (block.timestamp >= s.expiry) must reject it
                if (s.expiry != expectedExpiry || s.expiry > block.timestamp) {
                    expiredSessionMisbehaved = true;
                }
                effectiveExpiredChecks++;
            }
        }
    }
}

contract L2LedgerSessionInvariantTest is Test {
    CawProfileLedger ledger;
    L2LedgerSessionHandler handler;
    address actionsAddr = address(0xAC71045);
    address[] owners;
    uint32[] activeTokens;

    function setUp() public {
        MockLayerZeroEndpoint ep = new MockLayerZeroEndpoint(1);
        for (uint256 i = 0; i < 4; i++) {
            owners.push(address(uint160(0x2000 + i)));
        }
        for (uint32 tid = 1; tid <= 4; tid++) {
            activeTokens.push(tid);
        }

        uint64 nonce = vm.getNonce(address(this));
        address predictedHandler = vm.computeCreateAddress(address(this), nonce + 1);
        ledger = new CawProfileLedger(
            1,
            address(ep),
            address(0),
            predictedHandler,
            actionsAddr,
            address(0xcafe),
            true,
            address(this)
        );
        handler = new L2LedgerSessionHandler(ledger, actionsAddr, owners, activeTokens);
        require(address(handler) == predictedHandler, "handler addr mismatch");

        vm.startPrank(address(handler));
        for (uint32 tid = 1; tid <= 4; tid++) {
            ledger.mint(tid, owners[tid - 1], string(abi.encodePacked("user", vm.toString(tid))), 1);
        }
        ledger.mint(handler.UNDEPOSITED_TOKEN(), owners[0], "undeposited", 1);
        vm.stopPrank();

        targetContract(address(handler));
    }

    /// @dev Revoked sessions must return expiry == 0; expired sessions may still return
    ///      their stored non-zero expiry <= block.timestamp (intentional M-1 design so
    ///      CawActions reverts SessionExpired instead of falling through to ERC-1271).
    function invariant_sessionRevocationAndExpiryEnforced() public view {
        assertFalse(handler.expiredSessionMisbehaved(), "Expired session runtime check misbehaved");
        for (uint256 i = 0; i < owners.length; i++) {
            address o = owners[i];
            CawProfileLedger.StoredSession memory s = ledger.validSession(o, handler.SESSION_KEY());
            uint64 expectedExpiry = handler.sessionExpiryByOwner(o);
            if (handler.sessionRevokedByOwner(o)) {
                assertEq(s.expiry, 0, "Revoked session must not be valid");
            } else if (expectedExpiry > block.timestamp) {
                // Positive check: active, unrevoked, unexpired session must be authorized
                assertEq(s.expiry, expectedExpiry, "Active session must be returned as valid");
                assertEq(s.spendLimit, handler.sessionLimitByOwner(o), "Active session spendLimit mismatch");
            } else if (expectedExpiry > 0 && expectedExpiry <= block.timestamp) {
                // Direct expired-session check: record retains stored expiry (M-1), while block.timestamp >= expiry enforces rejection
                assertEq(s.expiry, expectedExpiry, "Expired session must retain stored expiry");
                assertLe(s.expiry, block.timestamp, "Expired session must be <= block.timestamp");
            }
        }
    }

    function afterInvariant() public view {
        console2.log("RUN_L2_EXPIRED", handler.effectiveExpiredChecks());
    }

    function invariant_callSummary() public view {
        console2.log("L2 effectiveExpiredChecks:", handler.effectiveExpiredChecks());
    }

    function invariant_noNegativeOrPhantomBalance() public view {
        assertEq(ledger.cawBalanceOf(handler.UNDEPOSITED_TOKEN()), 0, "Undeposited token gained phantom balance");
        for (uint256 i = 0; i < activeTokens.length; i++) {
            assertLe(ledger.cawBalanceOf(activeTokens[i]), handler.ghostDeposited(), "Token balance exceeds total deposited");
        }
    }

    /// @dev Under zero-burn CawActions semantics, total L2 CAW never inflates above
    ///      ghostDeposited, and integer-division truncation across rewardMultiplier (L402),
    ///      setCawBalance (L513), and cawBalanceOf reads (L352, <= 1 wei per active holder N)
    ///      is tightly bounded by `handler.maxRoundingDust() + activeTokens.length`.
    function invariant_l2CawConservation() public view {
        uint256 sumBalances = ledger.cawBalanceOf(handler.UNDEPOSITED_TOKEN());
        for (uint256 i = 0; i < activeTokens.length; i++) {
            sumBalances += ledger.cawBalanceOf(activeTokens[i]);
        }

        uint256 accounted = sumBalances + handler.ghostWithdrawn();
        uint256 deposited = handler.ghostDeposited();
        assertLe(accounted, deposited, "L2 CAW inflation: accounted > deposited");
        assertGe(
            accounted + handler.maxRoundingDust() + activeTokens.length,
            deposited,
            "L2 CAW conservation drift exceeded dynamic rounding bound"
        );
    }
}
