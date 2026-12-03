// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawCapOracle.sol";

contract MockCapTipTarget {
    uint192 public capRatio;
    uint192 public tipRatio;
    uint256 public setCapCalls;
    uint256 public setTipCalls;

    function capStateRatio() external view returns (uint192) {
        return capRatio;
    }

    function setCapRatio(uint192 r) external {
        capRatio = r;
        setCapCalls++;
    }

    function tipState() external view returns (uint64, uint192) {
        return (uint64(block.timestamp), tipRatio);
    }

    function setTipRatio(uint192 r) external {
        tipRatio = r;
        setTipCalls++;
    }
}

contract CapOracleZeroTwapTest is Test {
    address writer = makeAddr("l2Writer");
    uint256 constant BASE_TS = 1_700_000_000;
    uint256 constant MIN_WINDOW = 1 days;

    function setUp() public {
        vm.warp(BASE_TS);
    }

    function _oracleWithZeroTwap() internal returns (CawCapOracle oracle, MockCapTipTarget target) {
        target = new MockCapTipTarget();
        oracle = new CawCapOracle(writer, address(target));

        // Seed 2 samples >= MIN_WINDOW apart with identical cumulative (e.g. never-funded V2 pair)
        vm.prank(writer);
        oracle.recordSample(1000, uint32(BASE_TS));

        vm.warp(BASE_TS + MIN_WINDOW + 1);
        vm.prank(writer);
        oracle.recordSample(1000, uint32(BASE_TS + MIN_WINDOW + 1));
    }

    /// @notice When twapEthPerCaw() returns (0, true), pushRatioIfStale() must not revert
    ///         with Panic(0x12) and must clear any live cap/tip ratios to dormant (0).
    function test_pushRatioIfStale_handlesZeroFreshTwap_andClearsLiveRatios() public {
        (CawCapOracle oracle, MockCapTipTarget target) = _oracleWithZeroTwap();

        (uint256 twap, bool fresh) = oracle.twapEthPerCaw();
        assertEq(twap, 0);
        assertTrue(fresh);

        // Simulate previously pushed live ratios on CawActions
        target.setCapRatio(12345);
        target.setTipRatio(67890);
        uint256 capCallsBefore = target.setCapCalls();
        uint256 tipCallsBefore = target.setTipCalls();

        vm.warp(block.timestamp + 6 minutes);
        oracle.pushRatioIfStale();

        assertEq(target.capRatio(), 0, "capRatio must be cleared to dormant");
        assertEq(target.tipRatio(), 0, "tipRatio must be cleared to dormant");
        assertEq(target.setCapCalls(), capCallsBefore + 1);
        assertEq(target.setTipCalls(), tipCallsBefore + 1);
    }

    /// @notice When ratios are already 0 and twap is (0, true), pushRatioIfStale() must be a no-op
    ///         (no redundant setCapRatio(0) or setTipRatio(0) calls).
    function test_pushRatioIfStale_zeroFreshTwap_noopWhenAlreadyDormant() public {
        (CawCapOracle oracle, MockCapTipTarget target) = _oracleWithZeroTwap();

        uint256 capCallsBefore = target.setCapCalls();
        uint256 tipCallsBefore = target.setTipCalls();

        vm.warp(block.timestamp + 6 minutes);
        oracle.pushRatioIfStale();

        assertEq(target.capRatio(), 0);
        assertEq(target.tipRatio(), 0);
        assertEq(target.setCapCalls(), capCallsBefore, "must not redundantly call setCapRatio(0)");
        assertEq(target.setTipCalls(), tipCallsBefore, "must not redundantly call setTipRatio(0)");
    }

    /// @notice When a previously active oracle transitions to (0, true) on a new recordSample(),
    ///         recordSample() must clear both capRatio and tipRatio to 0 instead of panicking inside
    ///         _maybePushRatioExternal().
    function test_recordSample_clearsStaleRatios_whenTwapDropsToZero() public {
        MockCapTipTarget target = new MockCapTipTarget();
        CawCapOracle oracle = new CawCapOracle(writer, address(target));

        // 1. Seed a binding high price so both capRatio and tipRatio become non-zero.
        //    CAP_LIKE = 2e11 wei, BASELINE_LIKE = 5000 CAW -> binds when weiPerWholeCaw > 4e7 wei.
        //    Using weiPerWholeCaw = 1e9 wei -> uq = (1e9 << 112) / 1e18 -> likeCap = 200 < 5000.
        uint256 highPriceUq = (uint256(1e9) << 112) / 1e18;
        uint256 cum1 = highPriceUq * (MIN_WINDOW + 1);
        vm.prank(writer);
        oracle.recordSample(0, uint32(BASE_TS));

        vm.warp(BASE_TS + MIN_WINDOW + 1);
        vm.prank(writer);
        oracle.recordSample(cum1, uint32(BASE_TS + MIN_WINDOW + 1));

        assertGt(target.capRatio(), 0, "capRatio should be active");
        assertGt(target.tipRatio(), 0, "tipRatio should be active");

        // 2. Cumulative freezes for > TWAP_WINDOW (7 days), then 2 frozen samples arrive
        uint256 t2 = BASE_TS + MIN_WINDOW + 1 + 8 days;
        vm.warp(t2);
        vm.prank(writer);
        oracle.recordSample(cum1, uint32(t2));

        uint256 t3 = t2 + MIN_WINDOW + 1;
        vm.warp(t3);
        vm.prank(writer);
        oracle.recordSample(cum1, uint32(t3));

        // Now oldest in window is t2 (cum1), latest is t3 (cum1) -> twap == 0, fresh == true
        (uint256 twapAfter, bool freshAfter) = oracle.twapEthPerCaw();
        assertEq(twapAfter, 0);
        assertTrue(freshAfter);

        // Both capRatio and tipRatio must be cleared to 0
        assertEq(target.capRatio(), 0, "capRatio must be cleared when twap drops to 0");
        assertEq(target.tipRatio(), 0, "tipRatio must be cleared when twap drops to 0");
    }
}
