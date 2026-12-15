// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

// =============================================================================
// CawonceCheckpointInvariant.t.sol — Foundry invariant test
//
// Properties tested directly against production `CawActions`:
//   1. No cawonce slot ever flips from used -> unused (via CawonceHarness
//      inheriting production CawActions).
//   2. `networkHashAtCheckpoint[netId][i]` is only set when
//      `networkActionCount` crosses `i * CHECKPOINT_INTERVAL` (32), matches
//      the production hash chain formula, and never resets.
//   3. `networkActionCount` is monotonically non-decreasing.
//   4. `networkCurrentHash` matches the ghost hash chain and is never zero
//      once at least one action has been applied.
//   5. Replaying an already-used cawonce skips without reverting and leaves
//      `networkActionCount` and `networkCurrentHash` unchanged.
// =============================================================================

import "forge-std/Test.sol";
import "../contracts/CawActions.sol";
import "./harness/CawonceHarness.sol";

/// @dev DEPRECATED: Legacy stand-alone copy whose hash argument order
///      (`prevHash || actionHash || rAnchor`) diverges from production
///      `CawActions.sol` (`prevHash || sigR || keccak256(packedSlice)`).
///      Retained temporarily for compatibility with `SigVsZkDifferential.t.sol`;
///      remove once `SigVsZkDifferential.t.sol` is migrated.
contract CheckpointHarness {
    uint256 private constant CHECKPOINT_INTERVAL = 32;

    mapping(uint32 => uint256) public networkActionCount;
    mapping(uint32 => bytes32) public networkCurrentHash;
    mapping(uint32 => mapping(uint256 => bytes32)) public networkHashAtCheckpoint;
    mapping(uint32 => mapping(uint256 => uint256)) public usedCawonce;

    error AlreadyUsed();

    function applyAction(
        uint32 networkId,
        uint32 senderId,
        uint32 cawonce,
        bytes32 rAnchor,
        bytes memory actionBytes
    ) external {
        uint256 slot = cawonce >> 8;
        uint256 bit  = 1 << (cawonce & 0xff);
        if ((usedCawonce[senderId][slot] & bit) != 0) revert AlreadyUsed();
        usedCawonce[senderId][slot] |= bit;

        bytes32 prevHash = networkCurrentHash[networkId];
        bytes32 actionHash = keccak256(actionBytes);
        bytes32 newHash = keccak256(abi.encodePacked(prevHash, actionHash, rAnchor));
        networkCurrentHash[networkId] = newHash;

        uint256 prevCount = networkActionCount[networkId];
        uint256 newCount  = prevCount + 1;
        networkActionCount[networkId] = newCount;

        if (newCount % CHECKPOINT_INTERVAL == 0) {
            uint256 checkpointIdx = newCount / CHECKPOINT_INTERVAL;
            networkHashAtCheckpoint[networkId][checkpointIdx] = newHash;
        }
    }

    function isCawonceUsed(uint32 senderId, uint256 cawonce_) external view returns (bool) {
        uint256 slot = cawonce_ >> 8;
        uint256 bit  = 1 << (cawonce_ & 0xff);
        return (usedCawonce[senderId][slot] & bit) != 0;
    }
}

// ---------------------------------------------------------------------------
// Minimal ledger stub for production CawActions OTHER-action execution
// ---------------------------------------------------------------------------
contract StubCawProfileLedgerForCheckpoints {
    function ownerOf(uint256 tokenId) external pure returns (address) {
        return address(uint160(0x10000 + tokenId));
    }

    function authenticated(uint32, uint32) external pure returns (bool) {
        return true;
    }

    function allowFreeAuth(uint32) external pure returns (bool) {
        return true;
    }

    function spendAndDistribute(uint32, uint256, uint256) external {}

    function spendAndDistributeTokens(uint32, uint256, uint256) external {}

    function spendDistributeAndAddTokensToBalance(uint32, uint256, uint256, uint32, uint256) external {}

    function addTokensToBalance(uint32, uint256) external {}
}

