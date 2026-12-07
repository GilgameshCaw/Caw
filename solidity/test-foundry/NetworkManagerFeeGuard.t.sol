// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

// H-1 audit fix 2026-05-23: regression tests for the feeAddress != buyAndBurn
// guard in CawNetworkManager.createNetwork and CawNetworkManager.setFeeAddress.
//
// If feeAddress == buyAndBurn, payFee credits buyAndBurn twice per fee event
// and _withdrawFees underflows when subtracting protocolAmount from the already-
// zeroed slot — fees permanently locked.

import "forge-std/Test.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

contract NetworkManagerFeeGuardTest is Test {
    CawNetworkManager networkManager;

    address buyAndBurn;
    address feeAddr;
    uint32  constant STORAGE_EID = 2;

    function setUp() public {
        buyAndBurn = makeAddr("buyAndBurn");
        feeAddr    = makeAddr("feeAddr");
        networkManager = new CawNetworkManager(buyAndBurn);
    }

    // -------------------------------------------------------------------------
    // createNetwork guard
    // -------------------------------------------------------------------------

    function test_createNetwork_revertsWhenFeeAddressIsBuyAndBurn() public {
        vm.expectRevert("Fee address is buyAndBurn");
        networkManager.createNetwork("BadNet", buyAndBurn, STORAGE_EID, 0, 0, 0, 0, 5e11);
    }

    function test_createNetwork_succeedsWithLegitFeeAddress() public {
        networkManager.createNetwork("GoodNet", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        assertEq(networkManager.getNetwork(1).feeAddress, feeAddr);
    }

    // -------------------------------------------------------------------------
    // setFeeAddress guard
    // -------------------------------------------------------------------------

    function test_setFeeAddress_revertsWhenFeeAddressIsBuyAndBurn() public {
        networkManager.createNetwork("Net", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        vm.expectRevert("Fee address is buyAndBurn");
        networkManager.setFeeAddress(1, buyAndBurn);
    }

    function test_setFeeAddress_succeedsWithLegitFeeAddress() public {
        networkManager.createNetwork("Net", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        address newFee = makeAddr("newFee");
        networkManager.setFeeAddress(1, newFee);
        assertEq(networkManager.getNetwork(1).feeAddress, newFee);
    }

    // -------------------------------------------------------------------------
    // Finding #29: feeAddress cross-owner sharing & changeOwner guards
    // -------------------------------------------------------------------------

    function test_createNetwork_revertsWhenFeeAddressOwnedByAnother() public {
        address victimOwner = makeAddr("victimOwner");
        address attacker = makeAddr("attacker");

        vm.prank(victimOwner);
        networkManager.createNetwork("VictimNet", feeAddr, STORAGE_EID, 0, 0, 0, 0.05 ether, 5e11);

        assertEq(networkManager.feeAddressOwner(feeAddr), victimOwner);
        assertEq(networkManager.feeAddressCount(feeAddr), 1);

        vm.prank(attacker);
        vm.expectRevert("Fee address in use");
        networkManager.createNetwork("AttackerNet", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
    }

    function test_setFeeAddress_revertsWhenFeeAddressOwnedByAnother() public {
        address victimOwner = makeAddr("victimOwner");
        address attacker = makeAddr("attacker");
        address attackerFee = makeAddr("attackerFee");

        vm.prank(victimOwner);
        networkManager.createNetwork("VictimNet", feeAddr, STORAGE_EID, 0, 0, 0, 0.05 ether, 5e11);

        vm.startPrank(attacker);
        networkManager.createNetwork("AttackerNet", attackerFee, STORAGE_EID, 0, 0, 0, 0, 5e11);
        vm.expectRevert("Fee address in use");
        networkManager.setFeeAddress(2, feeAddr);
        vm.stopPrank();
    }

    function test_sameOwner_canShareFeeAddressAcrossNetworks() public {
        address owner = makeAddr("owner");

        vm.startPrank(owner);
        networkManager.createNetwork("Net1", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        networkManager.createNetwork("Net2", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        vm.stopPrank();

        assertEq(networkManager.feeAddressOwner(feeAddr), owner);
        assertEq(networkManager.feeAddressCount(feeAddr), 2);
    }

    function test_setFeeAddress_retainsOldAddressWhenCawProfileUnset_andReleasesAfterWiring() public {
        address ownerA = makeAddr("ownerA");
        address ownerB = makeAddr("ownerB");
        address newFee = makeAddr("newFee");

        vm.startPrank(ownerA);
        networkManager.createNetwork("NetA", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        networkManager.setFeeAddress(1, newFee);
        vm.stopPrank();

        // Fail-closed (F-1): with cawProfile == address(0), retiring feeAddr retains ownership
        assertEq(networkManager.feeAddressCount(feeAddr), 0);
        assertEq(networkManager.feeAddressOwner(feeAddr), ownerA);
        assertEq(networkManager.feeAddressCount(newFee), 1);
        assertEq(networkManager.feeAddressOwner(newFee), ownerA);

        vm.prank(ownerB);
        vm.expectRevert("Fee address in use");
        networkManager.createNetwork("NetB", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);

        vm.expectRevert("Fee address in use or has accrued fees");
        networkManager.releaseUnusedFeeAddress(feeAddr);

        // Once a real CawProfile (with 0 accruedFees) is wired, releaseUnusedFeeAddress succeeds
        MintableCaw cawToken = new MintableCaw();
        StubURI_FG uriGen = new StubURI_FG();
        MockLayerZeroEndpoint lzL1 = new MockLayerZeroEndpoint(1);
        MockLayerZeroEndpoint lzL2 = new MockLayerZeroEndpoint(STORAGE_EID);
        uint64 nonce = vm.getNonce(address(this));
        address predictedLedger = vm.computeCreateAddress(address(this), nonce);
        address predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);
        CawProfileLedger ledger = new CawProfileLedger(
            1, address(lzL2), address(0), predictedProfile, address(0xdead), address(0xcafe), true, address(this)
        );
        require(address(ledger) == predictedLedger, "ledger mismatch");
        CawProfile realProfile = new CawProfile(
            address(cawToken), address(uriGen), buyAndBurn, address(networkManager),
            address(lzL1), 1, address(0), address(ledger), address(this), address(this)
        );
        require(address(realProfile) == predictedProfile, "profile mismatch");
        networkManager.setCawProfile(address(realProfile));

        assertEq(realProfile.accruedFees(feeAddr), 0);
        networkManager.releaseUnusedFeeAddress(feeAddr);
        assertEq(networkManager.feeAddressOwner(feeAddr), address(0));

        // Another owner can now claim the released feeAddr (use L1_EID=1 matching realProfile's mainnetLzId)
        vm.prank(ownerB);
        networkManager.createNetwork("NetB", feeAddr, 1, 0, 0, 0, 0, 5e11);
        assertEq(networkManager.feeAddressOwner(feeAddr), ownerB);
        assertEq(networkManager.feeAddressCount(feeAddr), 1);
    }

    function test_setFeeAddress_retainsOldAddressWhenCawProfileIsEOA() public {
        address eoaProfile = makeAddr("eoaProfile");
        assertEq(eoaProfile.code.length, 0);

        address ownerA = makeAddr("ownerA");
        address ownerB = makeAddr("ownerB");
        address newFee = makeAddr("newFee");

        vm.prank(ownerA);
        networkManager.createNetwork("NetA", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);

        // Miswire cawProfile to a codeless EOA after network creation
        networkManager.setCawProfile(eoaProfile);

        // Fail-closed (F-3): setFeeAddress does not revert even when cawProfile is a codeless EOA
        vm.prank(ownerA);
        networkManager.setFeeAddress(1, newFee);

        assertEq(networkManager.getNetwork(1).feeAddress, newFee);
        assertEq(networkManager.feeAddressCount(feeAddr), 0);
        assertEq(networkManager.feeAddressOwner(feeAddr), ownerA);
        assertEq(networkManager.feeAddressCount(newFee), 1);
        assertEq(networkManager.feeAddressOwner(newFee), ownerA);

        vm.expectRevert("Fee address in use or has accrued fees");
        networkManager.releaseUnusedFeeAddress(feeAddr);

        vm.prank(ownerB);
        vm.expectRevert("Fee address in use");
        networkManager.createNetwork("NetB", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
    }

    function test_setFeeAddress_selfAssignmentIsNoOp() public {
        address owner = makeAddr("owner");
        vm.startPrank(owner);
        networkManager.createNetwork("Net1", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        assertEq(networkManager.feeAddressCount(feeAddr), 1);

        networkManager.setFeeAddress(1, feeAddr);
        vm.stopPrank();

        assertEq(networkManager.getNetwork(1).feeAddress, feeAddr);
        assertEq(networkManager.feeAddressOwner(feeAddr), owner);
        assertEq(networkManager.feeAddressCount(feeAddr), 1);
    }

    function test_changeOwner_updatesFeeAddressOwnerWhenUnshared() public {
        address oldOwner = makeAddr("oldOwner");
        address newOwner = makeAddr("newOwner");

        vm.prank(oldOwner);
        networkManager.createNetwork("Net1", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);

        vm.prank(oldOwner);
        networkManager.changeOwner(1, newOwner);

        assertEq(networkManager.getNetwork(1).ownerAddress, newOwner);
        assertEq(networkManager.feeAddressOwner(feeAddr), newOwner);
        assertEq(networkManager.feeAddressCount(feeAddr), 1);

        // Old owner can no longer reuse feeAddr
        vm.prank(oldOwner);
        vm.expectRevert("Fee address in use");
        networkManager.createNetwork("OldOwnerReuse", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);

        // New owner can share feeAddr on another network
        vm.prank(newOwner);
        networkManager.createNetwork("NewOwnerNet2", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        assertEq(networkManager.feeAddressCount(feeAddr), 2);
    }

    function test_changeOwner_revertsWhenFeeAddressShared_succeedsAfterDecoupling() public {
        address owner = makeAddr("owner");
        address newOwner = makeAddr("newOwner");
        address altFee = makeAddr("altFee");

        vm.startPrank(owner);
        networkManager.createNetwork("Net1", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        networkManager.createNetwork("Net2", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);

        vm.expectRevert("Shared fee address");
        networkManager.changeOwner(1, newOwner);

        // Decouple Net2 to a different feeAddress, then changeOwner on Net1 succeeds
        networkManager.setFeeAddress(2, altFee);
        assertEq(networkManager.feeAddressCount(feeAddr), 1);

        networkManager.changeOwner(1, newOwner);
        vm.stopPrank();

        assertEq(networkManager.getNetwork(1).ownerAddress, newOwner);
        assertEq(networkManager.feeAddressOwner(feeAddr), newOwner);
        assertEq(networkManager.feeAddressOwner(altFee), owner);
    }

    function test_setFeeAddress_failClosedWhenAccruedFeesReverts() public {
        RevertingAccruedFeesProfile_FG revertingProfile = new RevertingAccruedFeesProfile_FG();
        networkManager.setCawProfile(address(revertingProfile));

        address ownerA = makeAddr("ownerA");
        address attacker = makeAddr("attacker");
        address newFee = makeAddr("newFee");

        vm.startPrank(ownerA);
        networkManager.createNetwork("NetA", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);
        networkManager.setFeeAddress(1, newFee);
        vm.stopPrank();

        // Fail-closed: feeAddressCount is 0, but feeAddressOwner stays bound to ownerA
        assertEq(networkManager.feeAddressCount(feeAddr), 0);
        assertEq(networkManager.feeAddressOwner(feeAddr), ownerA);

        vm.prank(attacker);
        vm.expectRevert("Fee address in use");
        networkManager.createNetwork("AttackerNet", feeAddr, STORAGE_EID, 0, 0, 0, 0, 5e11);

        vm.expectRevert("Fee address in use or has accrued fees");
        networkManager.releaseUnusedFeeAddress(feeAddr);
    }
}

contract RevertingAccruedFeesProfile_FG {
    function broadcastTipTarget(uint32, uint32, uint256) external payable {}
    function accruedFees(address) external pure returns (uint256) {
        revert("accruedFees unavailable");
    }
}

contract RecordingBuyAndBurn_FG {
    uint256 public callCount;

    receive() external payable {}
    function swapAndSplit(uint256, address) external payable returns (uint256) {
        callCount++;
        return 1;
    }
}

contract StubURI_FG {
    function generate(string memory) external pure returns (string memory) { return ""; }
}

contract NetworkManagerFeeGuardIntegrationTest is Test {
    uint32 constant L1_EID = 1;
    uint32 constant L2_EID = 2;

    CawNetworkManager networkManager;
    CawProfile cawProfile;
    RecordingBuyAndBurn_FG buyAndBurn;

    function setUp() public {
        MintableCaw cawToken = new MintableCaw();
        buyAndBurn = new RecordingBuyAndBurn_FG();
        StubURI_FG uriGen = new StubURI_FG();
        MockLayerZeroEndpoint lzL1 = new MockLayerZeroEndpoint(L1_EID);
        MockLayerZeroEndpoint lzL2 = new MockLayerZeroEndpoint(L2_EID);
        networkManager = new CawNetworkManager(address(buyAndBurn));

        uint64 nonce = vm.getNonce(address(this));
        address predictedLedger = vm.computeCreateAddress(address(this), nonce);
        address predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);

        CawProfileLedger ledger = new CawProfileLedger(
            L1_EID,
            address(lzL2),
            address(0),
            predictedProfile,
            address(0xdead),
            address(0xcafe),
            true,
            address(this)
        );
        require(address(ledger) == predictedLedger, "ledger mismatch");

        cawProfile = new CawProfile(
            address(cawToken),
            address(uriGen),
            address(buyAndBurn),
            address(networkManager),
            address(lzL1),
            L1_EID,
            address(0),
            address(ledger),
            address(this),
            address(this)
        );
        require(address(cawProfile) == predictedProfile, "profile mismatch");
        networkManager.setCawProfile(address(cawProfile));
    }

    function test_integration_setFeeAddress_releasesWhenZeroAccruedFees() public {
        address ownerA = makeAddr("ownerA");
        address ownerB = makeAddr("ownerB");
        address feeA = makeAddr("feeA");
        address feeA2 = makeAddr("feeA2");

        vm.startPrank(ownerA);
        networkManager.createNetwork("NetA", feeA, L1_EID, 0, 0, 0, 0, 5e11);
        assertEq(cawProfile.accruedFees(feeA), 0);
        networkManager.setFeeAddress(1, feeA2);
        vm.stopPrank();

        assertEq(networkManager.feeAddressCount(feeA), 0);
        assertEq(networkManager.feeAddressOwner(feeA), address(0));

        vm.prank(ownerB);
        networkManager.createNetwork("NetB", feeA, L1_EID, 0, 0, 0, 0, 5e11);
        assertEq(networkManager.feeAddressOwner(feeA), ownerB);
        assertEq(networkManager.feeAddressCount(feeA), 1);
    }

    function test_integration_attackerCannotDrainActiveOrRetiredAccruedFees_andReleaseAfterWithdraw() public {
        address victimOwner = makeAddr("victimOwner");
        address victimFeeAddr = makeAddr("victimFeeAddr");
        address victimNewFee = makeAddr("victimNewFee");
        address attacker = makeAddr("attacker");
        address attackerFee = makeAddr("attackerFee");

        // Victim creates network with 0.05 ETH mint fee and accrues fees in CawProfile
        vm.prank(victimOwner);
        networkManager.createNetwork("VictimNet", victimFeeAddr, L1_EID, 0, 0, 0, 0.05 ether, 5e11);

        vm.deal(address(this), 1 ether);
        cawProfile.mint{value: 0.1 ether}(1, address(this), "alice", 1, 0);

        assertEq(cawProfile.accruedFees(victimFeeAddr), 0.05 ether);
        assertEq(cawProfile.accruedFees(address(buyAndBurn)), 0.05 ether);

        // (a) Attacker cannot create a dummy network pointing to active victimFeeAddr
        vm.prank(attacker);
        vm.expectRevert("Fee address in use");
        networkManager.createNetwork("AttackerNet", victimFeeAddr, L1_EID, 0, 0, 0, 0, 5e11);

        // (b) Victim rotates feeAddress while accruedFees[victimFeeAddr] is still unwithdrawn
        vm.prank(victimOwner);
        networkManager.setFeeAddress(1, victimNewFee);
        assertEq(networkManager.feeAddressCount(victimFeeAddr), 0);
        assertEq(networkManager.feeAddressOwner(victimFeeAddr), victimOwner);

        // releaseUnusedFeeAddress must reject while accruedFees > 0
        vm.expectRevert("Fee address in use or has accrued fees");
        networkManager.releaseUnusedFeeAddress(victimFeeAddr);

        // Attacker still cannot claim the retired victimFeeAddr via createNetwork or setFeeAddress
        vm.startPrank(attacker);
        vm.expectRevert("Fee address in use");
        networkManager.createNetwork("AttackerNet", victimFeeAddr, L1_EID, 0, 0, 0, 0, 5e11);

        networkManager.createNetwork("AttackerNet", attackerFee, L1_EID, 0, 0, 0, 0, 5e11);
        vm.expectRevert("Fee address in use");
        networkManager.setFeeAddress(2, victimFeeAddr);

        // Calling withdrawFeesFor on attacker's own network cannot touch victimFeeAddr's fees
        vm.expectRevert(CawProfile.NoFees.selector);
        cawProfile.withdrawFeesFor(2, 0);
        vm.stopPrank();

        // Both victim and protocol accrued fees remain intact; BuyAndBurn was never invoked
        assertEq(buyAndBurn.callCount(), 0);
        assertEq(cawProfile.accruedFees(victimFeeAddr), 0.05 ether);
        assertEq(cawProfile.accruedFees(address(buyAndBurn)), 0.05 ether);

        // (c) Once victimFeeAddr withdraws its accrued fees to 0, releaseUnusedFeeAddress succeeds
        vm.prank(victimFeeAddr);
        cawProfile.withdrawFees(0);
        assertEq(cawProfile.accruedFees(victimFeeAddr), 0);
        assertEq(buyAndBurn.callCount(), 1);

        networkManager.releaseUnusedFeeAddress(victimFeeAddr);
        assertEq(networkManager.feeAddressOwner(victimFeeAddr), address(0));

        // Another owner can now register the released address
        vm.prank(attacker);
        networkManager.createNetwork("ReuseAfterWithdraw", victimFeeAddr, L1_EID, 0, 0, 0, 0, 5e11);
        assertEq(networkManager.feeAddressOwner(victimFeeAddr), attacker);
        assertEq(networkManager.feeAddressCount(victimFeeAddr), 1);
    }
}
