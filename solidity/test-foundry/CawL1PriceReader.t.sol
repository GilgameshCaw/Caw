// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawL1PriceReader.sol";
import "../contracts/CawCapOracle.sol";
import "../contracts/interfaces/IUniswapV2Pair.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/MintableCaw.sol";
import { MessagingParams, MessagingReceipt, MessagingFee } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";

// ---------------------------------------------------------------------------
// Minimal mocks for CawL1PriceReader, CawCapOracle, and CawProfile.lzSend()
// ---------------------------------------------------------------------------

contract MockUniswapV2Pair {
    address public token0;
    address public token1;
    uint112 private _reserve0;
    uint112 private _reserve1;
    uint32 private _blockTimestampLast;
    uint256 public price0CumulativeLast;
    uint256 public price1CumulativeLast;

    constructor(address _t0, address _t1) {
        token0 = _t0;
        token1 = _t1;
    }

    function setReserves(uint112 r0, uint112 r1, uint32 ts) external {
        _reserve0 = r0;
        _reserve1 = r1;
        _blockTimestampLast = ts;
    }

    function setCumulatives(uint256 p0, uint256 p1) external {
        price0CumulativeLast = p0;
        price1CumulativeLast = p1;
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (_reserve0, _reserve1, _blockTimestampLast);
    }
}

/// @dev Incomplete pair missing getReserves / price*CumulativeLast to test constructor probing.
contract IncompletePair {
    address public token0;
    address public token1;

    constructor(address _t0, address _t1) {
        token0 = _t0;
        token1 = _t1;
    }
}

contract StubCawActions {
    uint256 public lastRatio;
    function setCapRatio(uint256 ratio) external {
        lastRatio = ratio;
    }
}

contract StubBuyAndBurn {
    receive() external payable {}
    function swapAndSplit(uint256, address) external payable returns (uint256) {
        return 0;
    }
}

contract StubURI {
    function generate(string memory) external pure returns (string memory) {
        return "";
    }
}

