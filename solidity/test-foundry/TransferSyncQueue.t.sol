// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfile.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/CawProfileQuoter.sol";
import "../contracts/CawProfileMarketplace.sol";
import "../contracts/MintableCaw.sol";
import "../contracts/CawNetworkManager.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

contract StubBuyAndBurn_TSQ {
    receive() external payable {}
    function swapAndSplit(uint256, address) external payable returns (uint256) { return 0; }
}

contract StubURI_TSQ {
    function generate(string memory) external pure returns (string memory) { return ""; }
}

contract TransferSyncQueueTest is Test {
    uint32 constant L1_EID = 1;
    uint32 constant L2_EID = 2;

    CawNetworkManager nm;
    CawProfileLedger ledger;
    CawProfile profile;
    CawProfileQuoter quoter;
    MockLayerZeroEndpoint ep2;

    function setUp() public {
        MintableCaw cawToken = new MintableCaw();
        StubBuyAndBurn_TSQ bnb = new StubBuyAndBurn_TSQ();
        StubURI_TSQ uriGen = new StubURI_TSQ();
        MockLayerZeroEndpoint ep1 = new MockLayerZeroEndpoint(L1_EID);
        ep2 = new MockLayerZeroEndpoint(L2_EID);
        nm = new CawNetworkManager(address(bnb));

        uint64 nonce = vm.getNonce(address(this));
        address predictedLedger = vm.computeCreateAddress(address(this), nonce);
        address predictedProfile = vm.computeCreateAddress(address(this), nonce + 1);

        ledger = new CawProfileLedger(
            L1_EID,
            address(ep2),
            address(0),
            predictedProfile,
            address(0xdead),
            address(0xcafe),
            false,
            address(this)
        );
        require(address(ledger) == predictedLedger, "ledger mismatch");

        profile = new CawProfile(
            address(cawToken),
            address(uriGen),
            address(bnb),
            address(nm),
            address(ep1),
            L1_EID,
            address(0),
            address(ledger),
            address(this),
            address(this)
        );
        require(address(profile) == predictedProfile, "profile mismatch");

        ep1.setDestLzEndpoint(address(ledger), address(ep2));
        ep2.setDestLzEndpoint(address(profile), address(ep1));
        profile.setPeer(L2_EID, bytes32(uint256(uint160(address(ledger)))));

        nm.createNetwork("CrossNet", makeAddr("fee"), L2_EID, 0, 0, 0, 0, 5e11);
        quoter = new CawProfileQuoter(address(profile));
        vm.deal(address(this), 200 ether);
    }

    function _pendingCount(uint32 eid) internal view returns (uint256) {
        (uint32[] memory tids, , ) = profile.pendingTransferUpdates(eid, address(0), 0);
        return tids.length;
    }

    function _mintBatchAndEnqueue(uint32 count, uint32 startId, uint160 fromBase, uint160 toBase) internal {
        for (uint32 i = 0; i < count; i++) {
            uint32 tid = startId + i;
            address holder = address(fromBase + i);
            profile.mintAndAuth{value: 0.5 ether}(1, holder, string(abi.encodePacked("u", vm.toString(tid))), tid, L2_EID, 0, "");
        }
        vm.roll(block.number + 1);
        for (uint32 i = 0; i < count; i++) {
            uint32 tid = startId + i;
            address from = address(fromBase + i);
            address to = address(toBase + i);
            vm.prank(from);
            profile.transferFrom(from, to, tid);
        }
    }

    // 1. q = 0: empty queue normal transferAndSync
    function test_emptyQueue_q0_transferAndSyncUpdatesL2Owner() public {
        address seller = makeAddr("seller");
        address buyer = makeAddr("buyer");

        profile.mintAndAuth{value: 0.5 ether}(1, seller, "q0user", 1, L2_EID, 0, "");
        assertEq(_pendingCount(L2_EID), 0);

        vm.roll(block.number + 1);
        MessagingFee memory fee = quoter.syncTransferQuote(1, buyer, L2_EID, false);
        vm.deal(buyer, fee.nativeFee);
        vm.prank(seller);
        profile.setApprovalForAll(buyer, true);
        vm.prank(buyer);
        profile.transferAndSync{value: fee.nativeFee}(buyer, 1, L2_EID, 0);

        assertEq(_pendingCount(L2_EID), 0);
        assertEq(profile.ownerOf(1), buyer);
        assertEq(ledger.ownerOf(1), buyer);
    }

    // 2. q = 49: within 50 limit, no duplicate, exact match with syncTransferQuote (n = 50)
    function test_queue49_noDuplicate_andMatchesQuoter() public {
        address seller = makeAddr("seller");
        address buyer = makeAddr("buyer");

        profile.mintAndAuth{value: 0.5 ether}(1, seller, "q49sold", 50, L2_EID, 0, "");
        _mintBatchAndEnqueue(49, 1, 0x1000, 0x2000);
        assertEq(_pendingCount(L2_EID), 49);

        MessagingFee memory fee = quoter.syncTransferQuote(50, buyer, L2_EID, false);
        vm.deal(buyer, fee.nativeFee);
        vm.prank(seller);
        profile.setApprovalForAll(buyer, true);
        vm.prank(buyer);
        profile.transferAndSync{value: fee.nativeFee}(buyer, 50, L2_EID, 0);

        assertEq(_pendingCount(L2_EID), 0);
        assertEq(profile.ownerOf(50), buyer);
        assertEq(ledger.ownerOf(50), buyer);
        assertEq(ledger.ownerOf(1), address(uint160(0x2000)));
        assertEq(ledger.ownerOf(49), address(uint160(0x2000 + 48)));
    }

    // 3. q = 50 (full queue -> n = 51): sold token synced, matches Quoter, and L2 updateOwners gas fits 3,565,000 budget
    function test_queue50_fullQueue_includesSoldToken_matchesQuoter_andMeasuresL2Gas() public {
        address seller = makeAddr("seller");
        address buyer = makeAddr("buyer");

        profile.mintAndAuth{value: 0.5 ether}(1, seller, "q50sold", 51, L2_EID, 0, "");
        _mintBatchAndEnqueue(50, 1, 0x3000, 0x4000);
        assertEq(_pendingCount(L2_EID), 50);

        MessagingFee memory fee = quoter.syncTransferQuote(51, buyer, L2_EID, false);
        vm.deal(buyer, fee.nativeFee);
        vm.prank(seller);
        profile.setApprovalForAll(buyer, true);
        vm.prank(buyer);
        profile.transferAndSync{value: fee.nativeFee}(buyer, 51, L2_EID, 0);

        assertEq(profile.ownerOf(51), buyer);
        assertEq(ledger.ownerOf(51), buyer);
        assertEq(ledger.ownerOf(1), address(uint160(0x4000)));
        assertEq(ledger.ownerOf(50), address(uint160(0x4000 + 49)));

        // Direct L2 gas measurement for updateOwners(n=51) against CawProfile.gasLimitFor budget:
        // 250_000 + 65_000 * 51 = 3_565_000 gas (51 cold re-transfers)
        uint32[] memory tids = new uint32[](51);
        address[] memory owners = new address[](51);
        uint64[] memory stamps = new uint64[](51);
        for (uint256 i = 0; i < 51; i++) {
            tids[i] = uint32(1 + i);
            owners[i] = address(uint160(0x5000 + i));
            stamps[i] = 999; // strictly greater than prior stamps
        }
        bytes memory inner = abi.encodeWithSelector(CawProfileLedger.updateOwners.selector, tids, owners, stamps);
        bytes memory lzMsg = abi.encodePacked(uint256(0), uint32(0), inner);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(address(profile)))),
            nonce: 999
        });

        uint256 budget = 3_565_000; // 250_000 + 65_000 * 51
        vm.prank(address(ep2));
        uint256 g0 = gasleft();
        (bool ok, ) = address(ledger).call{gas: budget}(
            abi.encodeWithSelector(ledger.lzReceive.selector, origin, bytes32(uint256(999)), lzMsg, address(0), bytes(""))
        );
        uint256 gasUsed = g0 - gasleft();

        assertTrue(ok, "Expected updateOwners(n=51) to succeed within 3,565,000 gas budget");
        assertEq(ledger.ownerOf(51), owners[50]);
        emit log_named_uint("updateOwners(n=51) L2 gasUsed", gasUsed);
        emit log_named_uint("updateOwners(n=51) headroom vs 3,565,000 budget", budget - gasUsed);
    }

    // 4. q = 51 (over limit): sold token still synced immediately on L2
    function test_queue51_overLimit_stillSyncsSoldTokenImmediately() public {
        address seller = makeAddr("seller");
        address buyer = makeAddr("buyer");

        profile.mintAndAuth{value: 0.5 ether}(1, seller, "q51sold", 52, L2_EID, 0, "");
        _mintBatchAndEnqueue(51, 1, 0x6000, 0x7000);
        assertEq(_pendingCount(L2_EID), 50); // capped at transferUpdateLimit view

        MessagingFee memory fee = quoter.syncTransferQuote(52, buyer, L2_EID, false);
        vm.deal(buyer, fee.nativeFee);
        vm.prank(seller);
        profile.setApprovalForAll(buyer, true);
        vm.prank(buyer);
        profile.transferAndSync{value: fee.nativeFee}(buyer, 52, L2_EID, 0);

        assertEq(profile.ownerOf(52), buyer);
        assertEq(ledger.ownerOf(52), buyer);
    }

    // 5. Sold token already present in pendingTransfers queue before transferAndSync
    function test_soldTokenAlreadyInQueue_transferAndSyncUpdatesL2Owner() public {
        address orig = makeAddr("orig");
        address seller = makeAddr("seller");
        address buyer = makeAddr("buyer");

        profile.mintAndAuth{value: 0.5 ether}(1, orig, "alreadyq", 1, L2_EID, 0, "");
        vm.roll(block.number + 1);
        // Transfer orig -> seller (enqueues token 1 without flushing)
        vm.prank(orig);
        profile.transferFrom(orig, seller, 1);
        assertEq(_pendingCount(L2_EID), 1);

        vm.roll(block.number + 1);
        MessagingFee memory fee = quoter.syncTransferQuote(1, buyer, L2_EID, false);
        vm.deal(buyer, fee.nativeFee);
        vm.prank(seller);
        profile.setApprovalForAll(buyer, true);
        vm.prank(buyer);
        profile.transferAndSync{value: fee.nativeFee}(buyer, 1, L2_EID, 0);

        assertEq(profile.ownerOf(1), buyer);
        assertEq(ledger.ownerOf(1), buyer);
    }

    // 6. 50 self-transfers (from == to) do not grow queue; transferAndSync updates L2 owner
    function test_selfTransfers50x_doNotGrowQueue_andTransferAndSyncUpdatesL2Owner() public {
        address griefer = makeAddr("griefer");
        address seller = makeAddr("seller");
        address buyer = makeAddr("buyer");

        profile.mintAndAuth{value: 0.5 ether}(1, griefer, "griefer", 1, L2_EID, 0, "");
        profile.mintAndAuth{value: 0.5 ether}(1, seller, "seller", 2, L2_EID, 0, "");
        assertEq(ledger.ownerOf(2), seller);

        vm.roll(block.number + 1);
        uint256 countBefore = _pendingCount(L2_EID);
        vm.startPrank(griefer);
        for (uint256 i = 0; i < 50; i++) {
            profile.transferFrom(griefer, griefer, 1);
        }
        vm.stopPrank();
        assertEq(_pendingCount(L2_EID), countBefore, "Self-transfers must not enqueue pending transfers");

        MessagingFee memory fee = quoter.syncTransferQuote(2, buyer, L2_EID, false);
        vm.deal(buyer, fee.nativeFee);
        vm.prank(seller);
        profile.setApprovalForAll(buyer, true);
        vm.prank(buyer);
        profile.transferAndSync{value: fee.nativeFee}(buyer, 2, L2_EID, 0);

        assertEq(profile.ownerOf(2), buyer);
        assertEq(ledger.ownerOf(2), buyer);
    }

    // 7. End-to-end integration via real CawProfileMarketplace.buy with full queue (q = 50 -> n = 51)
    function test_marketplaceBuy_fullQueue50Transfers_syncsSoldTokenToL2Owner() public {
        address seller = makeAddr("seller");
        address buyer = makeAddr("buyer");
        uint256 price = 1 ether;

        CawProfileMarketplace marketplace = new CawProfileMarketplace(address(profile), L2_EID, new address[](0));

        // Mint sold token (51) for seller and list as FIXED on marketplace
        profile.mintAndAuth{value: 0.5 ether}(1, seller, "mktsold", 51, L2_EID, 0, "");
        assertEq(ledger.ownerOf(51), seller);

        vm.startPrank(seller);
        profile.setApprovalForAll(address(marketplace), true);
        uint256 listingId = marketplace.createListing(
            51,
            CawProfileMarketplace.ListingType.FIXED,
            address(0),
            price,
            0,
            1 days
        );
        vm.stopPrank();

        // Fill pendingTransfers[L2_EID] with 50 legitimate distinct transfers (q = 50)
        _mintBatchAndEnqueue(50, 1, 0x8000, 0x9000);
        assertEq(_pendingCount(L2_EID), 50);

        // Buyer quotes LZ sync fee via Quoter and executes marketplace.buy(listingId, L2_EID)
        MessagingFee memory fee = quoter.syncTransferQuote(51, buyer, L2_EID, false);
        vm.deal(buyer, price + fee.nativeFee);
        vm.prank(buyer);
        marketplace.buy{value: price + fee.nativeFee}(listingId, L2_EID);

        assertEq(profile.ownerOf(51), buyer);
        assertEq(ledger.ownerOf(51), buyer);
        assertEq(ledger.ownerOf(1), address(uint160(0x9000)));
        assertEq(ledger.ownerOf(50), address(uint160(0x9000 + 49)));
    }
}