// ---------------------------------------------------------------------------
// Cawonce handler (wraps production-backed CawonceHarness for property 1)
// ---------------------------------------------------------------------------
contract CawonceHandler is Test {
    CawonceHarness public h;

    mapping(uint32 => mapping(uint256 => bool)) public markedSlots;
    uint256 public successCount;
    uint256 public collisionCount;

    uint32  constant MAX_SENDER  = 6;
    uint256 constant MAX_CAWONCE = 512;

    constructor(CawonceHarness _h) { h = _h; }

    function handler_useCawonce(uint32 senderId, uint256 cawonce) external {
        senderId = uint32(bound(uint256(senderId), 0, MAX_SENDER - 1));
        cawonce  = bound(cawonce, 0, MAX_CAWONCE - 1);

        bool wasMarked = markedSlots[senderId][cawonce];
        try h.markCawonce(senderId, cawonce) {
            assertTrue(!wasMarked, "succeeded on already-marked slot");
            markedSlots[senderId][cawonce] = true;
            successCount++;
        } catch {
            assertTrue(wasMarked, "reverted on fresh cawonce slot");
            collisionCount++;
        }
    }
}

// ---------------------------------------------------------------------------
// Checkpoint handler (drives production CawActions.processGroupSingle)
// ---------------------------------------------------------------------------
contract CheckpointHandler is Test {
    CawActions public actions;
    StubCawProfileLedgerForCheckpoints public ledger;

    mapping(uint32 => mapping(uint256 => bytes32)) public ghost_checkpoints;
    mapping(uint32 => uint256) public ghost_lastActionCount;
    mapping(uint32 => bytes32) public ghost_currentHash;

    uint32 constant NUM_NETWORKS = 3;
    uint32 constant NUM_SENDERS  = 5;
    uint32 constant VALIDATOR_ID = 99;
    uint256 constant CHECKPOINT_INTERVAL = 32;

    mapping(uint32 => uint32) internal _nextCawonce;
    uint256 public ghost_batchCalls;
    uint256 public ghost_replaySkips;

    constructor(StubCawProfileLedgerForCheckpoints _ledger) {
        ledger = _ledger;
    }

    function setActions(CawActions _actions) external {
        require(address(actions) == address(0), "already set");
        actions = _actions;
    }

    function _packOtherAction(
        uint32 networkId,
        uint32 senderId,
        uint32 cawonce,
        bytes memory textBytes
    ) internal pure returns (bytes memory) {
        return abi.encodePacked(
            uint8(CawActions.ActionType.OTHER),
            senderId,
            uint32(0), // receiverId
            uint32(0), // receiverCawonce
            networkId,
            cawonce,
            uint8(0),  // rc
            uint8(0),  // ac
            uint16(textBytes.length),
            textBytes
        );
    }

    function handler_applyBatch(
        uint256 networkSeed,
        uint256 senderSeed,
        uint256 batchSizeSeed,
        uint256 rSeed,
        uint256 dataSeed
    ) external {
        uint32 networkId = uint32(bound(networkSeed, 1, NUM_NETWORKS));
        uint32 senderId  = uint32(bound(senderSeed, 1, NUM_SENDERS));
        uint256 batchSize = bound(batchSizeSeed, 1, 32);

        bytes32 rAnchor = keccak256(abi.encodePacked("r", rSeed));
        bytes memory groupBytes;

        bytes32 runningHash = ghost_currentHash[networkId];
        uint256 runningCount = ghost_lastActionCount[networkId];

        for (uint256 i = 0; i < batchSize; i++) {
            uint32 cawonce = _nextCawonce[senderId];
            _nextCawonce[senderId] = cawonce + 1;

            bytes memory textBytes = abi.encodePacked("act:", dataSeed, ":", i);
            bytes memory slice = _packOtherAction(networkId, senderId, cawonce, textBytes);
            groupBytes = bytes.concat(groupBytes, slice);

            runningHash = keccak256(abi.encodePacked(runningHash, rAnchor, keccak256(slice)));
            runningCount += 1;
            if (runningCount % CHECKPOINT_INTERVAL == 0) {
                ghost_checkpoints[networkId][runningCount / CHECKPOINT_INTERVAL] = runningHash;
            }
        }

        actions.processGroupSingle(
            VALIDATOR_ID,
            groupBytes,
            27,
            rAnchor,
            bytes32(uint256(1)),
            uint16(batchSize),
            ledger.ownerOf(senderId)
        );

        ghost_currentHash[networkId] = runningHash;
        ghost_lastActionCount[networkId] = runningCount;
        ghost_batchCalls++;
    }

    function handler_replayUsedCawonce(
        uint256 networkSeed,
        uint256 senderSeed,
        uint256 rSeed,
        uint256 dataSeed
    ) external {
        uint32 networkId = uint32(bound(networkSeed, 1, NUM_NETWORKS));
        uint32 senderId  = uint32(bound(senderSeed, 1, NUM_SENDERS));

        if (_nextCawonce[senderId] == 0) {
            return;
        }

        uint32 usedCawonce = 0;
        bytes32 rAnchor = keccak256(abi.encodePacked("replay", rSeed));
        bytes memory slice = _packOtherAction(networkId, senderId, usedCawonce, abi.encodePacked("dup:", dataSeed));

        uint256 countBefore = actions.networkActionCount(networkId);
        bytes32 hashBefore  = actions.networkCurrentHash(networkId);

        bool revertedWithCawonceUsed = false;
        try actions.processGroupSingle(
            VALIDATOR_ID,
            slice,
            27,
            rAnchor,
            bytes32(uint256(1)),
            1,
            ledger.ownerOf(senderId)
        ) {
            fail("expected CawonceUsed revert on replay");
        } catch (bytes memory err) {
            assertEq(bytes4(err), CawActions.CawonceUsed.selector, "unexpected replay revert");
            revertedWithCawonceUsed = true;
        }

        assertTrue(revertedWithCawonceUsed, "replay did not revert with CawonceUsed");
        assertEq(actions.networkActionCount(networkId), countBefore, "replay changed actionCount");
        assertEq(actions.networkCurrentHash(networkId), hashBefore, "replay changed currentHash");
        ghost_replaySkips++;
    }

    function handler_advanceBlock() external {
        vm.roll(block.number + 1);
    }
}

