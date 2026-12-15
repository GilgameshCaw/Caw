// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/CawProfileMinter.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

// ---------------------------------------------------------------------------
// Inline stubs for non-ZAP dependencies
// ---------------------------------------------------------------------------

contract StubBuyAndBurn_MZ {
    receive() external payable {}

    function swapAndSplit(uint256, address) external payable returns (uint256) {
        return 0;
    }
}

contract StubCawProfileURI_MZ {
    function generate(string memory) external pure returns (string memory) {
        return "";
    }
}

// ---------------------------------------------------------------------------
// Configurable mock Uniswap V2 router for ZAP tests
// ---------------------------------------------------------------------------

contract MockZapSwapRouter {
    error RouterShouldNotBeCalled();
    error InsufficientOutputAmount();

    MintableCaw public immutable caw;
    address public immutable weth;

    /// @notice Output rate in CAW wei per 1 ETH (1e18 wei).
    uint256 public cawPerEth;
    /// @notice When true, any swap call reverts immediately with RouterShouldNotBeCalled.
    bool public failOnCall;
    uint256 public swapCallCount;

    constructor(MintableCaw _caw, address _weth, uint256 _cawPerEth) {
        caw = _caw;
        weth = _weth;
        cawPerEth = _cawPerEth;
    }

    function WETH() external view returns (address) {
        return weth;
    }

    function setCawPerEth(uint256 _cawPerEth) external {
        cawPerEth = _cawPerEth;
    }

    function setFailOnCall(bool _failOnCall) external {
        failOnCall = _failOnCall;
    }

    function swapExactETHForTokens(
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external payable returns (uint256[] memory amounts) {
        if (failOnCall) revert RouterShouldNotBeCalled();
        require(block.timestamp <= deadline, "Router: EXPIRED");
        require(path.length == 2 && path[0] == weth && path[1] == address(caw), "Router: BAD_PATH");

        uint256 amountOut = (msg.value * cawPerEth) / 1 ether;
        if (amountOut < amountOutMin) revert InsufficientOutputAmount();

        swapCallCount++;
        caw.mint(to, amountOut);

        amounts = new uint256[](2);
        amounts[0] = msg.value;
        amounts[1] = amountOut;
    }
}

// ---------------------------------------------------------------------------
// MinterZapTest — dynamic tests for CawProfileMinter ZAP entrypoints
// ---------------------------------------------------------------------------

contract MinterZapTest is Test {
    CawProfile         cawProfile;
    CawProfileLedger   cawProfileLedger;
    CawProfileMinter   minter;
    CawNetworkManager  networkManager;
    MintableCaw        cawToken;
    MockZapSwapRouter  router;
    StubBuyAndBurn_MZ  buyAndBurn;
    StubCawProfileURI_MZ uriGen;
    MockLayerZeroEndpoint lzL1;
    MockLayerZeroEndpoint lzL2;

    uint32  constant MAINNET_LZ_ID = 1;
    uint32  constant REMOTE_LZ_ID  = 2;
    uint32  constant NETWORK_ID    = 1;
    address constant BURN_ADDRESS  = address(0xdEAD000000000000000042069420694206942069);

    // 8+ char username burn cost is 1,000,000 CAW (1_000_000 ether).
    // Default rate: 2,000,000 CAW per 1 ETH so 1 ETH yields 2x burn cost.
    uint256 constant DEFAULT_CAW_PER_ETH = 2_000_000 ether;

    address alice = makeAddr("alice");
    address bob   = makeAddr("bob");
    address sessionKey = makeAddr("sessionKey");

    uint32 aliceTokenId;

    function setUp() public {
        // Pre-deployment nonce prediction for circular wiring:
        //   cawToken(+0) -> buyAndBurn(+1) -> uriGen(+2) -> lzL1(+3) -> lzL2(+4) ->
        //   networkManager(+5) -> router(+6) -> cawProfileLedger(+7) ->
        //   cawProfile(+8) -> minter(+9)
        uint256 baseNonce = vm.getNonce(address(this));
        address predictedLedger  = vm.computeCreateAddress(address(this), baseNonce + 7);
        address predictedProfile = vm.computeCreateAddress(address(this), baseNonce + 8);
        address predictedMinter  = vm.computeCreateAddress(address(this), baseNonce + 9);

        cawToken       = new MintableCaw();                                        // +0
        buyAndBurn     = new StubBuyAndBurn_MZ();                                  // +1
        uriGen         = new StubCawProfileURI_MZ();                               // +2
        lzL1           = new MockLayerZeroEndpoint(MAINNET_LZ_ID);                 // +3
        lzL2           = new MockLayerZeroEndpoint(REMOTE_LZ_ID);                  // +4
        networkManager = new CawNetworkManager(address(buyAndBurn));               // +5
        router         = new MockZapSwapRouter(cawToken, makeAddr("WETH"), DEFAULT_CAW_PER_ETH); // +6

        cawProfileLedger = new CawProfileLedger(                                   // +7
            MAINNET_LZ_ID,
            address(lzL2),
            address(0),
            predictedProfile,
            address(0xdead),
            address(0xcafe),
            true,          // bypassLZ co-deployment mode
            address(this)  // pathwayExpander
        );
        require(address(cawProfileLedger) == predictedLedger, "ledger nonce mismatch");

        cawProfile = new CawProfile(                                               // +8
            address(cawToken),
            address(uriGen),
            address(buyAndBurn),
            address(networkManager),
            address(lzL1),
            MAINNET_LZ_ID,
            address(0),
            address(cawProfileLedger),
            address(this), // pathwayExpander
            predictedMinter
        );
        require(address(cawProfile) == predictedProfile, "profile nonce mismatch");

        minter = new CawProfileMinter(                                             // +9
            address(cawToken),
            address(cawProfile),
            address(router),
            address(this)  // pathwayExpander
        );
        require(address(minter) == predictedMinter, "minter nonce mismatch");

        // Free network (0 deposit/mint/auth/storage fees) on storageChainEid = REMOTE_LZ_ID
        networkManager.createNetwork("TestNet", address(this), REMOTE_LZ_ID, 0, 0, 0, 0, 5e11);
        networkManager.setMinter(address(minter));

        // Configure remote LZ peer so non-mainnetLzId calls reach the LZ fee check
        cawProfile.setPeer(REMOTE_LZ_ID, bytes32(uint256(uint160(address(cawProfileLedger)))));
        lzL1.setDestLzEndpoint(address(cawProfileLedger), address(lzL2));

        // Fund test actors
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);

        // Pre-mint an existing profile for alice (used by depositZap & taken-username tests)
        uint256 burnCost = minter.costOfName("aliceuser");
        cawToken.mint(alice, burnCost);
        vm.startPrank(alice);
        cawToken.approve(address(minter), burnCost);
        minter.mint(NETWORK_ID, "aliceuser", 0);
        vm.stopPrank();
        aliceTokenId = minter.idByUsername("aliceuser");
        require(aliceTokenId != 0, "alice mint failed");
    }

    // =========================================================================
    // Commit 1: Input boundary & slippage tests
    // =========================================================================

    function test_depositZap_revertsOnZeroOrExcessSwapAmount() public {
        vm.startPrank(alice);

        vm.expectRevert("Bad swap amount");
        minter.depositZap{value: 1 ether}(NETWORK_ID, aliceTokenId, 0, 0, MAINNET_LZ_ID, 0);

        vm.expectRevert("Bad swap amount");
        minter.depositZap{value: 1 ether}(NETWORK_ID, aliceTokenId, 1 ether + 1, 0, MAINNET_LZ_ID, 0);

        vm.stopPrank();
    }

    function test_mintAndDepositZap_revertsOnZeroOrExcessSwapAmount() public {
        vm.startPrank(bob);

        vm.expectRevert("Bad swap amount");
        minter.mintAndDepositZap{value: 1 ether}(NETWORK_ID, "bobuser01", 0, 0, MAINNET_LZ_ID, 0);

        vm.expectRevert("Bad swap amount");
        minter.mintAndDepositZap{value: 1 ether}(NETWORK_ID, "bobuser01", 1 ether + 1, 0, MAINNET_LZ_ID, 0);

        vm.stopPrank();
    }

    function test_mintAndDepositAndQuickSignZap_revertsOnZeroOrExcessSwapAmount() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        vm.startPrank(bob);

        vm.expectRevert("Bad swap amount");
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, "bobuser01", 0, 0, sessionKey, expiry, 100_000, 10, MAINNET_LZ_ID, 0
        );

        vm.expectRevert("Bad swap amount");
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, "bobuser01", 1 ether + 1, 0, sessionKey, expiry, 100_000, 10, MAINNET_LZ_ID, 0
        );

        vm.stopPrank();
    }

    function test_swapEthEqualsMsgValue_succeedsOnBypassLzZeroFee() public {
        // swapEthAmount == msg.value (0 residual ETH forwarded) succeeds on bypassLZ / zero-fee network
        vm.prank(alice);
        minter.depositZap{value: 1 ether}(NETWORK_ID, aliceTokenId, 1 ether, DEFAULT_CAW_PER_ETH, MAINNET_LZ_ID, 0);

        assertEq(cawProfileLedger.cawBalanceOf(aliceTokenId), DEFAULT_CAW_PER_ETH);
    }

    function test_swapEthEqualsMsgValue_revertsOnNonMainnetLzFeeShortfall() public {
        // Non-mainnetLzId requires LZ messaging fee; forwarding 0 residual ETH must revert
        vm.prank(alice);
        vm.expectRevert();
        minter.depositZap{value: 1 ether}(NETWORK_ID, aliceTokenId, 1 ether, DEFAULT_CAW_PER_ETH, REMOTE_LZ_ID, 0);
    }

    function test_minCawOutSlippageRevert_preservesCallerEth() public {
        uint256 ethBefore = alice.balance;
        uint256 impossibleMinOut = DEFAULT_CAW_PER_ETH + 1;

        vm.prank(alice);
        vm.expectRevert(MockZapSwapRouter.InsufficientOutputAmount.selector);
        minter.depositZap{value: 1 ether}(NETWORK_ID, aliceTokenId, 1 ether, impossibleMinOut, MAINNET_LZ_ID, 0);

        assertEq(alice.balance, ethBefore, "caller ETH must be untouched on slippage revert");
    }

    function test_mintAndDepositZap_revertsWhenSwapOutputBelowBurnCost() public {
        // Burn cost for 8+ char username is 1,000,000 CAW; set output to 500,000 CAW
        router.setCawPerEth(500_000 ether);

        vm.prank(bob);
        vm.expectRevert("Swap output < burn cost");
        minter.mintAndDepositZap{value: 1 ether}(NETWORK_ID, "bobuser01", 1 ether, 500_000 ether, MAINNET_LZ_ID, 0);
    }

    function test_mintAndDepositAndQuickSignZap_revertsWhenSwapOutputBelowBurnCost() public {
        router.setCawPerEth(500_000 ether);
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.prank(bob);
        vm.expectRevert("Swap output < burn cost");
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, "bobuser01", 1 ether, 500_000 ether, sessionKey, expiry, 100_000, 10, MAINNET_LZ_ID, 0
        );
    }

    // =========================================================================
    // Commit 2: Burn/deposit split & L1/L2 accounting tests
    // =========================================================================

    function test_depositZap_fullSwapOutputAccountingAndNoMinterResidue() public {
        uint256 swapEth = 1 ether;
        uint256 extraEth = 0.05 ether; // unused on bypassLZ; swept back to caller
        uint256 expectedCaw = DEFAULT_CAW_PER_ETH;

        uint256 l1TotalBefore = cawProfile.totalCaw();
        uint256 l2TotalBefore = cawProfileLedger.totalCaw();
        uint256 vaultBefore = cawToken.balanceOf(address(cawProfile));
        uint256 aliceBalBefore = cawProfileLedger.cawBalanceOf(aliceTokenId);

        vm.prank(alice);
        minter.depositZap{value: swapEth + extraEth}(
            NETWORK_ID, aliceTokenId, swapEth, expectedCaw, MAINNET_LZ_ID, 0
        );

        assertEq(cawProfile.totalCaw(), l1TotalBefore + expectedCaw, "L1 totalCaw mismatch");
        assertEq(cawProfileLedger.totalCaw(), l2TotalBefore + expectedCaw, "L2 totalCaw mismatch");
        assertEq(cawProfileLedger.cawBalanceOf(aliceTokenId), aliceBalBefore + expectedCaw, "L2 token balance mismatch");
        assertEq(cawToken.balanceOf(address(cawProfile)), vaultBefore + expectedCaw, "L1 vault CAW balance mismatch");
        assertEq(cawToken.balanceOf(address(minter)), 0, "Minter must hold 0 CAW residue");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH residue");
    }

    function test_mintAndDepositZap_exactBurnCostZeroDeposit() public {
        string memory username = "exactburn1";
        uint256 burnAmount = minter.costOfName(username); // 1,000,000 ether
        router.setCawPerEth(burnAmount); // 1 ETH -> exact burnAmount, depositAmount == 0

        uint256 burnAddrBefore = cawToken.balanceOf(BURN_ADDRESS);
        uint256 l1TotalBefore = cawProfile.totalCaw();
        uint256 l2TotalBefore = cawProfileLedger.totalCaw();

        vm.prank(bob);
        minter.mintAndDepositZap{value: 1 ether}(
            NETWORK_ID, username, 1 ether, burnAmount, MAINNET_LZ_ID, 0
        );

        uint32 newId = minter.idByUsername(username);
        assertTrue(newId != 0, "newId must be assigned");
        assertEq(cawToken.balanceOf(BURN_ADDRESS), burnAddrBefore + burnAmount, "exact burnAmount must reach burn address");
        assertEq(cawProfile.ownerOf(newId), bob, "L1 NFT owner must be bob");
        assertEq(cawProfileLedger.ownerOf(newId), bob, "L2 ledger owner must be bob");
        assertEq(cawProfileLedger.cawBalanceOf(newId), 0, "L2 balance must be 0 when depositAmount == 0");
        assertEq(cawProfile.totalCaw(), l1TotalBefore, "L1 totalCaw unchanged for 0 deposit");
        assertEq(cawProfileLedger.totalCaw(), l2TotalBefore, "L2 totalCaw unchanged for 0 deposit");
        assertEq(cawToken.balanceOf(address(minter)), 0, "Minter must hold 0 CAW residue");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH residue");
    }

    function test_mintAndDepositZap_burnAndDepositSplitAccounting() public {
        string memory username = "bobsplits";
        uint256 burnAmount = minter.costOfName(username); // 1,000,000 ether
        uint256 cawReceived = DEFAULT_CAW_PER_ETH;        // 2,000,000 ether
        uint256 expectedDeposit = cawReceived - burnAmount;

        uint256 burnAddrBefore = cawToken.balanceOf(BURN_ADDRESS);
        uint256 l1TotalBefore = cawProfile.totalCaw();
        uint256 l2TotalBefore = cawProfileLedger.totalCaw();
        uint256 peerDepBefore = cawProfile.cawDepositedByPeer(MAINNET_LZ_ID);

        vm.prank(bob);
        minter.mintAndDepositZap{value: 1 ether}(
            NETWORK_ID, username, 1 ether, cawReceived, MAINNET_LZ_ID, 0
        );

        uint32 newId = minter.idByUsername(username);
        assertTrue(newId != 0, "newId must be assigned");
        assertEq(cawProfile.ownerOf(newId), bob, "L1 NFT owner must be bob");
        assertEq(cawProfileLedger.ownerOf(newId), bob, "L2 ledger owner must be bob");
        assertEq(cawToken.balanceOf(BURN_ADDRESS), burnAddrBefore + burnAmount, "burnAmount mismatch");
        assertEq(cawProfile.totalCaw(), l1TotalBefore + expectedDeposit, "L1 totalCaw mismatch");
        assertEq(cawProfileLedger.totalCaw(), l2TotalBefore + expectedDeposit, "L2 totalCaw mismatch");
        assertEq(cawProfileLedger.cawBalanceOf(newId), expectedDeposit, "L2 newId balance mismatch");
        assertEq(cawProfile.cawDepositedByPeer(MAINNET_LZ_ID), peerDepBefore + expectedDeposit, "cawDepositedByPeer mismatch");
        assertEq(cawToken.balanceOf(address(cawProfile)), l1TotalBefore + expectedDeposit, "vault CAW balance mismatch");
        assertEq(cawToken.balanceOf(address(minter)), 0, "Minter must hold 0 CAW residue");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH residue");
    }

    // =========================================================================
    // Commit 3: Pre-swap validation ordering & QuickSign session tests
    // =========================================================================

    function test_preSwapOrdering_takenUsernameRevertsBeforeRouterCall() public {
        router.setFailOnCall(true);
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.startPrank(bob);

        vm.expectRevert("Username has already been taken");
        minter.mintAndDepositZap{value: 1 ether}(
            NETWORK_ID, "aliceuser", 1 ether, 0, MAINNET_LZ_ID, 0
        );

        vm.expectRevert("Username has already been taken");
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, "aliceuser", 1 ether, 0, sessionKey, expiry, 100_000, 10, MAINNET_LZ_ID, 0
        );

        vm.stopPrank();
        assertEq(router.swapCallCount(), 0, "router must never be called");
    }

    function test_preSwapOrdering_invalidUsernameRevertsBeforeRouterCall() public {
        router.setFailOnCall(true);
        uint64 expiry = uint64(block.timestamp + 1 days);
        string[3] memory badNames = ["BadName", "bad_name!", ""];

        vm.startPrank(bob);
        for (uint256 i = 0; i < badNames.length; i++) {
            vm.expectRevert("Username must only consist of 1-255 lowercase letters and numbers");
            minter.mintAndDepositZap{value: 1 ether}(
                NETWORK_ID, badNames[i], 1 ether, 0, MAINNET_LZ_ID, 0
            );

            vm.expectRevert("Username must only consist of 1-255 lowercase letters and numbers");
            minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
                NETWORK_ID, badNames[i], 1 ether, 0, sessionKey, expiry, 100_000, 10, MAINNET_LZ_ID, 0
            );
        }
        vm.stopPrank();
        assertEq(router.swapCallCount(), 0, "router must never be called");
    }

    function test_preSwapOrdering_zeroSessionKeyRevertsBeforeRouterCall() public {
        router.setFailOnCall(true);
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.prank(bob);
        vm.expectRevert("Zero session key");
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, "bobqs0001", 1 ether, 0, address(0), expiry, 100_000, 10, MAINNET_LZ_ID, 0
        );

        assertEq(router.swapCallCount(), 0, "router must never be called");
    }

    function test_preSwapOrdering_zeroSwapAmountRevertsBeforeRouterCall() public {
        router.setFailOnCall(true);
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.startPrank(alice);
        vm.expectRevert("Bad swap amount");
        minter.depositZap{value: 1 ether}(NETWORK_ID, aliceTokenId, 0, 0, MAINNET_LZ_ID, 0);
        vm.stopPrank();

        vm.startPrank(bob);
        vm.expectRevert("Bad swap amount");
        minter.mintAndDepositZap{value: 1 ether}(NETWORK_ID, "bobqs0002", 0, 0, MAINNET_LZ_ID, 0);

        vm.expectRevert("Bad swap amount");
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, "bobqs0002", 0, 0, sessionKey, expiry, 100_000, 10, MAINNET_LZ_ID, 0
        );
        vm.stopPrank();

        assertEq(router.swapCallCount(), 0, "router must never be called");
    }

    function test_mintAndDepositAndQuickSignZap_splitsAndRegistersSession() public {
        string memory username = "bobqsfull";
        uint256 burnAmount = minter.costOfName(username); // 1,000,000 ether
        uint256 cawReceived = DEFAULT_CAW_PER_ETH;        // 2,000,000 ether
        uint256 expectedDeposit = cawReceived - burnAmount;

        uint64  expiry = uint64(block.timestamp + 7 days);
        uint256 spendLimit = 500_000;
        uint64  perActionTipRate = 25;

        uint256 burnAddrBefore = cawToken.balanceOf(BURN_ADDRESS);

        vm.prank(bob);
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, username, 1 ether, cawReceived,
            sessionKey, expiry, spendLimit, perActionTipRate,
            MAINNET_LZ_ID, 0
        );

        uint32 newId = minter.idByUsername(username);
        assertTrue(newId != 0, "newId must be assigned");
        assertEq(cawProfile.ownerOf(newId), bob, "L1 NFT owner must be bob");
        assertEq(cawProfileLedger.ownerOf(newId), bob, "L2 ledger owner must be bob");
        assertEq(cawToken.balanceOf(BURN_ADDRESS), burnAddrBefore + burnAmount, "burnAmount mismatch");
        assertEq(cawProfileLedger.cawBalanceOf(newId), expectedDeposit, "deposit balance mismatch");
        assertEq(cawToken.balanceOf(address(minter)), 0, "Minter must hold 0 CAW residue");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH residue");

        CawProfileLedger.StoredSession memory s = cawProfileLedger.validSession(bob, sessionKey);
        assertEq(s.expiry, expiry, "session expiry mismatch");
        assertEq(s.spendLimit, spendLimit, "session spendLimit mismatch");
        assertEq(s.perActionTipRate, perActionTipRate, "session perActionTipRate mismatch");
        assertEq(s.scopeBitmap, 0xBF, "session scopeBitmap must be 0xBF (WITHDRAW disallowed)");
    }

    function test_mintAndDepositAndQuickSignZap_exactBurnZeroDepositRegistersSession() public {
        string memory username = "bobqszero";
        uint256 burnAmount = minter.costOfName(username); // 1,000,000 ether
        router.setCawPerEth(burnAmount); // depositAmount == 0

        address sessionKey2 = makeAddr("sessionKey2");
        uint64  expiry = uint64(block.timestamp + 3 days);
        uint256 spendLimit = 250_000;
        uint64  perActionTipRate = 5;

        uint256 burnAddrBefore = cawToken.balanceOf(BURN_ADDRESS);

        vm.prank(bob);
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, username, 1 ether, burnAmount,
            sessionKey2, expiry, spendLimit, perActionTipRate,
            MAINNET_LZ_ID, 0
        );

        uint32 newId = minter.idByUsername(username);
        assertTrue(newId != 0, "newId must be assigned");
        assertEq(cawProfile.ownerOf(newId), bob, "L1 NFT owner must be bob");
        assertEq(cawProfileLedger.ownerOf(newId), bob, "L2 ledger owner must be bob");
        assertEq(cawToken.balanceOf(BURN_ADDRESS), burnAddrBefore + burnAmount, "burnAmount mismatch");
        assertEq(cawProfileLedger.cawBalanceOf(newId), 0, "deposit balance must be 0");
        assertEq(cawToken.balanceOf(address(minter)), 0, "Minter must hold 0 CAW residue");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH residue");

        CawProfileLedger.StoredSession memory s = cawProfileLedger.validSession(bob, sessionKey2);
        assertEq(s.expiry, expiry, "session expiry mismatch");
        assertEq(s.spendLimit, spendLimit, "session spendLimit mismatch");
        assertEq(s.perActionTipRate, perActionTipRate, "session perActionTipRate mismatch");
        assertEq(s.scopeBitmap, 0xBF, "session scopeBitmap must be 0xBF (WITHDRAW disallowed)");
    }

    function test_depositZap_splitsEthBetweenRouterAndCallerRefundOnBypassLz() public {
        uint256 swapEth = 1 ether;
        uint256 totalMsgValue = 1.3 ether;

        uint256 routerEthBefore = address(router).balance;
        uint256 aliceEthBefore = alice.balance;

        // EOA direct call: msg.sender == tx.origin == alice
        vm.prank(alice, alice);
        minter.depositZap{value: totalMsgValue}(
            NETWORK_ID, aliceTokenId, swapEth, DEFAULT_CAW_PER_ETH, MAINNET_LZ_ID, 0
        );

        assertEq(address(router).balance, routerEthBefore + swapEth, "router must receive exact swapEthAmount");
        assertEq(aliceEthBefore - alice.balance, swapEth, "caller ETH decrease must equal swapEthAmount");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH");
        assertEq(address(cawProfile).balance, 0, "CawProfile must hold 0 ETH");
    }

    function test_mintAndDepositZap_splitsEthBetweenRouterAndCallerRefundOnBypassLz() public {
        uint256 swapEth = 1 ether;
        uint256 totalMsgValue = 1.3 ether;

        uint256 routerEthBefore = address(router).balance;
        uint256 bobEthBefore = bob.balance;

        // EOA direct call: msg.sender == tx.origin == bob
        vm.prank(bob, bob);
        minter.mintAndDepositZap{value: totalMsgValue}(
            NETWORK_ID, "bobethsplit1", swapEth, DEFAULT_CAW_PER_ETH, MAINNET_LZ_ID, 0
        );

        assertEq(address(router).balance, routerEthBefore + swapEth, "router must receive exact swapEthAmount");
        assertEq(bobEthBefore - bob.balance, swapEth, "caller ETH decrease must equal swapEthAmount");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH");
        assertEq(address(cawProfile).balance, 0, "CawProfile must hold 0 ETH");
        assertEq(cawToken.balanceOf(address(minter)), 0, "Minter must hold 0 CAW residue");
    }

    function test_mintAndDepositAndQuickSignZap_splitsEthBetweenRouterAndCallerRefundOnBypassLz() public {
        uint256 swapEth = 1 ether;
        uint256 totalMsgValue = 1.3 ether;
        uint64  expiry = uint64(block.timestamp + 7 days);

        uint256 routerEthBefore = address(router).balance;
        uint256 bobEthBefore = bob.balance;

        // EOA direct call: msg.sender == tx.origin == bob
        vm.prank(bob, bob);
        minter.mintAndDepositAndQuickSignZap{value: totalMsgValue}(
            NETWORK_ID, "bobethsplit2", swapEth, DEFAULT_CAW_PER_ETH,
            sessionKey, expiry, 100_000, 10, MAINNET_LZ_ID, 0
        );

        assertEq(address(router).balance, routerEthBefore + swapEth, "router must receive exact swapEthAmount");
        assertEq(bobEthBefore - bob.balance, swapEth, "caller ETH decrease must equal swapEthAmount");
        assertEq(address(minter).balance, 0, "Minter must hold 0 ETH");
        assertEq(address(cawProfile).balance, 0, "CawProfile must hold 0 ETH");
        assertEq(cawToken.balanceOf(address(minter)), 0, "Minter must hold 0 CAW residue");
    }
}
