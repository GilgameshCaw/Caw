// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "./ISwapRouter.sol";

interface IUniswapV2FactoryMinimal {
  function getPair(address tokenA, address tokenB) external view returns (address pair);
}

interface IUniswapV2PairMinimal {
  function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
  function price0CumulativeLast() external view returns (uint256);
  function price1CumulativeLast() external view returns (uint256);
}

/// @title CawBuyAndBurn
/// @notice Swaps ETH for CAW, sends half to the network and burns the other half.
///         Called atomically by CawProfile.withdrawFees().
/// @dev Multi-layer self-sandwich mitigation isolated to CawBuyAndBurn (CawProfile unchanged):
///      1) Dynamic chunk cap: each swap is capped at MAX_CHUNK_BPS (5%) of the target pair's
///         ETH reserve so large accrued balances never become permanently unwithdrawable.
///      2) Pending balance accounting: any ETH above the chunk cap stays in pendingEth[network]
///         and is processed in subsequent blocks via processPending() by that network's feeAddress.
///      3) One chunk per block per network (lastSwapBlock[network] < block.number).
///      4) Self-contained L1 Uniswap V2 cumulative-price TWAP floor (no L2 oracle or admin).
contract CawBuyAndBurn {

  struct Observation {
    uint256 cumulative;
    uint32 timestamp;
  }

  IERC20 public immutable CAW;
  ISwapRouter public immutable router;
  address public immutable WETH;
  address public immutable pair;
  bool public immutable cawIsToken0;

  address public cawProfile;
  address private immutable deployer;

  /// @notice Minimum TWAP window (prevents single-block / flash-loan manipulation).
  uint32 public constant MIN_TWAP_WINDOW = 30 minutes;
  /// @notice Maximum age of the latest observation before failing closed.
  uint32 public constant MAX_TWAP_AGE = 24 hours;
  /// @notice Maximum single-swap size as a fraction of the pair's ETH reserve (500 bps = 5%).
  uint16 public constant MAX_CHUNK_BPS = 500;
  /// @notice Maximum allowed deviation below TWAP reference output (1500 bps = 15%).
  uint16 public constant MAX_SLIPPAGE_BPS = 1_500;
  uint256 private constant BPS_DENOMINATOR = 10_000;

  Observation public obsPrev;
  Observation public obsLast;

  /// @notice Unprocessed 50/50 ETH balance (half network, half protocol burn) per feeAddress.
  mapping(address => uint256) public pendingEth;
  /// @notice Last block in which a chunk swap executed for a given feeAddress.
  mapping(address => uint256) public lastSwapBlock;

  address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

  event BuyAndBurn(uint256 ethIn, uint256 cawBurned, uint256 cawToNetwork, address indexed network);
  event PendingEthUpdated(address indexed network, uint256 pendingRemaining);
  event PriceObserved(uint256 cumulative, uint32 timestamp);

  constructor(address _caw, address _router) {
    CAW = IERC20(_caw);
    router = ISwapRouter(_router);
    WETH = router.WETH();
    address _pair = IUniswapV2FactoryMinimal(router.factory()).getPair(WETH, _caw);
    require(_pair != address(0), "Pair not found");
    pair = _pair;
    cawIsToken0 = _caw < WETH;
    deployer = msg.sender;
  }

  /// @notice Set the CawProfile address. Can only be called once, by the deployer.
  function setCawProfile(address _cawProfile) external {
    require(msg.sender == deployer, "Only deployer");
    require(cawProfile == address(0), "Already set");
    cawProfile = _cawProfile;
  }

  /// @notice Permissionlessly record a Uniswap V2 cumulative price observation.
  ///         Advances the 2-slot ring buffer once MIN_TWAP_WINDOW has elapsed since obsLast.
  function observe() public {
    (uint256 cumNow, uint32 tsNow) = _currentCumulativeEthPerCaw();
    _recordObservation(cumNow, tsNow);
  }

  /// @notice Compute the current UQ112.112 WETH-per-CAW TWAP from the target Uniswap V2 pair.
  ///         Returns (0, false) if uninitialized, window < MIN_TWAP_WINDOW, or stale (> MAX_TWAP_AGE).
  function twapEthPerCaw() public view returns (uint256 twap, bool fresh) {
    if (obsLast.timestamp == 0) return (0, false);

    (uint256 cumNow, uint32 tsNow) = _currentCumulativeEthPerCaw();
    uint32 ageLast;
    unchecked {
      ageLast = tsNow - obsLast.timestamp;
    }
    if (ageLast > MAX_TWAP_AGE) return (0, false);

    // Choose the most recent anchor that is at least MIN_TWAP_WINDOW old.
    Observation memory anchor;
    uint32 elapsed;
    if (ageLast >= MIN_TWAP_WINDOW) {
      anchor = obsLast;
      elapsed = ageLast;
    } else {
      if (obsPrev.timestamp == 0) return (0, false);
      unchecked {
        elapsed = tsNow - obsPrev.timestamp;
      }
      if (elapsed < MIN_TWAP_WINDOW || elapsed > MAX_TWAP_AGE) return (0, false);
      anchor = obsPrev;
    }

    uint256 cumDelta;
    unchecked {
      cumDelta = cumNow - anchor.cumulative;
    }
    twap = cumDelta / uint256(elapsed);
    if (twap == 0) return (0, false);
    return (twap, true);
  }

  /// @notice Accept ETH from CawProfile.withdrawFees() and swap up to one dynamic chunk
  ///         (<= MAX_CHUNK_BPS of pair ETH reserve). Any excess remains in pendingEth[network]
  ///         and can be processed in subsequent blocks via processPending().
  /// @param minCawOut Minimum total CAW for msg.value (proportionally scaled if chunked).
  /// @param network Address to receive half the CAW.
  /// @return networkShare The amount of CAW sent to the network in this chunk.
  function swapAndSplit(uint256 minCawOut, address network) external payable returns (uint256 networkShare) {
    require(msg.sender == cawProfile, "Only CawProfile");
    require(msg.value > 0, "No ETH");
    require(network != address(0), "Zero network");

    pendingEth[network] += msg.value;
    return _executeChunk(network, minCawOut, msg.value);
  }

  /// @notice Permissionlessly process the next chunk of pendingEth for `network` (one chunk per block).
  ///         Payout recipient is strictly fixed to `network` (and DEAD), and the TWAP floor is
  ///         always enforced even if a third party passes minCawOut = 0. This ensures contract
  ///         feeAddresses (which rely on CawProfile.withdrawFeesFor) cannot have pending ETH stranded.
  /// @param network The feeAddress whose pendingEth should be processed (also the fixed recipient).
  /// @param minCawOut Minimum total CAW this chunk swap must produce.
  /// @return networkShare The amount of CAW sent to `network` in this chunk.
  function processPending(address network, uint256 minCawOut) external returns (uint256 networkShare) {
    require(network != address(0), "Zero network");
    require(pendingEth[network] > 0, "No pending ETH");
    return _executeChunk(network, minCawOut, 0);
  }

  /// @notice Preview how much CAW a given ETH amount would buy at current prices.
  function getExpectedCawOut(uint256 ethAmount) external view returns (uint256) {
    if (ethAmount == 0) return 0;

    address[] memory path = new address[](2);
    path[0] = WETH;
    path[1] = address(CAW);

    uint256[] memory amounts = router.getAmountsOut(ethAmount, path);
    return amounts[1];
  }

  function _executeChunk(address network, uint256 minCawOut, uint256 incomingEth) internal returns (uint256 networkShare) {
    require(lastSwapBlock[network] < block.number, "One chunk per block");

    (uint256 twap, bool fresh) = twapEthPerCaw();
    require(fresh && twap > 0, "TWAP unavailable");

    uint256 reserveEth = _pairReserveEth();
    uint256 maxChunk = Math.mulDiv(reserveEth, MAX_CHUNK_BPS, BPS_DENOMINATOR);
    require(maxChunk > 0, "Pool too small");

    uint256 pending = pendingEth[network];
    uint256 swapEth = pending > maxChunk ? maxChunk : pending;

    // Effects before interactions (atomic revert preserves state on swap failure)
    pendingEth[network] = pending - swapEth;
    lastSwapBlock[network] = block.number;

    // Auto-advance observation if MIN_TWAP_WINDOW has elapsed (before mutating pool reserves).
    (uint256 cumNow, uint32 tsNow) = _currentCumulativeEthPerCaw();
    _recordObservation(cumNow, tsNow);

    // If swapAndSplit() chunked a larger incoming withdrawal, proportionally scale caller's
    // total-withdrawal minCawOut to this chunk so honest callers specifying tight minCawOut do not revert.
    uint256 scaledCallerMinOut = (incomingEth > 0 && swapEth < incomingEth)
      ? Math.mulDiv(minCawOut, swapEth, incomingEth)
      : minCawOut;

    // twap is UQ112.112 WETH-per-CAW, so expectedCaw = swapEth * 2^112 / twap.
    uint256 expectedCaw = Math.mulDiv(swapEth, uint256(1) << 112, twap);
    uint256 twapFloor = Math.mulDiv(expectedCaw, BPS_DENOMINATOR - MAX_SLIPPAGE_BPS, BPS_DENOMINATOR);
    uint256 effectiveMinOut = scaledCallerMinOut > twapFloor ? scaledCallerMinOut : twapFloor;

    address[] memory path = new address[](2);
    path[0] = WETH;
    path[1] = address(CAW);

    uint256[] memory amounts = router.swapExactETHForTokens{value: swapEth}(
      effectiveMinOut,
      path,
      address(this),
      block.timestamp
    );

    uint256 totalCaw = amounts[amounts.length - 1];
    networkShare = totalCaw / 2;
    uint256 burnShare = totalCaw - networkShare;

    // Send half to network, half to dead
    CAW.transfer(network, networkShare);
    CAW.transfer(DEAD, burnShare);

    emit BuyAndBurn(swapEth, burnShare, networkShare, network);
    emit PendingEthUpdated(network, pendingEth[network]);
  }

  function _pairReserveEth() internal view returns (uint256) {
    (uint112 r0, uint112 r1, ) = IUniswapV2PairMinimal(pair).getReserves();
    uint256 rEth = cawIsToken0 ? uint256(r1) : uint256(r0);
    require(rEth > 0, "Empty reserves");
    return rEth;
  }

  function _recordObservation(uint256 cumNow, uint32 tsNow) internal {
    if (obsLast.timestamp == 0) {
      obsLast = Observation({cumulative: cumNow, timestamp: tsNow});
      emit PriceObserved(cumNow, tsNow);
      return;
    }
    uint32 elapsed;
    unchecked {
      elapsed = tsNow - obsLast.timestamp;
    }
    if (elapsed >= MIN_TWAP_WINDOW) {
      obsPrev = obsLast;
      obsLast = Observation({cumulative: cumNow, timestamp: tsNow});
      emit PriceObserved(cumNow, tsNow);
    }
  }

  /// @dev Read the virtual Uniswap V2 cumulative WETH-per-CAW price (UQ112.112) at block.timestamp.
  function _currentCumulativeEthPerCaw() internal view returns (uint256 cumulative, uint32 tsNow) {
    IUniswapV2PairMinimal p = IUniswapV2PairMinimal(pair);
    (uint112 r0, uint112 r1, uint32 tsLast) = p.getReserves();
    require(r0 > 0 && r1 > 0, "Empty reserves");

    cumulative = cawIsToken0 ? p.price0CumulativeLast() : p.price1CumulativeLast();
    tsNow = uint32(block.timestamp);

    if (tsNow != tsLast) {
      uint32 dt;
      unchecked {
        dt = tsNow - tsLast;
      }
      uint256 spotUQ112 = cawIsToken0
        ? (uint256(r1) << 112) / uint256(r0)
        : (uint256(r0) << 112) / uint256(r1);
      unchecked {
        cumulative += spotUQ112 * uint256(dt);
      }
    }
  }
}
