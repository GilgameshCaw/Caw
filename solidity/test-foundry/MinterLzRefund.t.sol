// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/CawProfileMinter.sol";
import "../contracts/CawProfile.sol";

contract MinimalLzEndpointStub {
  function setDelegate(address) external {}
}

contract MinimalNetworkManagerStub {
  function getMintFeeAndAddress(uint32) external pure returns (uint256, address) {
    return (0.01 ether, address(0x1111));
  }
}

contract MockCAWToken {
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

contract MockZapRouter {
  address public immutable WETH = address(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
  MockCAWToken public immutable caw;

  constructor(MockCAWToken _caw) {
    caw = _caw;
  }

  function swapExactETHForTokens(
    uint256,
    address[] calldata,
    address to,
    uint256
  ) external payable returns (uint256[] memory amounts) {
    // 1 ETH -> 10_000_000_000 CAW (plenty for any username burn + deposit)
    uint256 out = msg.value * 10_000_000_000;
    caw.mint(to, out);
    amounts = new uint256[](2);
    amounts[0] = msg.value;
    amounts[1] = out;
  }
}

/// @notice Mirrors CawProfile.sol:1034 refund behavior:
///         `address payable refundAddr = _lzRefundTo != address(0) ? _lzRefundTo : payable(tx.origin);`
contract MockCawProfileRefund {
  uint256 public constant LZ_FEE = 0.01 ether;
  address payable public lzRefundTo;
  uint256 public setRefundCallCount;
  uint32 public nextTokenId = 1;

  function setLzRefundTo(address payable refundTo) external {
    lzRefundTo = refundTo;
    setRefundCallCount++;
  }

  function nextId() external view returns (uint32) {
    return nextTokenId;
  }

  function _refundExcess() internal {
    require(msg.value >= LZ_FEE, "low fee");
    uint256 excess = msg.value - LZ_FEE;
    if (excess > 0) {
      address payable refundAddr = lzRefundTo != address(0) ? lzRefundTo : payable(tx.origin);
      (bool ok, ) = refundAddr.call{value: excess}("");
      require(ok, "refund failed");
    }
  }

  function mint(uint32, address, string calldata, uint32, uint256) external payable {
    nextTokenId++;
    _refundExcess();
  }

  function mintAndAuth(uint32, address, string calldata, uint32, uint32, uint256, bytes calldata) external payable {
    nextTokenId++;
    _refundExcess();
  }

  function mintAndDeposit(uint32, address, string calldata, uint32, uint256, uint32, uint256, bytes calldata, uint32, uint256) external payable {
    nextTokenId++;
    _refundExcess();
  }

  function depositFor(uint32, uint32, uint256, uint32, uint256) external payable {
    _refundExcess();
  }
}

contract MinterLzRefundTest is Test {
  MockCAWToken internal caw;
  MockZapRouter internal router;
  MockCawProfileRefund internal profile;
  CawProfileMinter internal minter;

  address internal smartWallet = makeAddr("smartWallet");
  address internal relayer = makeAddr("relayerTxOrigin");
  address internal eoa = makeAddr("directEOA");
  address internal sessionKey = makeAddr("sessionKey");

  uint256 internal constant SEND_ETH = 0.1 ether;
  uint256 internal constant SWAP_ETH = 0.02 ether;
  uint256 internal constant EXCESS_NON_ZAP = SEND_ETH - 0.01 ether;
  uint256 internal constant EXCESS_ZAP = SEND_ETH - SWAP_ETH - 0.01 ether;

  function setUp() public {
    caw = new MockCAWToken();
    router = new MockZapRouter(caw);
    profile = new MockCawProfileRefund();
    minter = new CawProfileMinter(
      address(caw),
      address(profile),
      address(router),
      makeAddr("pathwayExpander")
    );

    caw.mint(smartWallet, 100_000_000_000 ether);
    caw.mint(eoa, 100_000_000_000 ether);
    vm.prank(smartWallet);
    caw.approve(address(minter), type(uint256).max);
    vm.prank(eoa);
    caw.approve(address(minter), type(uint256).max);
  }

  function _assertRefundedToSmartWallet(uint256 balBefore, uint256 expectedExcess) internal view {
    assertEq(smartWallet.balance, balBefore - SEND_ETH + expectedExcess, "smartWallet should receive excess LZ ETH");
    assertEq(relayer.balance, 0, "relayer (tx.origin) must receive 0 ETH");
    assertEq(profile.lzRefundTo(), address(0), "_lzRefundTo must be cleared after call");
  }

  function test_relayedSmartWallet_allNonSponsoredPaths_refundToSmartWallet() public {
    vm.deal(smartWallet, 10 ether);
    vm.deal(relayer, 0);

    uint256 b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.mint{value: SEND_ETH}(1, "alice00001", 0);
    _assertRefundedToSmartWallet(b, EXCESS_NON_ZAP);

    b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.mintAndAuth{value: SEND_ETH}(1, "alice00002", 30184, 0);
    _assertRefundedToSmartWallet(b, EXCESS_NON_ZAP);

    b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.mintAndDeposit{value: SEND_ETH}(1, "alice00003", 100 ether, 30184, 0);
    _assertRefundedToSmartWallet(b, EXCESS_NON_ZAP);

    b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.mintAndDepositAndQuickSign{value: SEND_ETH}(
      1, "alice00004", 100 ether, 30184, 0, sessionKey, uint64(block.timestamp + 1 days), 1000, 0
    );
    _assertRefundedToSmartWallet(b, EXCESS_NON_ZAP);

    b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.mintAndAuthAndQuickSign{value: SEND_ETH}(
      1, "alice00005", 30184, 0, sessionKey, uint64(block.timestamp + 1 days), 1000, 0
    );
    _assertRefundedToSmartWallet(b, EXCESS_NON_ZAP);
  }

  function test_relayedSmartWallet_allZapPaths_refundToSmartWallet() public {
    vm.deal(smartWallet, 10 ether);
    vm.deal(relayer, 0);

    uint256 b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.depositZap{value: SEND_ETH}(1, 1, SWAP_ETH, 1, 30184, 0);
    _assertRefundedToSmartWallet(b, EXCESS_ZAP);

    b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.mintAndDepositZap{value: SEND_ETH}(1, "zapuser001", SWAP_ETH, 1, 30184, 0);
    _assertRefundedToSmartWallet(b, EXCESS_ZAP);

    b = smartWallet.balance;
    vm.prank(smartWallet, relayer);
    minter.mintAndDepositAndQuickSignZap{value: SEND_ETH}(
      1, "zapuser002", SWAP_ETH, 1, sessionKey, uint64(block.timestamp + 1 days), 1000, 0, 30184, 0
    );
    _assertRefundedToSmartWallet(b, EXCESS_ZAP);
  }

  function test_directEOA_zeroExtraSetLzRefundToCalls() public {
    vm.deal(eoa, 1 ether);
    uint256 b = eoa.balance;

    vm.prank(eoa, eoa);
    minter.mintAndDeposit{value: SEND_ETH}(1, "eoamint001", 100 ether, 30184, 0);

    assertEq(profile.setRefundCallCount(), 0, "direct EOA should incur 0 setLzRefundTo calls");
    assertEq(eoa.balance, b - SEND_ETH + EXCESS_NON_ZAP, "direct EOA should receive excess LZ ETH");
  }

  /// @dev External router WITHOUT receive() calling all three *For entrypoints must
  ///      preserve backward-compatible tx.origin refund behavior (no setLzRefundTo override).
  function test_routerWithoutReceive_allThreeForPaths_succeedAndRefundUserEoa() public {
    RouterNoReceive routerBad = new RouterNoReceive(minter, caw);
    caw.mint(address(routerBad), 100_000_000_000 ether);
    vm.deal(eoa, 1 ether);

    uint256 b = eoa.balance;
    vm.prank(eoa, eoa);
    routerBad.callMintFor{value: SEND_ETH}(1, eoa, "routerfor01");
    assertEq(eoa.balance, b - SEND_ETH + EXCESS_NON_ZAP, "mintFor must refund user EOA");

    b = eoa.balance;
    vm.prank(eoa, eoa);
    routerBad.callMintAndAuthFor{value: SEND_ETH}(1, eoa, "routerfor02", 30184);
    assertEq(eoa.balance, b - SEND_ETH + EXCESS_NON_ZAP, "mintAndAuthFor must refund user EOA");

    b = eoa.balance;
    vm.prank(eoa, eoa);
    routerBad.callMintAndDepositFor{value: SEND_ETH}(1, eoa, "routerfor03", 100 ether, 30184);
    assertEq(eoa.balance, b - SEND_ETH + EXCESS_NON_ZAP, "mintAndDepositFor must refund user EOA");

    assertEq(profile.setRefundCallCount(), 0, "*For paths must not override _lzRefundTo");
  }

  /// @dev Verifies modifier order: refundLzToCaller clears _lzRefundTo to address(0)
  ///      BEFORE sweepResidualEth sends any residual ETH held by Minter to _msgSender().
  function test_sweepResidualEth_runsAfterLzRefundToCleared() public {
    SweepOrderSmartWallet sw = new SweepOrderSmartWallet(minter, caw, profile);
    caw.mint(address(sw), 100_000_000_000 ether);
    vm.deal(address(sw), 1 ether);
    vm.deal(address(minter), 0.005 ether); // residual ETH on Minter to trigger sweepResidualEth
    vm.deal(relayer, 0);

    uint256 balBefore = address(sw).balance;
    vm.prank(relayer, relayer);
    sw.callMint{value: 0}(1, "sweepord01", SEND_ETH);

    assertTrue(sw.sawClearedDuringSweep(), "_lzRefundTo must already be address(0) when sweepResidualEth sends ETH");
    assertEq(address(sw).balance, balBefore - SEND_ETH + EXCESS_NON_ZAP + 0.005 ether);
    assertEq(relayer.balance, 0);
    assertEq(profile.lzRefundTo(), address(0));
  }

  /// @dev Verifies that if the inner CawProfile call reverts, the entire tx rolls back
  ///      including _lzRefundTo (stays address(0)).
  function test_revertInsideBody_rollsBackLzRefundTo() public {
    vm.deal(smartWallet, 1 ether);
    vm.prank(smartWallet, relayer);
    vm.expectRevert("low fee");
    minter.mint{value: 0.001 ether}(1, "revertme01", 0);

    assertEq(profile.lzRefundTo(), address(0), "_lzRefundTo must roll back to address(0) on revert");
  }

  /// @dev Real CawProfile full-deployment integration test exercising CawProfile._refundUnusedLzEth()
  ///      (CawProfile.sol:468) on a relayed smart-wallet mint().
  function test_realCawProfile_relayedMint_refundsSmartWallet() public {
    MinimalLzEndpointStub lzEp = new MinimalLzEndpointStub();
    MinimalNetworkManagerStub nm = new MinimalNetworkManagerStub();

    // Predict CawProfile address or deploy CawProfile with realMinter wired.
    uint64 nonce = vm.getNonce(address(this));
    address predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);

    CawProfileMinter realMinter = new CawProfileMinter(
      address(caw),
      predictedProfile,
      address(router),
      makeAddr("pathwayExpander")
    );
    CawProfile realProfile = new CawProfile(
      address(caw),
      makeAddr("gui"),
      makeAddr("buyAndBurn"),
      address(nm),
      address(lzEp),
      30101,
      address(0),
      makeAddr("ledger"),
      makeAddr("pathwayExpander"),
      address(realMinter)
    );
    assertEq(address(realProfile), predictedProfile);

    caw.mint(smartWallet, 100_000_000_000 ether);
    vm.prank(smartWallet);
    caw.approve(address(realMinter), type(uint256).max);
    vm.deal(smartWallet, 1 ether);
    vm.deal(relayer, 0);

    uint256 balBefore = smartWallet.balance;
    // Send 0.1 ETH (payFee takes 2 * 0.01 ETH = 0.02 ETH for network + buyAndBurn match;
    // remaining 0.08 ETH excess is refunded via real CawProfile._refundUnusedLzEth)
    vm.prank(smartWallet, relayer);
    realMinter.mint{value: SEND_ETH}(1, "realprof01", 0);

    assertEq(smartWallet.balance, balBefore - 0.02 ether, "real CawProfile must refund excess ETH to smartWallet");
    assertEq(relayer.balance, 0, "relayer (tx.origin) must receive 0 ETH");
  }

  /// @dev Contract wallet WITHOUT receive()/fallback() calling self-mint (against real CawProfile)
  ///      or ZAP: exact-fee calls succeed (no refund transfer attempted), whereas calls with
  ///      excess ETH > 0 revert (CawProfile.RefundFailed on real CawProfile._refundUnusedLzEth).
  function test_contractWalletWithoutReceive_exactFeeSucceeds_excessEthReverts() public {
    // 1) Real CawProfile self-mint() path
    MinimalLzEndpointStub lzEp = new MinimalLzEndpointStub();
    MinimalNetworkManagerStub nm = new MinimalNetworkManagerStub();

    uint64 nonce = vm.getNonce(address(this));
    address predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);

    CawProfileMinter realMinter = new CawProfileMinter(
      address(caw),
      predictedProfile,
      address(router),
      makeAddr("pathwayExpander")
    );
    CawProfile realProfile = new CawProfile(
      address(caw),
      makeAddr("gui"),
      makeAddr("buyAndBurn"),
      address(nm),
      address(lzEp),
      30101,
      address(0),
      makeAddr("ledger"),
      makeAddr("pathwayExpander"),
      address(realMinter)
    );
    assertEq(address(realProfile), predictedProfile);

    ContractWalletNoReceive walletReal = new ContractWalletNoReceive(realMinter, caw);
    caw.mint(address(walletReal), 100_000_000_000 ether);
    vm.deal(address(walletReal), 1 ether);
    vm.deal(relayer, 0);

    // Exact fee (2 * 0.01 ETH = 0.02 ETH): _refundUnusedLzEth returns early at amount == 0 -> succeeds
    vm.prank(relayer, relayer);
    walletReal.callMint(1, "norecvok01", 0.02 ether);
    assertEq(realProfile.ownerOf(1), address(walletReal), "exact-fee self-mint must succeed");
    assertEq(relayer.balance, 0);

    // Excess ETH (> 0): _refundUnusedLzEth tries to refund walletReal (no receive()) -> RefundFailed
    vm.prank(relayer, relayer);
    vm.expectRevert(CawProfile.RefundFailed.selector);
    walletReal.callMint(1, "norecvbad1", SEND_ETH);
    assertEq(relayer.balance, 0);

    // 2) ZAP path (depositZap against MockCawProfileRefund)
    ContractWalletNoReceive walletZap = new ContractWalletNoReceive(minter, caw);
    vm.deal(address(walletZap), 1 ether);

    // Exact fee (SWAP_ETH + LZ_FEE = 0.03 ETH): succeeds
    vm.prank(relayer, relayer);
    walletZap.callDepositZap(1, 1, SWAP_ETH, SWAP_ETH + profile.LZ_FEE());
    assertEq(profile.lzRefundTo(), address(0));
    assertEq(relayer.balance, 0);

    // Excess ETH (> 0): reverts on refund to walletZap
    vm.prank(relayer, relayer);
    vm.expectRevert("refund failed");
    walletZap.callDepositZap(1, 1, SWAP_ETH, SEND_ETH);
    assertEq(profile.lzRefundTo(), address(0));
    assertEq(relayer.balance, 0);
  }
}