/// @dev Minimal LayerZero endpoint mock that records the last sent payload.
contract RecordingLzEndpoint {
    uint32 public lastDstEid;
    bytes public lastMessage;
    uint256 public sendCount;

    function setDelegate(address) external {}

    function send(
        MessagingParams calldata _params,
        address
    ) external payable returns (MessagingReceipt memory receipt) {
        lastDstEid = _params.dstEid;
        lastMessage = _params.message;
        sendCount++;
        receipt.guid = keccak256(abi.encodePacked(sendCount, _params.dstEid, _params.message));
        receipt.nonce = uint64(sendCount);
        receipt.fee = MessagingFee(msg.value, 0);
    }
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

contract CawL1PriceReaderTest is Test {
    address internal constant CAW = address(0xCA01);
    address internal constant WETH = address(0xE701);
    address internal constant OTHER = address(0x0701);

    uint32 internal constant MAINNET_LZ_ID = 30101;
    uint32 internal constant REMOTE_LZ_ID = 30110;
    uint32 internal constant NETWORK_ID = 1;

    // -----------------------------------------------------------------------
    // 1. Constructor tests
    // -----------------------------------------------------------------------

    function test_constructor_cawIsToken0True() public {
        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);

        assertTrue(reader.cawIsToken0());
        assertEq(address(reader.pair()), address(pair));
    }

    function test_constructor_cawIsToken0False() public {
        MockUniswapV2Pair pair = new MockUniswapV2Pair(WETH, CAW);
        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);

        assertFalse(reader.cawIsToken0());
        assertEq(address(reader.pair()), address(pair));
    }

    function test_constructor_revertsWhenCawNotInPair() public {
        MockUniswapV2Pair pair = new MockUniswapV2Pair(WETH, OTHER);
        vm.expectRevert(bytes("CAW not in pair"));
        new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
    }

    function test_constructor_revertsWhenPairMissingInterface() public {
        IncompletePair incomplete = new IncompletePair(CAW, WETH);
        vm.expectRevert();
        new CawL1PriceReader(IUniswapV2Pair(address(incomplete)), CAW);

        // Also reverts for an EOA / non-contract address.
        vm.expectRevert();
        new CawL1PriceReader(IUniswapV2Pair(address(0xDEAD)), CAW);
    }

    // -----------------------------------------------------------------------
    // 2. Pair already updated in the current block (blockTimestampLast == uint32(block.timestamp))
    // -----------------------------------------------------------------------

    function test_readSample_sameBlockAsLastPairUpdateReturnsRawCumulative() public {
        vm.warp(1_700_000_000);
        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(1_000e18, 5e18, uint32(block.timestamp));
        pair.setCumulatives(123456789, 987654321);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        assertEq(cum, 123456789);
        assertEq(ts, uint32(block.timestamp));
    }

    // -----------------------------------------------------------------------
    // 3. Normal virtual accumulation (both token orderings)
    // -----------------------------------------------------------------------

    function test_readSample_virtualAccumulation_cawIsToken0() public {
        uint32 t0 = 1_700_000_000;
        uint32 elapsed = 3600;
        vm.warp(uint256(t0) + elapsed);

        uint112 cawReserve = 1_000_000e18;
        uint112 wethReserve = 25e18;
        uint256 baseCum = 42_000;

        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(cawReserve, wethReserve, t0);
        pair.setCumulatives(baseCum, 999_999);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        uint256 expectedPrice = (uint256(wethReserve) << 112) / uint256(cawReserve);
        uint256 expectedCum = baseCum + expectedPrice * elapsed;

        assertEq(cum, expectedCum);
        assertEq(ts, uint32(block.timestamp));
    }

    function test_readSample_virtualAccumulation_cawIsToken1() public {
        uint32 t0 = 1_700_000_000;
        uint32 elapsed = 7200;
        vm.warp(uint256(t0) + elapsed);

        uint112 wethReserve = 25e18;
        uint112 cawReserve = 1_000_000e18;
        uint256 baseCum = 88_000;

        MockUniswapV2Pair pair = new MockUniswapV2Pair(WETH, CAW);
        pair.setReserves(wethReserve, cawReserve, t0);
        pair.setCumulatives(999_999, baseCum);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        uint256 expectedPrice = (uint256(wethReserve) << 112) / uint256(cawReserve);
        uint256 expectedCum = baseCum + expectedPrice * elapsed;

        assertEq(cum, expectedCum);
        assertEq(ts, uint32(block.timestamp));
    }

    // -----------------------------------------------------------------------
    // 4. Zero reserves do not divide by zero
    // -----------------------------------------------------------------------

    function test_readSample_zeroReserve0ReturnsBaseCumulative() public {
        vm.warp(1_700_000_100);
        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(0, 10e18, 1_700_000_000);
        pair.setCumulatives(555, 777);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        assertEq(cum, 555);
        assertEq(ts, uint32(block.timestamp));
    }

    function test_readSample_zeroReserve1ReturnsBaseCumulative() public {
        vm.warp(1_700_000_100);
        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(10e18, 0, 1_700_000_000);
        pair.setCumulatives(555, 777);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        assertEq(cum, 555);
        assertEq(ts, uint32(block.timestamp));
    }

    // -----------------------------------------------------------------------
    // 5. uint256 cumulative wraparound (unchecked +=)
    // -----------------------------------------------------------------------

    function test_readSample_cumulativeOverflowWrapsUnchecked() public {
        uint32 t0 = 1_700_000_000;
        uint32 elapsed = 100;
        vm.warp(uint256(t0) + elapsed);

        uint112 cawReserve = 1000;
        uint112 wethReserve = 500;
        uint256 baseCum = type(uint256).max - 10;

        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(cawReserve, wethReserve, t0);
        pair.setCumulatives(baseCum, 0);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        uint256 expectedIncrement = ((uint256(wethReserve) << 112) / uint256(cawReserve)) * elapsed;
        uint256 recoveredDelta;
        unchecked {
            recoveredDelta = cum - baseCum;
        }
        assertEq(recoveredDelta, expectedIncrement);
        assertEq(ts, uint32(block.timestamp));
    }

    // -----------------------------------------------------------------------
    // 6. Year-2106 uint32 timestamp wraparound
    // -----------------------------------------------------------------------

    function test_readSample_uint32TimestampWraparound() public {
        uint32 lastTs = type(uint32).max - 5; // 2^32 - 6
        // Warp past 2^32 - 1 so uint32(block.timestamp) wraps to 4:
        // unchecked { uint32(4) - (2^32 - 6) } == 10.
        vm.warp(uint256(type(uint32).max) + 5);

        uint112 cawReserve = 2_000;
        uint112 wethReserve = 1_000;
        uint256 baseCum = 777;

        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(cawReserve, wethReserve, lastTs);
        pair.setCumulatives(baseCum, 0);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        uint32 expectedElapsed;
        unchecked {
            expectedElapsed = uint32(block.timestamp) - lastTs;
        }
        assertEq(expectedElapsed, 10);
        assertEq(ts, uint32(block.timestamp));

        uint256 expectedPrice = (uint256(wethReserve) << 112) / uint256(cawReserve);
        assertEq(cum, baseCum + expectedPrice * expectedElapsed);
    }

    // -----------------------------------------------------------------------
    // 7. Maximum uint112/uint32 domain boundary never overflows price * elapsed
    // -----------------------------------------------------------------------

    function test_readSample_maxDomainBoundaryDoesNotOverflow_cawIsToken0() public {
        // Max UQ112.112 price: (2^112 - 1) << 112 = 2^224 - 2^112
        // Max elapsed: 2^32 - 1
        // Max product: (2^224 - 2^112) * (2^32 - 1) < 2^256 - 1
        uint32 lastTs = 1;
        vm.warp(uint256(lastTs) + uint256(type(uint32).max));

        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(1, type(uint112).max, lastTs);
        pair.setCumulatives(0, 0);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        uint256 expected = (uint256(type(uint112).max) << 112) * uint256(type(uint32).max);
        assertEq(cum, expected);
        assertEq(ts, uint32(block.timestamp));
    }

    function test_readSample_maxDomainBoundaryDoesNotOverflow_cawIsToken1() public {
        uint32 lastTs = 1;
        vm.warp(uint256(lastTs) + uint256(type(uint32).max));

        MockUniswapV2Pair pair = new MockUniswapV2Pair(WETH, CAW);
        pair.setReserves(type(uint112).max, 1, lastTs);
        pair.setCumulatives(0, 0);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        uint256 expected = (uint256(type(uint112).max) << 112) * uint256(type(uint32).max);
        assertEq(cum, expected);
        assertEq(ts, uint32(block.timestamp));
    }

    // -----------------------------------------------------------------------
    // 8. Fuzz test across the entire valid reserve/timestamp domain
    // -----------------------------------------------------------------------

    function testFuzz_readSample_validRangeMatchesSpec(
        bool cawFirst,
        uint112 r0,
        uint112 r1,
        uint32 lastTs,
        uint32 elapsed,
        uint256 baseCum
    ) public {
        vm.assume(r0 > 0 && r1 > 0);
        uint256 price = cawFirst
            ? (uint256(r1) << 112) / uint256(r0)
            : (uint256(r0) << 112) / uint256(r1);

        uint256 currentTs = uint256(lastTs) + uint256(elapsed);
        vm.warp(currentTs);

        MockUniswapV2Pair pair = cawFirst
            ? new MockUniswapV2Pair(CAW, WETH)
            : new MockUniswapV2Pair(WETH, CAW);
        pair.setReserves(r0, r1, lastTs);
        pair.setCumulatives(cawFirst ? baseCum : 0, cawFirst ? 0 : baseCum);

        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);
        (uint256 cum, uint32 ts) = reader.readSample();

        assertEq(ts, uint32(currentTs));
        uint256 expectedDelta = price * uint256(elapsed);
        uint256 actualDelta;
        unchecked {
            actualDelta = cum - baseCum;
        }
        assertEq(actualDelta, expectedDelta);
    }

    // -----------------------------------------------------------------------
    // 9. CawProfile.lzSend() live prefix & L2 CawCapOracle (0, 0) safety tests
    // -----------------------------------------------------------------------

    function _deployProfileWithPriceReader(
        address priceReaderAddr
    ) internal returns (CawProfile profile, RecordingLzEndpoint lzEndpoint) {
        MintableCaw cawToken = new MintableCaw();
        StubBuyAndBurn buyAndBurn = new StubBuyAndBurn();
        StubURI uriGen = new StubURI();
        lzEndpoint = new RecordingLzEndpoint();
        CawNetworkManager networkManager = new CawNetworkManager(address(buyAndBurn));
        networkManager.createNetwork("TestNet", address(this), REMOTE_LZ_ID, 0, 0, 0, 0, 5e11);

        profile = new CawProfile(
            address(cawToken),
            address(uriGen),
            address(buyAndBurn),
            address(networkManager),
            address(lzEndpoint),
            MAINNET_LZ_ID,
            priceReaderAddr,
            address(0),     // cawProfileLedger unused on cross-chain lzSend
            address(this),  // pathwayExpander
            address(this)   // minter
        );
        profile.setPeer(REMOTE_LZ_ID, bytes32(uint256(uint160(address(0xBEEF)))));
    }

    function _decodePrefix(bytes memory message) internal pure returns (uint256 cum, uint32 ts) {
        require(message.length >= 36, "message shorter than 36-byte prefix");
        assembly {
            cum := mload(add(message, 32))
            ts := shr(224, mload(add(message, 64)))
        }
    }

    function test_lzSend_attachesLiveSamplePrefixWhenReaderSucceeds() public {
        uint32 t0 = 1_700_000_000;
        uint32 elapsed = 600;
        vm.warp(uint256(t0) + elapsed);

        MockUniswapV2Pair pair = new MockUniswapV2Pair(CAW, WETH);
        pair.setReserves(1_000_000e18, 25e18, t0);
        pair.setCumulatives(123_456, 0);
        CawL1PriceReader reader = new CawL1PriceReader(IUniswapV2Pair(address(pair)), CAW);

        uint256 gasBefore = gasleft();
        (uint256 expectedCum, uint32 expectedTs) = reader.readSample();
        uint256 readGasUsed = gasBefore - gasleft();
        emit log_named_uint("readSample gas", readGasUsed);
        assertLt(readGasUsed * 3, 50_000);

        assertGt(expectedCum, 0);
        assertEq(expectedTs, uint32(block.timestamp));

        (CawProfile profile, RecordingLzEndpoint lzEndpoint) = _deployProfileWithPriceReader(address(reader));

        profile.mintAndAuth(NETWORK_ID, address(0xA11CE), "alice", 1, REMOTE_LZ_ID, 0, "");

        assertEq(lzEndpoint.sendCount(), 1);
        assertEq(lzEndpoint.lastDstEid(), REMOTE_LZ_ID);

        (uint256 cum, uint32 ts) = _decodePrefix(lzEndpoint.lastMessage());
        assertEq(cum, expectedCum);
        assertEq(ts, expectedTs);
    }

    function test_capOracle_silentlySkipsZeroPrefixSampleWithoutCorruptingTwap() public {
        StubCawActions stubActions = new StubCawActions();
        CawCapOracle oracle = new CawCapOracle(address(this), address(stubActions));

        uint32 t1 = 1_700_000_000;
        uint32 t2 = t1 + uint32(2 days);
        uint256 priceUQ112 = uint256(1e12) << 112;
        uint256 cum1 = 1_000;
        uint256 cum2 = cum1 + priceUQ112 * uint256(2 days);

        vm.warp(t1);
        oracle.recordSample(cum1, t1);
        vm.warp(t2);
        oracle.recordSample(cum2, t2);

        uint64 writtenBefore = oracle.samplesWritten();
        (uint256 twapBefore, bool validBefore) = oracle.twapEthPerCaw();
        assertEq(writtenBefore, 2);
        assertTrue(validBefore);
        assertGt(twapBefore, 0);

        // Simulate a fail-open (0, 0) prefix arriving from L1.
        oracle.recordSample(0, 0);

        assertEq(oracle.samplesWritten(), writtenBefore);
        (uint256 twapAfter, bool validAfter) = oracle.twapEthPerCaw();
        assertEq(validAfter, validBefore);
        assertEq(twapAfter, twapBefore);
    }

    /// @dev Documents current behavior when the ring buffer is empty (samplesWritten == 0):
    ///      CawCapOracle.recordSample (CawCapOracle.sol:164-168) only applies the
    ///      `timestamp <= prev.timestamp` monotonic guard when `nextIdx > 0`.
    ///      Consequently, an initial `(0, 0)` sample is written into slot 0 rather than
    ///      silently skipped (contrasting with the comment in CawProfile.sol:1022-1023).
    function test_capOracle_emptyBufferRecordsZeroSample() public {
        StubCawActions stubActions = new StubCawActions();
        CawCapOracle oracle = new CawCapOracle(address(this), address(stubActions));

        assertEq(oracle.samplesWritten(), 0);
        oracle.recordSample(0, 0);
        assertEq(oracle.samplesWritten(), 1);
    }
}
