// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/CawBuyAndBurn.sol";
import "../contracts/CawProfile.sol";

contract MinimalLzEndpointStub {
  function setDelegate(address) external {}
}

contract MockCAW {
  mapping(address => uint256) public balanceOf;
  mapping(address => mapping(address => uint256)) public allowance;

  function mint(address to, uint256 amt) external {
    balanceOf[to] += amt;
  }

  function approve(address spender, uint256 amt) external returns (bool) {
    allowance[msg.sender][spender] = amt;
    return true;
  }

  function transfer(address to, uint256 amt) external returns (bool) {
    require(balanceOf[msg.sender] >= amt, "insufficient");
    balanceOf[msg.sender] -= amt;
    balanceOf[to] += amt;
    return true;
  }

  function transferFrom(address from, address to, uint256 amt) external returns (bool) {
    require(balanceOf[from] >= amt, "insufficient");
    if (allowance[from][msg.sender] != type(uint256).max) {
      require(allowance[from][msg.sender] >= amt, "allowance");
      allowance[from][msg.sender] -= amt;
    }
    balanceOf[from] -= amt;
    balanceOf[to] += amt;
    return true;
  }
}

/// @notice Minimal Uniswap V2 Factory + Pair + Router with faithful UQ112.112 cumulative prices.
contract UniswapV2MockSystem {
  address public immutable WETH = address(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
  MockCAW public immutable caw;
  bool public immutable cawIsToken0;

  uint112 public reserve0;
  uint112 public reserve1;
  uint32 public blockTimestampLast;
  uint256 public price0CumulativeLast;
  uint256 public price1CumulativeLast;

  constructor(MockCAW _caw) {
    caw = _caw;
    cawIsToken0 = address(_caw) < WETH;
    blockTimestampLast = uint32(block.timestamp);
  }

  function factory() external view returns (address) {
    return address(this);
  }

  function getPair(address, address) external view returns (address) {
    return address(this);
  }

  function getReserves() external view returns (uint112, uint112, uint32) {
    return (reserve0, reserve1, blockTimestampLast);
  }

  function _update(uint256 newEth, uint256 newCaw) internal {
    uint32 tsNow = uint32(block.timestamp);
    uint32 dt;
    unchecked {
      dt = tsNow - blockTimestampLast;
    }
    if (dt > 0 && reserve0 > 0 && reserve1 > 0) {
      unchecked {
        price0CumulativeLast += ((uint256(reserve1) << 112) / uint256(reserve0)) * uint256(dt);
        price1CumulativeLast += ((uint256(reserve0) << 112) / uint256(reserve1)) * uint256(dt);
      }
    }
    if (cawIsToken0) {
      reserve0 = uint112(newCaw);
      reserve1 = uint112(newEth);
    } else {
      reserve0 = uint112(newEth);
      reserve1 = uint112(newCaw);
    }
    blockTimestampLast = tsNow;
  }

  function _reservesEthCaw() internal view returns (uint256 rEth, uint256 rCaw) {
    if (cawIsToken0) {
      return (uint256(reserve1), uint256(reserve0));
    }
    return (uint256(reserve0), uint256(reserve1));
  }

  function seed(uint256 cawAmt) external payable {
    caw.transferFrom(msg.sender, address(this), cawAmt);
    (uint256 rEth, uint256 rCaw) = _reservesEthCaw();
    _update(rEth + msg.value, rCaw + cawAmt);
  }

  function _getAmountOut(uint256 amountIn, uint256 resIn, uint256 resOut) internal pure returns (uint256) {
    uint256 amountInWithFee = amountIn * 997;
    return (amountInWithFee * resOut) / (resIn * 1000 + amountInWithFee);
  }

  function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts) {
    (uint256 rEth, uint256 rCaw) = _reservesEthCaw();
    amounts = new uint256[](2);
    amounts[0] = amountIn;
    amounts[1] = path[0] == WETH ? _getAmountOut(amountIn, rEth, rCaw) : _getAmountOut(amountIn, rCaw, rEth);
  }

  function swapExactETHForTokens(
    uint256 amountOutMin,
    address[] calldata,
    address to,
    uint256
  ) external payable returns (uint256[] memory amounts) {
    (uint256 rEth, uint256 rCaw) = _reservesEthCaw();
    uint256 out = _getAmountOut(msg.value, rEth, rCaw);
    require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
    _update(rEth + msg.value, rCaw - out);
    caw.transfer(to, out);
    amounts = new uint256[](2);
    amounts[0] = msg.value;
    amounts[1] = out;
  }
}

