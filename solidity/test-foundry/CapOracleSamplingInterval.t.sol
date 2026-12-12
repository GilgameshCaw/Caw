// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawCapOracle.sol";
import "../contracts/test-helpers/MockCawActionsCapTarget.sol";

contract CapOracleSamplingIntervalTest is Test {
    uint256 constant PRICE_BINDING_WEI_PER_CAW = 1e9;
    uint256 constant MIN_INTERVAL = 15 minutes;

    MockCawActionsCapTarget mockTarget;
    CawCapOracle oracle;
    address writer;

    function setUp() public {
        writer = makeAddr("writer");
        mockTarget = new MockCawActionsCapTarget();
        oracle = new CawCapOracle(writer, address(mockTarget));
        vm.warp(1_750_000_000);
    }

    function _uq(uint256 weiPerCaw) internal pure returns (uint256) {
        return (weiPerCaw * (2**112)) / 1e18;
    }

    // 1. Interval <= MIN_SAMPLE_INTERVAL - 1 (14m59s) is silently skipped:
    //    no samplesWritten bump, no SampleRecorded event, no lastPushAttemptAt / cap / tip update.
    function test_belowMinInterval_silentlySkipped_noStateOrPushChange() public {
        uint256 uq = _uq(PRICE_BINDING_WEI_PER_CAW);
        uint32 t0 = uint32(block.timestamp);

        vm.prank(writer);
        oracle.recordSample(0, t0);
        assertEq(oracle.samplesWritten(), 1);

        uint64 pushAtBefore = oracle.lastPushAttemptAt();
        uint192 capBefore = mockTarget.capStateRatio();
        (, uint192 tipBefore) = mockTarget.tipState();

        // Advance 14m59s (< 15 minutes)
        uint32 t1 = t0 + uint32(MIN_INTERVAL - 1);
        vm.warp(t1);

        vm.recordLogs();
        vm.prank(writer);
        oracle.recordSample(uq * (t1 - t0), t1);

        assertEq(oracle.samplesWritten(), 1);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(oracle.lastPushAttemptAt(), pushAtBefore);
        assertEq(mockTarget.capStateRatio(), capBefore);
        (, uint192 tipAfter) = mockTarget.tipState();
        assertEq(tipAfter, tipBefore);
    }

    // 2. Interval == MIN_SAMPLE_INTERVAL (15 minutes) is recorded and increments samplesWritten.
    function test_exactMinInterval_recorded() public {
        uint256 uq = _uq(PRICE_BINDING_WEI_PER_CAW);
        uint32 t0 = uint32(block.timestamp);

        vm.prank(writer);
        oracle.recordSample(0, t0);
        assertEq(oracle.samplesWritten(), 1);

        uint32 t1 = t0 + uint32(MIN_INTERVAL);
        vm.warp(t1);

        vm.prank(writer);
        oracle.recordSample(uq * (t1 - t0), t1);
        assertEq(oracle.samplesWritten(), 2);
    }

    // 3. Burst resistance: >1,100 monotonic samples over 12 hours (30s apart)
    //    only record ~48 samples, preserving the 7-day anchor, fresh == true,
    //    and non-dormant cap/tip ratios.
    function test_burstTraffic_doesNotEvictSevenDayAnchorOrForceDormant() public {
        uint256 uq = _uq(PRICE_BINDING_WEI_PER_CAW);
        uint32 tAnchor = uint32(block.timestamp - 7 days);
        uint32 tStart = uint32(block.timestamp);

        // Seed 7-day anchor and current sample so oracle is fresh and binding
        vm.prank(writer);
        oracle.recordSample(0, tAnchor);
        vm.prank(writer);
        oracle.recordSample(uq * (tStart - tAnchor), tStart);

        (uint256 twap0, bool fresh0) = oracle.twapEthPerCaw();
        assertTrue(fresh0);
        assertApproxEqRel(twap0, uq, 1e14);
        assertGt(mockTarget.capStateRatio(), 0);
        (, uint192 tip0) = mockTarget.tipState();
        assertGt(tip0, 0);

        // Send 1,440 samples over 12 hours at 30-second intervals (> BUFFER_SIZE = 1024)
        uint256 burstCount = 1440;
        for (uint256 i = 1; i <= burstCount; i++) {
            uint32 ti = tStart + uint32(i * 30);
            vm.warp(ti);
            vm.prank(writer);
            oracle.recordSample(uq * (ti - tAnchor), ti);
        }

        // Only 1 sample per 15 minutes recorded: 2 initial + 48 burst = 50 (<< 1024)
        assertEq(oracle.samplesWritten(), 2 + 48);

        (uint256 twapAfter, bool freshAfter) = oracle.twapEthPerCaw();
        assertTrue(freshAfter);
        assertApproxEqRel(twapAfter, uq, 1e14);
        assertGt(mockTarget.capStateRatio(), 0);
        (, uint192 tipAfter) = mockTarget.tipState();
        assertGt(tipAfter, 0);
    }

    // 4. Long-term max-rate sustainability: >1,024 samples at exact 15-minute
    //    intervals (11 days) keep full 7-day TWAP_WINDOW fresh and accurate.
    function test_longTermMaxRate_over1024Samples_preservesSevenDayTwap() public {
        uint256 uq = _uq(PRICE_BINDING_WEI_PER_CAW);
        uint32 t0 = uint32(block.timestamp);

        // 11 days at 15-minute intervals = 11 * 96 = 1,056 samples (> 1,024)
        uint256 totalSamples = 11 * 96;
        for (uint256 i = 0; i <= totalSamples; i++) {
            uint32 ti = t0 + uint32(i * MIN_INTERVAL);
            vm.warp(ti);
            vm.prank(writer);
            oracle.recordSample(uq * (ti - t0), ti);
        }

        assertEq(oracle.samplesWritten(), totalSamples + 1);
        (uint256 twap, bool fresh) = oracle.twapEthPerCaw();
        assertTrue(fresh);
        assertApproxEqRel(twap, uq, 1e14);
    }

    // 5. Existing guards preserved: non-monotonic timestamps silently skipped,
    //    unauthorized callers revert UnauthorizedWriter.
    function test_existingGuards_nonMonotonicAndUnauthorized() public {
        uint32 t0 = uint32(block.timestamp);

        vm.prank(writer);
        oracle.recordSample(100, t0);
        assertEq(oracle.samplesWritten(), 1);

        // Equal timestamp -> silent skip
        vm.prank(writer);
        oracle.recordSample(200, t0);
        assertEq(oracle.samplesWritten(), 1);

        // Older timestamp -> silent skip
        vm.prank(writer);
        oracle.recordSample(50, t0 - 100);
        assertEq(oracle.samplesWritten(), 1);

        // Unauthorized writer -> revert UnauthorizedWriter
        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        vm.expectRevert(CawCapOracle.UnauthorizedWriter.selector);
        oracle.recordSample(300, t0 + uint32(MIN_INTERVAL));
    }
}
