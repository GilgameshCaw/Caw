// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "../contracts/CawProfileMarketplace.sol";
import "./mocks/MockCawProfile.sol";

contract MockFixedExpiryToken is ERC20 {
    constructor() ERC20("MockCAW", "MCAW") {}
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @title MarketplaceFixedExpiryTest
/// @notice Regression tests for Audit #24: FIXED listings must enforce endTime
///         in both buy() and buyWithToken(), while cancelListing() remains
///         available for expired FIXED listings and DUTCH_AUCTION keeps its
///         existing post-endTime floor-price purchase behavior.
contract MarketplaceFixedExpiryTest is Test {
    CawProfileMarketplace internal marketplace;
    MockCawProfile        internal nft;
    MockFixedExpiryToken  internal token;

    address internal seller = address(0xA11CE);
    address internal buyer  = address(0xB0B);

    uint32 internal constant TOKEN_ID  = 1;
    uint32 internal constant TOKEN_ID2 = 2;
    uint64 internal constant DURATION  = 1 days;

    function _endTime(uint256 listingId) internal view returns (uint64 endTime) {
        (, , , , , , , endTime, , , ) = marketplace.listings(listingId);
    }

    function setUp() public {
        nft = new MockCawProfile();
        token = new MockFixedExpiryToken();
        address[] memory pts = new address[](1);
        pts[0] = address(token);
        marketplace = new CawProfileMarketplace(address(nft), 1, pts);

        nft.mintTo(seller, TOKEN_ID);
        nft.mintTo(seller, TOKEN_ID2);
        vm.prank(seller);
        nft.setApprovalForAll(address(marketplace), true);

        vm.deal(seller, 100 ether);
        vm.deal(buyer,  100 ether);
        token.mint(buyer, 100_000 ether);
        vm.prank(buyer);
        token.approve(address(marketplace), type(uint256).max);
    }

    /// @notice Case 1: ETH FIXED listing reverts "Listing expired" after endTime.
    function test_case1_ethFixed_expired_reverts() public {
        uint256 price = 1 ether;
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID, CawProfileMarketplace.ListingType.FIXED, address(0), price, 0, DURATION
        );
        uint256 listingId = marketplace.nextListingId() - 1;
        uint64 endTime = _endTime(listingId);

        vm.warp(endTime + 1);
        vm.prank(buyer);
        vm.expectRevert("Listing expired");
        marketplace.buy{value: price}(listingId, 0);
    }

    /// @notice Case 2: ETH FIXED listing succeeds at exact boundary block.timestamp == endTime.
    function test_case2_ethFixed_exactEndTime_succeeds() public {
        uint256 price = 1 ether;
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID, CawProfileMarketplace.ListingType.FIXED, address(0), price, 0, DURATION
        );
        uint256 listingId = marketplace.nextListingId() - 1;
        uint64 endTime = _endTime(listingId);

        vm.warp(endTime);
        vm.prank(buyer);
        marketplace.buy{value: price}(listingId, 0);

        assertEq(nft.ownerOf(TOKEN_ID), buyer);
        assertEq(marketplace.pendingPayouts(seller), price);
    }

    /// @notice Case 3: ERC-20 FIXED listing reverts after endTime and succeeds at <= endTime.
    function test_case3_erc20Fixed_expiryEnforcedAndBoundaryAllowed() public {
        uint256 price = 1_000 ether;

        // 3a: expired -> reverts "Listing expired"
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID, CawProfileMarketplace.ListingType.FIXED, address(token), price, 0, DURATION
        );
        uint256 listingId1 = marketplace.nextListingId() - 1;
        uint64 endTime1 = _endTime(listingId1);

        vm.warp(endTime1 + 1);
        vm.prank(buyer);
        vm.expectRevert("Listing expired");
        marketplace.buyWithToken(listingId1, price, 0);

        // 3b: exact boundary block.timestamp == endTime -> succeeds
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID2, CawProfileMarketplace.ListingType.FIXED, address(token), price, 0, DURATION
        );
        uint256 listingId2 = marketplace.nextListingId() - 1;
        uint64 endTime2 = _endTime(listingId2);

        vm.warp(endTime2);
        vm.prank(buyer);
        marketplace.buyWithToken(listingId2, price, 0);

        assertEq(nft.ownerOf(TOKEN_ID2), buyer);
        assertEq(marketplace.pendingTokenPayouts(seller, address(token)), price);
    }

    /// @notice Case 4: Expired FIXED listing can still be cancelled by seller and relisted.
    function test_case4_expiredFixed_cancelAndRelist_succeeds() public {
        uint256 price = 1 ether;
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID, CawProfileMarketplace.ListingType.FIXED, address(0), price, 0, DURATION
        );
        uint256 listingId = marketplace.nextListingId() - 1;
        uint64 endTime = _endTime(listingId);

        vm.warp(endTime + 1);
        vm.prank(seller);
        marketplace.cancelListing(listingId);
        assertEq(marketplace.listingByTokenId(TOKEN_ID), 0);

        // Relist succeeds and new listing is buyable
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID, CawProfileMarketplace.ListingType.FIXED, address(0), 2 ether, 0, DURATION
        );
        uint256 newListingId = marketplace.nextListingId() - 1;
        assertEq(marketplace.listingByTokenId(TOKEN_ID), newListingId);

        vm.prank(buyer);
        marketplace.buy{value: 2 ether}(newListingId, 0);
        assertEq(nft.ownerOf(TOKEN_ID), buyer);
    }

    /// @notice Case 5: DUTCH_AUCTION remains buyable at endPrice after endTime (both ETH and ERC-20).
    function test_case5_dutchAuction_afterEndTime_stillBuyableAtEndPrice() public {
        // 5a: ETH Dutch auction
        uint256 startPriceEth = 5 ether;
        uint256 endPriceEth   = 1 ether;
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID, CawProfileMarketplace.ListingType.DUTCH_AUCTION,
            address(0), startPriceEth, endPriceEth, DURATION
        );
        uint256 ethListingId = marketplace.nextListingId() - 1;
        uint64 ethEndTime = _endTime(ethListingId);

        vm.warp(ethEndTime + 1 days);
        vm.prank(buyer);
        marketplace.buy{value: endPriceEth}(ethListingId, 0);
        assertEq(nft.ownerOf(TOKEN_ID), buyer);
        assertEq(marketplace.pendingPayouts(seller), endPriceEth);

        // 5b: ERC-20 Dutch auction
        uint256 startPriceTok = 5_000 ether;
        uint256 endPriceTok   = 1_000 ether;
        vm.prank(seller);
        marketplace.createListing(
            TOKEN_ID2, CawProfileMarketplace.ListingType.DUTCH_AUCTION,
            address(token), startPriceTok, endPriceTok, DURATION
        );
        uint256 tokListingId = marketplace.nextListingId() - 1;
        uint64 tokEndTime = _endTime(tokListingId);

        vm.warp(tokEndTime + 1 days);
        vm.prank(buyer);
        marketplace.buyWithToken(tokListingId, endPriceTok, 0);
        assertEq(nft.ownerOf(TOKEN_ID2), buyer);
        assertEq(marketplace.pendingTokenPayouts(seller, address(token)), endPriceTok);
    }
}