contract BuyAndBurnSelfSandwichTest is Test {
  using stdStorage for StdStorage;

  MockCAW internal caw;
  UniswapV2MockSystem internal router;
  CawBuyAndBurn internal buyAndBurn;

  address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
  address internal netA = makeAddr("networkA");
  address internal netB = makeAddr("networkB");
  address internal stranger = makeAddr("stranger");

  // Pool: 100 ETH / 100,000,000 CAW (1 ETH = 1,000,000 CAW)
  uint256 internal constant INIT_ETH = 100 ether;
  uint256 internal constant INIT_CAW = 100_000_000 ether;

  function setUp() public {
    vm.warp(1_700_000_000);
    vm.roll(100);
    caw = new MockCAW();
    router = new UniswapV2MockSystem(caw);
    buyAndBurn = new CawBuyAndBurn(address(caw), address(router));
    buyAndBurn.setCawProfile(address(this));

    caw.mint(address(this), INIT_CAW);
    caw.approve(address(router), INIT_CAW);
    vm.deal(address(this), INIT_ETH + 100 ether);
    router.seed{value: INIT_ETH}(INIT_CAW);
  }

  function _seedTwap() internal {
    buyAndBurn.observe();
    vm.warp(1_700_000_000 + 30 minutes);
    vm.roll(101);
  }

  function test_largeWithdrawal_30Eth_drainsInDynamic5PctChunks_andPreserves5050() public {
    _seedTwap();

    // 30 ETH into 100 ETH pool with honest 97% total-withdrawal minCawOut (~22.33M CAW):
    // proportionally scaled to chunk 1 (5 ETH -> ~3.72M minOut < ~4.75M actual), so it succeeds!
    buyAndBurn.swapAndSplit{value: 30 ether}(22_330_000 ether, netA);
    assertEq(buyAndBurn.pendingEth(netA), 25 ether, "first chunk must be capped at 5% (5 ETH)");

    uint256 chunks = 1;
    uint256 blk = 102;
    uint256 ts = 1_700_000_000 + 30 minutes;
    while (buyAndBurn.pendingEth(netA) > 0) {
      // Advance 1 block and 30 minutes so TWAP tracks the post-chunk market cleanly
      ts += 30 minutes;
      vm.warp(ts);
      vm.roll(blk++);
      uint256 beforePending = buyAndBurn.pendingEth(netA);
      (uint112 r0, uint112 r1, ) = router.getReserves();
      uint256 rEth = buyAndBurn.cawIsToken0() ? uint256(r1) : uint256(r0);

      vm.prank(netA);
      buyAndBurn.processPending(netA, 0);

      uint256 swapped = beforePending - buyAndBurn.pendingEth(netA);
      assertLe(swapped, (rEth * 500) / 10_000, "chunk exceeded 5% of pool ETH reserve");
      chunks++;
    }

    assertEq(buyAndBurn.pendingEth(netA), 0, "all 30 ETH should be processed");
    assertGt(chunks, 1, "30 ETH must require multiple chunks");

    // Verify 50/50 split across all chunks (burn >= netA by at most 1 wei per chunk)
    uint256 netCaw = caw.balanceOf(netA);
    uint256 burnedCaw = caw.balanceOf(DEAD);
    assertGt(netCaw, 10_000_000 ether);
    assertGe(burnedCaw, netCaw);
    assertLe(burnedCaw - netCaw, chunks, "50/50 rounding drift exceeded 1 wei/chunk");
  }

  function test_sameBlockSecondChunk_reverts() public {
    _seedTwap();
    buyAndBurn.swapAndSplit{value: 20 ether}(0, netA);
    assertEq(buyAndBurn.pendingEth(netA), 15 ether);

    // Second chunk in the same block must revert
    vm.prank(netA);
    vm.expectRevert("One chunk per block");
    buyAndBurn.processPending(netA, 0);
  }

  function test_failedSwap_preservesPendingEthAndBlockStateAtomically() public {
    _seedTwap();
    buyAndBurn.swapAndSplit{value: 20 ether}(0, netA);
    assertEq(buyAndBurn.pendingEth(netA), 15 ether);

    vm.roll(102);
    uint256 prevLastBlock = buyAndBurn.lastSwapBlock(netA);

    // Impossible minCawOut reverts; pendingEth and lastSwapBlock must remain untouched
    vm.prank(netA);
    vm.expectRevert("INSUFFICIENT_OUTPUT_AMOUNT");
    buyAndBurn.processPending(netA, 100_000_000 ether);

    assertEq(buyAndBurn.pendingEth(netA), 15 ether, "pendingEth must be preserved on revert");
    assertEq(buyAndBurn.lastSwapBlock(netA), prevLastBlock, "lastSwapBlock must be preserved on revert");
  }

  function test_multiNetworkIsolation_andPermissionlessFixedRecipient() public {
    _seedTwap();
    buyAndBurn.swapAndSplit{value: 20 ether}(0, netA);
    buyAndBurn.swapAndSplit{value: 10 ether}(0, netB);

    assertEq(buyAndBurn.pendingEth(netA), 15 ether);
    // After netA swapped 5 ETH, pool ETH reserve is 105 ETH -> 5% = 5.25 ETH -> netB pending = 4.75 ETH
    assertEq(buyAndBurn.pendingEth(netB), 4.75 ether);

    // Stranger cannot claim for themselves ("No pending ETH"),
    // and calling processPending(netB, 0) permissionlessly delivers CAW strictly to netB (0 to stranger).
    vm.roll(102);
    vm.prank(stranger);
    vm.expectRevert("No pending ETH");
    buyAndBurn.processPending(stranger, 0);

    vm.warp(1_700_000_000 + 60 minutes);
    uint256 netBCawBefore = caw.balanceOf(netB);
    vm.prank(stranger);
    buyAndBurn.processPending(netB, 0);
    assertEq(buyAndBurn.pendingEth(netB), 0);
    assertEq(buyAndBurn.pendingEth(netA), 15 ether);
    assertGt(caw.balanceOf(netB), netBCawBefore, "CAW must go to fixed recipient netB");
    assertEq(caw.balanceOf(stranger), 0, "caller must receive 0 CAW");
  }

  function test_selfSandwich_withMinOutZero_reverts_evenWithObserve() public {
    _seedTwap();

    uint256 flashLoanEth = 1_000 ether;
    vm.deal(netA, flashLoanEth);

    address[] memory ethToCaw = new address[](2);
    ethToCaw[0] = router.WETH();
    ethToCaw[1] = address(caw);

    // 1. Front-run in the same block + attacker tries calling observe()
    vm.startPrank(netA);
    router.swapExactETHForTokens{value: flashLoanEth}(0, ethToCaw, netA, block.timestamp);
    buyAndBurn.observe();
    vm.stopPrank();

    // 2. Victim tx: TWAP still reflects the 30-min pre-manipulation window -> reverts!
    vm.expectRevert("INSUFFICIENT_OUTPUT_AMOUNT");
    buyAndBurn.swapAndSplit{value: 20 ether}(0, netA);
  }

  function test_failClosed_beforeObservationAndBeforeMinWindow() public {
    vm.expectRevert("TWAP unavailable");
    buyAndBurn.swapAndSplit{value: 1 ether}(0, netA);

    buyAndBurn.observe();
    vm.warp(1_700_000_000 + 29 minutes);
    vm.expectRevert("TWAP unavailable");
    buyAndBurn.swapAndSplit{value: 1 ether}(0, netA);
  }

  function test_observationRingBuffer_lifecycleAndRecoveryAfterStale() public {
    buyAndBurn.observe();
    (, uint32 ts0) = buyAndBurn.obsLast();
    assertEq(ts0, uint32(1_700_000_000));

    vm.warp(uint256(ts0) + 29 minutes);
    buyAndBurn.observe();
    (, uint32 tsAfter29m) = buyAndBurn.obsLast();
    assertEq(tsAfter29m, ts0);

    vm.warp(uint256(ts0) + 30 minutes);
    buyAndBurn.observe();
    (, uint32 tsPrev) = buyAndBurn.obsPrev();
    (, uint32 tsLast) = buyAndBurn.obsLast();
    assertEq(tsPrev, ts0);
    assertEq(tsLast, ts0 + 30 minutes);

    vm.warp(uint256(tsLast) + 24 hours);
    (, bool freshAt24h) = buyAndBurn.twapEthPerCaw();
    assertTrue(freshAt24h);

    vm.warp(uint256(tsLast) + 24 hours + 1);
    (, bool freshPast24h) = buyAndBurn.twapEthPerCaw();
    assertFalse(freshPast24h);

    // Recovery after stale: observe() + 30 min -> swap succeeds
    buyAndBurn.observe();
    vm.warp(uint256(tsLast) + 24 hours + 1 + 30 minutes);
    vm.roll(102);
    uint256 netShare = buyAndBurn.swapAndSplit{value: 2 ether}(0, netA);
    assertGt(netShare, 950_000 ether);
  }

  function test_bothTokenOrders_computeSameTwapEthPerCaw() public {
    address highCawAddr = address(0xF000000000000000000000000000000000000001);
    deployCodeTo("BuyAndBurnSelfSandwich.t.sol:MockCAW", highCawAddr);
    MockCAW highCaw = MockCAW(highCawAddr);
    UniswapV2MockSystem routerHigh = new UniswapV2MockSystem(highCaw);
    CawBuyAndBurn bnbHigh = new CawBuyAndBurn(address(highCaw), address(routerHigh));
    bnbHigh.setCawProfile(address(this));

    assertTrue(buyAndBurn.cawIsToken0());
    assertFalse(bnbHigh.cawIsToken0());

    highCaw.mint(address(this), INIT_CAW);
    highCaw.approve(address(routerHigh), INIT_CAW);
    vm.deal(address(this), INIT_ETH + 2 ether);
    routerHigh.seed{value: INIT_ETH}(INIT_CAW);

    buyAndBurn.observe();
    bnbHigh.observe();
    vm.warp(1_700_000_000 + 30 minutes);
    vm.roll(101);

    (uint256 twap0, bool fresh0) = buyAndBurn.twapEthPerCaw();
    (uint256 twap1, bool fresh1) = bnbHigh.twapEthPerCaw();
    assertTrue(fresh0 && fresh1);
    assertEq(twap0, twap1);

    uint256 netShare = bnbHigh.swapAndSplit{value: 2 ether}(0, netA);
    assertGt(netShare, 950_000 ether);
  }

  // Mirrors CawProfile._withdrawFees(feeAddress, minCawOut) accounting & FeesWithdrawn event.
  event FeesWithdrawn(address indexed recipient, uint256 cawAmount);
  mapping(address => uint256) internal simAccruedFees;

  function _simWithdrawFees(address feeAddress, uint256 minCawOut) internal returns (uint256 cawReceived) {
    uint256 networkAmount = simAccruedFees[feeAddress];
    require(networkAmount > 0, "NoFees");
    uint256 protocolPool = simAccruedFees[address(buyAndBurn)];
    uint256 protocolAmount = networkAmount < protocolPool ? networkAmount : protocolPool;

    simAccruedFees[feeAddress] = 0;
    simAccruedFees[address(buyAndBurn)] -= protocolAmount;

    uint256 totalEth = networkAmount + protocolAmount;
    cawReceived = buyAndBurn.swapAndSplit{value: totalEth}(minCawOut, feeAddress);
    emit FeesWithdrawn(feeAddress, cawReceived);
  }

  function test_withdrawFees_accountingAndEvents_endToEnd() public {
    _seedTwap();
    // 10 ETH network fee + 10 ETH protocol match = 20 ETH total (pool = 100 ETH -> 1st chunk = 5 ETH, pending = 15 ETH)
    simAccruedFees[netA] = 10 ether;
    simAccruedFees[address(buyAndBurn)] = 15 ether;

    vm.recordLogs();
    uint256 firstChunkCaw = _simWithdrawFees(netA, 0);

    // CawProfile accounting: netA zeroed once, protocol pool decremented once (15 - 10 = 5 ETH), no double-deduction
    assertEq(simAccruedFees[netA], 0, "netA accruedFees must be zeroed");
    assertEq(simAccruedFees[address(buyAndBurn)], 5 ether, "protocol pool must be decremented once");
    assertEq(buyAndBurn.pendingEth(netA), 15 ether, "remaining 15 ETH held in CawBuyAndBurn");
    assertEq(caw.balanceOf(netA), firstChunkCaw, "FeesWithdrawn amount matches first chunk netA CAW");

    // Verify PendingEthUpdated event emitted with 15 ETH remaining
    Vm.Log[] memory logs = vm.getRecordedLogs();
    bytes32 pendingSig = keccak256("PendingEthUpdated(address,uint256)");
    bool foundPendingEvent = false;
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].topics[0] == pendingSig && logs[i].topics[1] == bytes32(uint256(uint160(netA)))) {
        assertEq(abi.decode(logs[i].data, (uint256)), 15 ether);
        foundPendingEvent = true;
      }
    }
    assertTrue(foundPendingEvent, "PendingEthUpdated event missing");

    // Drain remaining 15 ETH via processPending() across subsequent blocks
    uint256 blk = 102;
    uint256 ts = 1_700_000_000 + 30 minutes;
    while (buyAndBurn.pendingEth(netA) > 0) {
      ts += 30 minutes;
      vm.warp(ts);
      vm.roll(blk++);
      vm.prank(netA);
      buyAndBurn.processPending(netA, 0);
    }

    assertEq(buyAndBurn.pendingEth(netA), 0);
    assertEq(simAccruedFees[address(buyAndBurn)], 5 ether, "protocol pool untouched by processPending");
    // 50/50 split preserved across all chunks
    assertGe(caw.balanceOf(DEAD), caw.balanceOf(netA));
    assertLe(caw.balanceOf(DEAD) - caw.balanceOf(netA), 5);
  }

  function test_realCawProfile_withdrawFees_endToEnd() public {
    // Deploy a real CawProfile wired to a real CawBuyAndBurn + UniswapV2MockSystem.
    MinimalLzEndpointStub lzEp = new MinimalLzEndpointStub();
    CawBuyAndBurn realBnb = new CawBuyAndBurn(address(caw), address(router));
    CawProfile realProfile = new CawProfile(
      address(caw),
      makeAddr("gui"),
      address(realBnb),
      makeAddr("networkManager"),
      address(lzEp),
      30101,
      address(0),
      makeAddr("ledger"),
      makeAddr("pathwayExpander"),
      makeAddr("minter")
    );
    realBnb.setCawProfile(address(realProfile));

    // Seed TWAP on realBnb
    realBnb.observe();
    vm.warp(1_700_000_000 + 30 minutes);
    vm.roll(101);

    // Seed real CawProfile.accruedFees storage + ETH balance
    stdstore.target(address(realProfile)).sig("accruedFees(address)").with_key(netA).checked_write(10 ether);
    stdstore.target(address(realProfile)).sig("accruedFees(address)").with_key(address(realBnb)).checked_write(15 ether);
    vm.deal(address(realProfile), 25 ether);

    // Call real CawProfile.withdrawFees(0) as netA
    vm.recordLogs();
    vm.prank(netA);
    realProfile.withdrawFees(0);

    assertEq(realProfile.accruedFees(netA), 0, "real CawProfile netA accruedFees must be zeroed");
    assertEq(realProfile.accruedFees(address(realBnb)), 5 ether, "real CawProfile protocol pool decremented once");
    assertEq(realBnb.pendingEth(netA), 15 ether, "15 ETH remaining in real CawBuyAndBurn");
    assertGt(caw.balanceOf(netA), 0, "chunk 1 CAW sent to netA");

    // Verify both FeesWithdrawn and PendingEthUpdated events were emitted
    Vm.Log[] memory logs = vm.getRecordedLogs();
    bytes32 feesWithdrawnSig = keccak256("FeesWithdrawn(address,uint256)");
    bytes32 pendingSig = keccak256("PendingEthUpdated(address,uint256)");
    bool foundFeesWithdrawn = false;
    bool foundPending = false;
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].emitter == address(realProfile) && logs[i].topics[0] == feesWithdrawnSig) {
        foundFeesWithdrawn = true;
      }
      if (logs[i].emitter == address(realBnb) && logs[i].topics[0] == pendingSig) {
        assertEq(abi.decode(logs[i].data, (uint256)), 15 ether);
        foundPending = true;
      }
    }
    assertTrue(foundFeesWithdrawn, "real CawProfile FeesWithdrawn event missing");
    assertTrue(foundPending, "real CawBuyAndBurn PendingEthUpdated event missing");

    // Drain remaining 15 ETH via realBnb.processPending(0)
    uint256 blk = 102;
    uint256 ts = 1_700_000_000 + 30 minutes;
    while (realBnb.pendingEth(netA) > 0) {
      ts += 30 minutes;
      vm.warp(ts);
      vm.roll(blk++);
      vm.prank(netA);
      realBnb.processPending(netA, 0);
    }

    assertEq(realBnb.pendingEth(netA), 0);
    assertEq(realProfile.accruedFees(address(realBnb)), 5 ether);
    assertGe(caw.balanceOf(DEAD), caw.balanceOf(netA));
    assertLe(caw.balanceOf(DEAD) - caw.balanceOf(netA), 5);
  }
}