contract SweepOrderSmartWallet {
  CawProfileMinter internal immutable minter;
  MockCawProfileRefund internal immutable profile;
  bool public sawClearedDuringSweep;

  constructor(CawProfileMinter _minter, MockCAWToken _caw, MockCawProfileRefund _profile) {
    minter = _minter;
    profile = _profile;
    _caw.approve(address(_minter), type(uint256).max);
  }

  function callMint(uint32 networkId, string calldata username, uint256 ethAmt) external payable {
    minter.mint{value: ethAmt}(networkId, username, 0);
  }

  receive() external payable {
    if (msg.sender == address(minter)) {
      sawClearedDuringSweep = (profile.lzRefundTo() == address(0));
    }
  }
}

contract RouterNoReceive {
  CawProfileMinter internal immutable minter;

  constructor(CawProfileMinter _minter, MockCAWToken _caw) {
    minter = _minter;
    _caw.approve(address(_minter), type(uint256).max);
  }

  function callMintFor(uint32 networkId, address recipient, string calldata username) external payable {
    minter.mintFor{value: msg.value}(networkId, recipient, username, 0);
  }

  function callMintAndAuthFor(uint32 networkId, address recipient, string calldata username, uint32 lzDestId) external payable {
    minter.mintAndAuthFor{value: msg.value}(networkId, recipient, username, lzDestId, 0);
  }

  function callMintAndDepositFor(uint32 networkId, address recipient, string calldata username, uint256 depositAmount, uint32 lzDestId) external payable {
    minter.mintAndDepositFor{value: msg.value}(networkId, recipient, username, depositAmount, lzDestId, 0);
  }
}

contract ContractWalletNoReceive {
  CawProfileMinter internal immutable minter;

  constructor(CawProfileMinter _minter, MockCAWToken _caw) {
    minter = _minter;
    _caw.approve(address(_minter), type(uint256).max);
  }

  function callMint(uint32 networkId, string calldata username, uint256 ethAmt) external {
    minter.mint{value: ethAmt}(networkId, username, 0);
  }

  function callDepositZap(uint32 networkId, uint32 tokenId, uint256 ethForSwap, uint256 totalEth) external {
    minter.depositZap{value: totalEth}(networkId, tokenId, ethForSwap, 1, 30184, 0);
  }
}