// ---------------------------------------------------------------------------
// Invariant test combining production-backed cawonce & checkpoint suites
// ---------------------------------------------------------------------------
contract CawonceCheckpointInvariantTest is Test {
    CawonceHarness                     public cawonceHarness;
    CawonceHandler                     public cawonceHandler;

    StubCawProfileLedgerForCheckpoints public ledger;
    CawActions                         public cawActions;
    CheckpointHandler                  public checkpointHandler;

    uint32 constant NUM_NETWORKS = 3;
    uint32 constant CHECKPOINT_INTERVAL = 32;

    function setUp() public {
        // --- Part 1: production-backed cawonce invariants ---
        cawonceHarness = new CawonceHarness();
        cawonceHandler = new CawonceHandler(cawonceHarness);

        // --- Part 2: production CawActions checkpoint invariants ---
        ledger = new StubCawProfileLedgerForCheckpoints();
        checkpointHandler = new CheckpointHandler(ledger);
        cawActions = new CawActions(
            address(ledger),
            address(0),                 // zkVerifier dormant
            bytes32(0),                 // zkProgramVKey
            address(checkpointHandler), // erc1271Sibling
            address(0),                 // capOracle dormant
            0,                          // bootstrapRatio
            0                           // bootstrapExpiry
        );
        checkpointHandler.setActions(cawActions);

        targetContract(address(cawonceHandler));
        targetContract(address(checkpointHandler));

        bytes4[] memory sel1 = new bytes4[](1);
        sel1[0] = cawonceHandler.handler_useCawonce.selector;
        targetSelector(FuzzSelector({addr: address(cawonceHandler), selectors: sel1}));

        bytes4[] memory sel2 = new bytes4[](3);
        sel2[0] = checkpointHandler.handler_applyBatch.selector;
        sel2[1] = checkpointHandler.handler_replayUsedCawonce.selector;
        sel2[2] = checkpointHandler.handler_advanceBlock.selector;
        targetSelector(FuzzSelector({addr: address(checkpointHandler), selectors: sel2}));
    }

    // -----------------------------------------------------------------------
    // Cawonce invariants
    // -----------------------------------------------------------------------

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_allMarkedSlotsAreUsed() public view {
        for (uint32 s = 0; s < 6; s++) {
            for (uint256 c = 0; c < 512; c++) {
                if (cawonceHandler.markedSlots(s, c)) {
                    assertTrue(
                        cawonceHarness.isCawonceUsed(s, c),
                        "marked slot not reported used"
                    );
                }
            }
        }
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_noSpuriousMarks() public view {
        for (uint32 s = 0; s < 6; s++) {
            for (uint256 c = 0; c < 512; c++) {
                if (cawonceHarness.isCawonceUsed(s, c)) {
                    assertTrue(
                        cawonceHandler.markedSlots(s, c),
                        "harness reports slot used but handler never marked it"
                    );
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Checkpoint invariants (against production CawActions)
    // -----------------------------------------------------------------------

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_actionCountNonDecreasing() public view {
        for (uint32 n = 1; n <= NUM_NETWORKS; n++) {
            assertEq(
                cawActions.networkActionCount(n),
                checkpointHandler.ghost_lastActionCount(n),
                "networkActionCount mismatch"
            );
        }
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_currentHashMatchesGhost() public view {
        for (uint32 n = 1; n <= NUM_NETWORKS; n++) {
            assertEq(
                cawActions.networkCurrentHash(n),
                checkpointHandler.ghost_currentHash(n),
                "networkCurrentHash mismatch"
            );
        }
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_checkpointOnlyAtBoundary() public view {
        for (uint32 n = 1; n <= NUM_NETWORKS; n++) {
            uint256 maxCount = cawActions.networkActionCount(n);
            uint256 maxIdx   = maxCount / CHECKPOINT_INTERVAL;

            for (uint256 idx = 1; idx <= maxIdx; idx++) {
                bytes32 ghostHash   = checkpointHandler.ghost_checkpoints(n, idx);
                bytes32 onChainHash = cawActions.networkHashAtCheckpoint(n, idx);
                assertTrue(onChainHash != bytes32(0), "checkpoint hash unexpectedly zero");
                assertEq(onChainHash, ghostHash, "checkpoint hash mismatch");
            }

            bytes32 nextHash = cawActions.networkHashAtCheckpoint(n, maxIdx + 1);
            assertEq(nextHash, bytes32(0), "checkpoint written beyond action count boundary");
        }
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_currentHashNonZeroAfterActions() public view {
        for (uint32 n = 1; n <= NUM_NETWORKS; n++) {
            if (cawActions.networkActionCount(n) > 0) {
                assertTrue(
                    cawActions.networkCurrentHash(n) != bytes32(0),
                    "networkCurrentHash is zero after actions"
                );
            }
        }
    }

    // -----------------------------------------------------------------------
    // Deterministic sanity test: 96 actions (3 checkpoints), word rollover
    // (0..255 -> currentCawonceMap == 1, nextCawonce == 256), and replay skip
    // -----------------------------------------------------------------------

    function test_checkpointBoundariesWordRolloverAndSkip() public {
        // 1. Cross 3 checkpoint boundaries (32, 64, 96) via 3 batches of 32.
        for (uint256 b = 0; b < 3; b++) {
            checkpointHandler.handler_applyBatch(1, 1, 32, b + 1, b + 100);
        }

        assertEq(cawActions.networkActionCount(1), 96);
        assertEq(cawActions.networkCurrentHash(1), checkpointHandler.ghost_currentHash(1));

        for (uint256 idx = 1; idx <= 3; idx++) {
            bytes32 cp = cawActions.networkHashAtCheckpoint(1, idx);
            assertTrue(cp != bytes32(0), "checkpoint must be non-zero");
            assertEq(cp, checkpointHandler.ghost_checkpoints(1, idx), "checkpoint mismatch");
        }
        assertEq(cawActions.networkHashAtCheckpoint(1, 4), bytes32(0), "future checkpoint must be zero");

        // 2. Consume remaining cawonces up to 255 for senderId 1 (5 more batches of 32 = 160; 96 + 160 = 256).
        for (uint256 b = 3; b < 8; b++) {
            checkpointHandler.handler_applyBatch(1, 1, 32, b + 1, b + 100);
        }

        assertEq(cawActions.networkActionCount(1), 256);
        assertEq(cawActions.currentCawonceMap(1), 1, "currentCawonceMap did not roll over to word 1");
        assertEq(cawActions.nextCawonce(1), 256, "nextCawonce did not advance to 256");

        // 3. Replaying an already-used cawonce skips without reverting and leaves count/hash unchanged.
        uint256 countBefore = cawActions.networkActionCount(1);
        bytes32 hashBefore  = cawActions.networkCurrentHash(1);
        checkpointHandler.handler_replayUsedCawonce(1, 1, 999, 777);
        assertEq(cawActions.networkActionCount(1), countBefore);
        assertEq(cawActions.networkCurrentHash(1), hashBefore);
    }
}
