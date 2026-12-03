// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/CawProfile.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

contract MinimalLedgerMockForFeeReentrancy {
    mapping(uint32 => mapping(uint32 => uint256)) public balanceOf;
    function deposit(uint32 cawNetworkId, uint32 tokenId, uint256 amount, address) external {
        balanceOf[cawNetworkId][tokenId] += amount;
    }
    function allowFreeAuth(uint32, uint32) external {}
    function setNetworkTipTarget(uint32, uint256) external {}
}

contract ReentrantFeeBypassAttacker {
    CawProfile public profile;
    MintableCaw public caw;
    uint32 public networkId;
    uint32 public tokenId;
    uint32 public lzDestId;
    uint256 public attackAmount;
    bool public attempted;
    bool public bypassSucceeded;

    constructor(CawProfile _profile, MintableCaw _caw) {
        profile = _profile;
        caw = _caw;
    }

    function arm(uint32 _networkId, uint32 _tokenId, uint32 _lzDestId, uint256 _attackAmount) external {
        networkId = _networkId;
        tokenId = _tokenId;
        lzDestId = _lzDestId;
        attackAmount = _attackAmount;
        attempted = false;
        bypassSucceeded = false;
        caw.approve(address(profile), _attackAmount);
    }

    receive() external payable {
        if (!attempted) {
            attempted = true;
            // Attempt to re-enter depositFor with value = 0 during the LZ ETH refund
            try profile.depositFor{value: 0}(networkId, tokenId, attackAmount, lzDestId, 0) {
                bypassSucceeded = true;
            } catch {
                bypassSucceeded = false;
            }
        }
    }
}

contract DepositFeeExemptReentrancyTest is Test {
    CawNetworkManager nm;
    CawProfile profile;
    MinimalLedgerMockForFeeReentrancy ledger;
    MintableCaw caw;
    MockLayerZeroEndpoint lzEp;
    ReentrantFeeBypassAttacker attacker;

    address buyAndBurn = makeAddr("buyAndBurn");
    address feeAddr = makeAddr("feeAddr");
    address minter = makeAddr("minter");
    address pathwayExpander = makeAddr("pathwayExpander");
    uint32 constant LZ_EID = 40245;
    uint256 constant DEPOSIT_FEE = 0.01 ether;

    function setUp() public {
        caw = new MintableCaw();
        lzEp = new MockLayerZeroEndpoint(LZ_EID);
        nm = new CawNetworkManager(buyAndBurn);
        nm.createNetwork("Net", feeAddr, LZ_EID, DEPOSIT_FEE, DEPOSIT_FEE, 0, 0, 0);
        nm.setMinter(minter);

        ledger = new MinimalLedgerMockForFeeReentrancy();
        profile = new CawProfile(
            address(caw),
            address(0),
            buyAndBurn,
            address(nm),
            address(lzEp),
            LZ_EID,
            address(0),
            address(ledger),
            pathwayExpander,
            minter
        );
        nm.setCawProfile(address(profile));

        attacker = new ReentrantFeeBypassAttacker(profile, caw);

        // Mint tokenId 1 to attacker via minter
        caw.mint(address(attacker), 500 ether);
        vm.prank(minter);
        profile.mint(1, address(attacker), "attackername", 1, 0);
        assertEq(profile.ownerOf(1), address(attacker));

        // Fund minter with CAW + ETH for sponsored deposit
        caw.mint(minter, 100 ether);
        vm.deal(minter, 1 ether);
        vm.prank(minter);
        caw.approve(address(profile), 100 ether);
    }

    function test_consumeDepositFeeAndAddress_onlyCawProfile() public {
        vm.prank(minter);
        nm.flagDepositFeeExempt(1);

        vm.prank(address(attacker));
        vm.expectRevert("Not CawProfile");
        nm.consumeDepositFeeAndAddress(1);

        // Flag remains intact after rejected non-CawProfile call
        (uint256 feeStillExempt, ) = nm.getDepositFeeAndAddress(1);
        assertEq(feeStillExempt, 0);
    }

    function test_reentrantDeposit_duringSponsoredMintAndDeposit_cannotReuseExemption() public {
        attacker.arm(1, 1, LZ_EID, 500 ether);

        vm.startPrank(minter);
        profile.setLzRefundTo(payable(address(attacker)));
        nm.flagDepositFeeExempt(1);
        // Sponsored mintAndDeposit with 1 wei excess ETH triggers _refundUnusedLzEth -> attacker.receive()
        // payFee(mintFee) charges DEPOSIT_FEE * 2 (feeAddress + buyAndBurn)
        profile.mintAndDeposit{value: DEPOSIT_FEE * 2 + 1}(
            1, address(attacker), "secondname", 2, 10 ether, LZ_EID, 0, "", 0, 0
        );
        nm.clearDepositFeeExempt();
        profile.setLzRefundTo(payable(address(0)));
        vm.stopPrank();

        assertTrue(attacker.attempted(), "Attacker callback ran during ETH refund");
        assertFalse(attacker.bypassSucceeded(), "Reentrant 0-fee deposit must fail");
        assertEq(ledger.balanceOf(1, 2), 10 ether);
        assertEq(ledger.balanceOf(1, 1), 0);
    }

    function test_reentrantDeposit_cannotReuseDepositFeeExemption() public {
        attacker.arm(1, 1, LZ_EID, 500 ether);

        vm.startPrank(minter);
        profile.setLzRefundTo(payable(address(attacker)));
        nm.flagDepositFeeExempt(1);
        // 1 wei overpaid LZ ETH triggers _refundUnusedLzEth -> attacker.receive()
        profile.depositFor{value: 1}(1, 1, 10 ether, LZ_EID, 0);
        nm.clearDepositFeeExempt();
        profile.setLzRefundTo(payable(address(0)));
        vm.stopPrank();

        assertTrue(attacker.attempted(), "Attacker callback ran during ETH refund");
        assertFalse(attacker.bypassSucceeded(), "Reentrant 0-fee deposit must fail");
        // Only the 10 ether sponsored deposit succeeded; 500 ether self-deposit was rejected
        assertEq(ledger.balanceOf(1, 1), 10 ether);
    }

    function test_sponsoredDeposit_stillExemptOnce_andFeeRestoredAfter() public {
        // Sponsored deposit succeeds with 0 deposit fee
        vm.startPrank(minter);
        nm.flagDepositFeeExempt(1);
        profile.depositFor{value: 0}(1, 1, 10 ether, LZ_EID, 0);
        vm.stopPrank();
        assertEq(ledger.balanceOf(1, 1), 10 ether);

        // Even before clearDepositFeeExempt is called, the flag is already consumed
        (uint256 feeAfter, ) = nm.getDepositFeeAndAddress(1);
        assertEq(feeAfter, DEPOSIT_FEE, "Exemption must be consumed on first use");
    }
}
