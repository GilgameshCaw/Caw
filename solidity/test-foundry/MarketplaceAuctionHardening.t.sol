// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfileMarketplace.sol";
import "./mocks/MockCawProfile.sol";

/// @dev Minimal ERC-20 for ERC-20 English auction tests.
contract MAHMockERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "bal");
        require(allowance[from][msg.sender] >= amount, "allow");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/**
 * @title MarketplaceAuctionHardeningTest
 * @notice Regression tests for Audit #22 and #23 in CawProfileMarketplace:
 *         - #22: Disallow cancelListing on an ended English auction that has bids,
 *                while preserving cancelListing for ended auctions with no bids and
 *                live auctions with bids.
 *         - #23: Enforce a minimum increment of at least 1 wei/unit on both ETH
 *                (placeBid) and ERC-20 (placeBidWithToken) English auctions when
 *                highestBid * MIN_BID_INCREMENT_BPS / 10000 rounds down to 0.
 */
contract MarketplaceAuctionHardeningTest is Test {
    CawProfileMarketplace internal marketplace;
    MockCawProfile        internal nft;
    MAHMockERC20          internal token;

    address internal seller  = address(0xA11CE);
    address internal bidderA = address(0xB1DDA);
    address internal bidderB = address(0xB1DDB);

    uint32 internal constant TOKEN_ID = 1;
    uint64 internal constant DURATION = 1 days;

    function setUp() public {
        nft = new MockCawProfile();
        token = new MAHMockERC20();

        address[] memory pts = new address[](1);
        pts[0] = address(token);
        marketplace = new CawProfileMarketplace(address(nft), 1, pts);

        nft.mintTo(seller, TOKEN_ID);
        vm.prank(seller);
        nft.setApprovalForAll(address(marketplace), true);

        vm.deal(seller,  100 ether);
        vm.deal(bidderA, 100 ether);
        vm.deal(bidderB, 100 ether);

        token.mint(bidderA, 100 ether);
        token.mint(bidderB, 100 ether);
        vm.prank(bidderA);
        token.approve(address(marketplace), type(uint256).max);
        vm.prank(bidderB);
        token.approve(address(marketplace), type(uint256).max);
    }

    function _createEnglishAuction(address paymentToken, uint256 startPrice) internal returns (uint256 listingId) {
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID,
            CawProfileMarketplace.ListingType.ENGLISH_AUCTION,
            paymentToken,
            startPrice,
            0,
            DURATION
        );
        listingId = marketplace.nextListingId() - 1;
    }

    /// @notice Case 1 (#22): Ended English auction with bids cannot be cancelled; settleAuction succeeds.
    function test_case1_endedAuctionWithBids_cannotCancel_andCanSettle() public {
        uint256 listingId = _createEnglishAuction(address(0), 1 ether);

        vm.prank(bidderA);
        marketplace.placeBid{value: 1 ether}(listingId);

        vm.warp(block.timestamp + DURATION + 1);

        vm.prank(seller);
        vm.expectRevert("Auction ended with bids");
        marketplace.cancelListing(listingId);

        vm.prank(bidderA);
        marketplace.settleAuction(listingId, 0);
        assertEq(nft.ownerOf(TOKEN_ID), bidderA, "winner must receive NFT on settleAuction");
    }

    /// @notice Case 2 (#22 / #397 compat): Ended English auction with NO bids can be cancelled and re-listed.
    function test_case2_endedAuctionWithNoBids_canCancel_andRelist() public {
        uint256 listingId = _createEnglishAuction(address(0), 1 ether);

        vm.warp(block.timestamp + DURATION + 1);

        vm.prank(seller);
        marketplace.cancelListing(listingId);

        assertEq(marketplace.listingByTokenId(TOKEN_ID), 0, "listingByTokenId must be cleared");

        uint256 newListingId = _createEnglishAuction(address(0), 2 ether);
        assertEq(marketplace.listingByTokenId(TOKEN_ID), newListingId, "token must be re-listable");
    }

    /// @notice Case 3 (#22 compat): Live English auction with bids can still be cancelled and credits pendingReturns.
    function test_case3_liveAuctionWithBids_canCancel_andCreditsPendingReturns() public {
        uint256 listingId = _createEnglishAuction(address(0), 1 ether);

        vm.prank(bidderA);
        marketplace.placeBid{value: 1 ether}(listingId);

        // Still within block.timestamp <= endTime
        vm.prank(seller);
        marketplace.cancelListing(listingId);

        assertEq(marketplace.listingByTokenId(TOKEN_ID), 0, "listingByTokenId must be cleared");
        assertEq(marketplace.pendingReturns(bidderA, listingId), 1 ether, "bidderA must be credited in pendingReturns");
    }

    /// @notice Case 4 (#23 ETH): startPrice = 10 wei requires at least +1 wei (11 wei) on re-bid.
    function test_case4_ethDustBid_requiresAtLeastOneWeiIncrement() public {
        uint256 listingId = _createEnglishAuction(address(0), 10);

        vm.prank(bidderA);
        marketplace.placeBid{value: 10}(listingId);

        vm.prank(bidderB);
        vm.expectRevert("Bid too low");
        marketplace.placeBid{value: 10}(listingId);

        vm.prank(bidderB);
        marketplace.placeBid{value: 11}(listingId);

        (, , , , , , , , uint256 highBid, address highBidder, ) = marketplace.listings(listingId);
        assertEq(highBidder, bidderB);
        assertEq(highBid, 11);
    }

    /// @notice Case 5 (#23 ERC-20): startPrice = 10 requires at least +1 (11) on placeBidWithToken.
    function test_case5_erc20DustBid_requiresAtLeastOneUnitIncrement() public {
        uint256 listingId = _createEnglishAuction(address(token), 10);

        vm.prank(bidderA);
        marketplace.placeBidWithToken(listingId, 10);

        vm.prank(bidderB);
        vm.expectRevert("Bid too low");
        marketplace.placeBidWithToken(listingId, 10);

        vm.prank(bidderB);
        marketplace.placeBidWithToken(listingId, 11);

        (, , , , , , , , uint256 highBid, address highBidder, ) = marketplace.listings(listingId);
        assertEq(highBidder, bidderB);
        assertEq(highBid, 11);
    }

    /// @notice Case 6 (#23 normal amount compat): highestBid = 1 ether enforces standard 5% (1.05 ether).
    function test_case6_normalBid_enforcesFivePercentIncrement() public {
        uint256 listingId = _createEnglishAuction(address(0), 1 ether);

        vm.prank(bidderA);
        marketplace.placeBid{value: 1 ether}(listingId);

        vm.prank(bidderB);
        vm.expectRevert("Bid too low");
        marketplace.placeBid{value: 1.05 ether - 1}(listingId);

        vm.prank(bidderB);
        marketplace.placeBid{value: 1.05 ether}(listingId);

        (, , , , , , , , uint256 highBid, address highBidder, ) = marketplace.listings(listingId);
        assertEq(highBidder, bidderB);
        assertEq(highBid, 1.05 ether);
    }

    /// @notice Case 7 (#22 escape hatch): When seller transfers NFT off-market on an ended auction
    ///         with bids, cancelListing still reverts while reclaimBid cleans up and credits pendingReturns.
    function test_case7_endedAuctionUnsettleable_reclaimBidStillWorks() public {
        uint256 listingId = _createEnglishAuction(address(0), 1 ether);

        vm.prank(bidderA);
        marketplace.placeBid{value: 1 ether}(listingId);

        // Seller moves NFT off-market to another address
        address thirdParty = address(0xC0FFEE);
        vm.prank(seller);
        nft.transferFrom(seller, thirdParty, TOKEN_ID);

        vm.warp(block.timestamp + DURATION + 1);

        vm.prank(seller);
        vm.expectRevert("Auction ended with bids");
        marketplace.cancelListing(listingId);

        vm.prank(bidderA);
        marketplace.reclaimBid(listingId);

        (, , , , , , , , , , bool active) = marketplace.listings(listingId);
        assertFalse(active, "listing must be inactive after reclaimBid");
        assertEq(marketplace.listingByTokenId(TOKEN_ID), 0, "listingByTokenId must be cleared");
        assertEq(marketplace.pendingReturns(bidderA, listingId), 1 ether, "bidderA must be credited in pendingReturns");
    }

    /// @notice Case 8 (#22 escape hatch): When seller revokes approval so settleAuction fails,
    ///         highest bidder can still recover full bid via refundDefaultedAuction after grace period.
    function test_case8_endedAuctionUnsettleable_refundDefaultedAuctionStillWorks() public {
        uint256 listingId = _createEnglishAuction(address(0), 1 ether);

        vm.prank(bidderA);
        marketplace.placeBid{value: 1 ether}(listingId);

        // Seller revokes approval so settleAuction cannot transfer the NFT
        vm.prank(seller);
        nft.setApprovalForAll(address(marketplace), false);

        vm.warp(block.timestamp + DURATION + marketplace.AUCTION_DEFAULT_GRACE() + 1);

        vm.prank(bidderA);
        marketplace.refundDefaultedAuction(listingId);

        (, , , , , , , , , , bool active) = marketplace.listings(listingId);
        assertFalse(active, "listing must be inactive after refundDefaultedAuction");
        assertEq(marketplace.listingByTokenId(TOKEN_ID), 0, "listingByTokenId must be cleared");
        assertEq(marketplace.pendingPayouts(bidderA), 1 ether, "bidderA must be credited in pendingPayouts");

        uint256 balBefore = bidderA.balance;
        vm.prank(bidderA);
        marketplace.withdrawPayouts();
        assertEq(bidderA.balance - balBefore, 1 ether, "bidderA must withdraw full refund");
    }
}
