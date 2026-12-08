// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/CawProfileMarketplace.sol";
import "../contracts/MintableCaw.sol";

contract MockProfileForMP_Inv {
    mapping(uint256 => address) public ownerOf;
    mapping(address => mapping(address => bool)) public isApprovedForAll;
    mapping(uint256 => address) public getApproved;

    function mint(address to, uint256 tokenId) external {
        ownerOf[tokenId] = to;
    }

    function setApprovalForAll(address operator, bool approved) external {
        isApprovedForAll[msg.sender][operator] = approved;
    }

    function transferAndSync(address to, uint256 tokenId, uint32, uint256) external payable {
        require(ownerOf[tokenId] != address(0), "nonexistent");
        ownerOf[tokenId] = to;
    }
}

contract MarketplaceHandler is Test {
    CawProfileMarketplace public mp;
    MockProfileForMP_Inv public profile;
    MintableCaw public payToken;

    address[] public actors;
    uint32[] public tokenIds;
    uint256 public maxListingId;
    uint256 public maxOfferId;

    constructor(
        CawProfileMarketplace _mp,
        MockProfileForMP_Inv _profile,
        MintableCaw _payToken,
        address[] memory _actors,
        uint32[] memory _tokenIds
    ) {
        mp = _mp;
        profile = _profile;
        payToken = _payToken;
        actors = _actors;
        tokenIds = _tokenIds;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _token(uint256 seed) internal view returns (uint32) {
        return tokenIds[seed % tokenIds.length];
    }

    function createListing(
        uint256 tokenSeed,
        uint8 typeSeed,
        bool useToken,
        uint256 startPrice,
        uint256 endPrice,
        uint64 duration
    ) external {
        uint32 tid = _token(tokenSeed);
        address seller = profile.ownerOf(tid);
        if (mp.listingByTokenId(tid) != 0) return;

        CawProfileMarketplace.ListingType lt = CawProfileMarketplace.ListingType(typeSeed % 3);
        address payTok = useToken ? address(payToken) : address(0);
        startPrice = bound(startPrice, 1e14, 1 ether);
        duration = uint64(bound(duration, 60, 3 days));

        if (lt == CawProfileMarketplace.ListingType.DUTCH_AUCTION) {
            endPrice = bound(endPrice, 1e13, startPrice);
        } else {
            endPrice = 0;
        }

        vm.prank(seller);
        try mp.createListing(tid, lt, payTok, startPrice, endPrice, duration) returns (uint256 lid) {
            if (lid > maxListingId) maxListingId = lid;
        } catch {}
    }

    function buy(uint256 listingSeed, uint256 buyerSeed, uint256 extraEth) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        (
            uint32 tid,
            address seller,
            address payTok,
            CawProfileMarketplace.ListingType lt,
            ,
            ,
            ,
            uint64 endTime,
            ,
            ,
            bool active
        ) = mp.listings(lid);
        if (!active || payTok != address(0)) return;
        // Exclude known PR #585 (expired FIXED buy) and PR #511 (non-owner sale)
        if (lt == CawProfileMarketplace.ListingType.FIXED && block.timestamp > endTime) return;
        if (profile.ownerOf(tid) != seller) return;

        address buyer = _actor(buyerSeed);
        if (buyer == seller) return;

        uint256 price = mp.getCurrentPrice(lid);
        extraEth = bound(extraEth, 0, 0.05 ether);
        vm.prank(buyer);
        try mp.buy{value: price + extraEth}(lid, 1) {} catch {}
    }

    function buyWithToken(uint256 listingSeed, uint256 buyerSeed) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        (
            uint32 tid,
            address seller,
            address payTok,
            CawProfileMarketplace.ListingType lt,
            ,
            ,
            ,
            uint64 endTime,
            ,
            ,
            bool active
        ) = mp.listings(lid);
        if (!active || payTok == address(0)) return;
        if (lt == CawProfileMarketplace.ListingType.FIXED && block.timestamp > endTime) return;
        if (profile.ownerOf(tid) != seller) return;

        address buyer = _actor(buyerSeed);
        if (buyer == seller) return;
        uint256 price = mp.getCurrentPrice(lid);

        vm.prank(buyer);
        try mp.buyWithToken(lid, price, 1) {} catch {}
    }

    function placeBid(uint256 listingSeed, uint256 bidderSeed, uint256 bidInc) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        (
            ,
            address seller,
            address payTok,
            CawProfileMarketplace.ListingType lt,
            uint256 startPrice,
            ,
            ,
            ,
            uint256 highestBid,
            address highestBidder,
            bool active
        ) = mp.listings(lid);
        if (!active || lt != CawProfileMarketplace.ListingType.ENGLISH_AUCTION || payTok != address(0)) return;
        address bidder = _actor(bidderSeed);
        if (bidder == seller || bidder == highestBidder) return;

        uint256 minBid = highestBid == 0 ? startPrice : highestBid + (highestBid * 500) / 10_000 + 1;
        uint256 amount = minBid + bound(bidInc, 0, 0.2 ether);

        vm.prank(bidder);
        try mp.placeBid{value: amount}(lid) {} catch {}
    }

    function placeBidWithToken(uint256 listingSeed, uint256 bidderSeed, uint256 bidInc) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        (
            ,
            address seller,
            address payTok,
            CawProfileMarketplace.ListingType lt,
            uint256 startPrice,
            ,
            ,
            ,
            uint256 highestBid,
            address highestBidder,
            bool active
        ) = mp.listings(lid);
        if (!active || lt != CawProfileMarketplace.ListingType.ENGLISH_AUCTION || payTok == address(0)) return;
        address bidder = _actor(bidderSeed);
        if (bidder == seller || bidder == highestBidder) return;

        uint256 minBid = highestBid == 0 ? startPrice : highestBid + (highestBid * 500) / 10_000 + 1;
        uint256 amount = minBid + bound(bidInc, 0, 0.2 ether);

        vm.prank(bidder);
        try mp.placeBidWithToken(lid, amount) {} catch {}
    }

    function cancelListing(uint256 listingSeed) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        (
            ,
            address seller,
            ,
            CawProfileMarketplace.ListingType lt,
            ,
            ,
            ,
            uint64 endTime,
            ,
            address highestBidder,
            bool active
        ) = mp.listings(lid);
        if (!active) return;
        // Exclude known PR #575 (cancel ended English auction with bid)
        if (lt == CawProfileMarketplace.ListingType.ENGLISH_AUCTION && highestBidder != address(0) && block.timestamp >= endTime) return;

        vm.prank(seller);
        try mp.cancelListing(lid) {} catch {}
    }

    function settleAuction(uint256 listingSeed, uint256 callerSeed) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        vm.prank(_actor(callerSeed));
        try mp.settleAuction(lid, 1) {} catch {}
    }

    function reclaimBid(uint256 listingSeed) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        (, , , , , , , , , address highestBidder, bool active) = mp.listings(lid);
        if (!active || highestBidder == address(0)) return;
        vm.prank(highestBidder);
        try mp.reclaimBid(lid) {} catch {}
    }

    function refundDefaultedAuction(uint256 listingSeed, uint256 callerSeed) external {
        if (maxListingId == 0) return;
        uint256 lid = (listingSeed % maxListingId) + 1;
        vm.prank(_actor(callerSeed));
        try mp.refundDefaultedAuction(lid) {} catch {}
    }

    function makeOffer(uint256 tokenSeed, uint256 offererSeed, bool useToken, uint256 amount, uint64 duration) external {
        uint32 tid = _token(tokenSeed);
        address offerer = _actor(offererSeed);
        if (offerer == profile.ownerOf(tid)) return;
        amount = bound(amount, 1e14, 0.5 ether);
        duration = uint64(bound(duration, 60, 3 days));

        vm.prank(offerer);
        if (useToken) {
            try mp.createOfferERC20(tid, address(payToken), amount, duration) returns (uint256 oid) {
                if (oid > maxOfferId) maxOfferId = oid;
            } catch {}
        } else {
            try mp.createOfferETH{value: amount}(tid, duration) returns (uint256 oid) {
                if (oid > maxOfferId) maxOfferId = oid;
            } catch {}
        }
    }

    function acceptOffer(uint256 offerSeed) external {
        if (maxOfferId == 0) return;
        uint256 oid = (offerSeed % maxOfferId) + 1;
        (, uint32 tid, , , , bool active) = mp.offers(oid);
        if (!active) return;
        address owner = profile.ownerOf(tid);
        vm.prank(owner);
        try mp.acceptOffer(oid, 1) {} catch {}
    }

    function cancelOffer(uint256 offerSeed) external {
        if (maxOfferId == 0) return;
        uint256 oid = (offerSeed % maxOfferId) + 1;
        (address offerer, , , , , bool active) = mp.offers(oid);
        if (!active) return;
        vm.prank(offerer);
        try mp.cancelOffer(oid) {} catch {}
    }

    function withdrawAll(uint256 actorSeed, uint256 listingSeed) external {
        address a = _actor(actorSeed);
        vm.startPrank(a);
        try mp.withdrawPayouts() {} catch {}
        try mp.withdrawTokenPayouts(address(payToken), a) {} catch {}
        if (maxListingId > 0) {
            uint256 lid = (listingSeed % maxListingId) + 1;
            try mp.withdrawBid(lid) {} catch {}
        }
        vm.stopPrank();
    }

    function warpTime(uint64 delta) external {
        delta = uint64(bound(delta, 1, 8 days));
        vm.warp(block.timestamp + delta);
    }
}

contract MarketplaceEscrowInvariantTest is Test {
    CawProfileMarketplace mp;
    MockProfileForMP_Inv profile;
    MintableCaw payToken;
    MarketplaceHandler handler;

    address[] actors;
    uint32[] tokenIds;

    function setUp() public {
        profile = new MockProfileForMP_Inv();
        payToken = new MintableCaw();

        address[] memory payTokens = new address[](1);
        payTokens[0] = address(payToken);
        mp = new CawProfileMarketplace(address(profile), 1, payTokens);

        for (uint256 i = 0; i < 4; i++) {
            address a = address(uint160(0x1000 + i));
            actors.push(a);
            vm.deal(a, 100 ether);
            payToken.mint(a, 100 ether);
            vm.startPrank(a);
            profile.setApprovalForAll(address(mp), true);
            payToken.approve(address(mp), type(uint256).max);
            vm.stopPrank();
        }

        for (uint32 tid = 1; tid <= 4; tid++) {
            tokenIds.push(tid);
            profile.mint(actors[tid - 1], tid);
        }

        handler = new MarketplaceHandler(mp, profile, payToken, actors, tokenIds);
        targetContract(address(handler));
    }

    function invariant_ethEscrowConservation() public view {
        uint256 expectedEth = 0;
        uint256 maxLid = handler.maxListingId();
        uint256 maxOid = handler.maxOfferId();

        for (uint256 i = 0; i < actors.length; i++) {
            expectedEth += mp.pendingPayouts(actors[i]);
            for (uint256 lid = 1; lid <= maxLid; lid++) {
                (, , address payTok, , , , , , , , ) = mp.listings(lid);
                if (payTok == address(0)) {
                    expectedEth += mp.pendingReturns(actors[i], lid);
                }
            }
        }

        for (uint256 lid = 1; lid <= maxLid; lid++) {
            (, , address payTok, CawProfileMarketplace.ListingType lt, , , , , uint256 hbid, address hb, bool active) = mp.listings(lid);
            if (active && lt == CawProfileMarketplace.ListingType.ENGLISH_AUCTION && payTok == address(0) && hb != address(0)) {
                expectedEth += hbid;
            }
        }

        for (uint256 oid = 1; oid <= maxOid; oid++) {
            (, , address payTok, uint256 amt, , bool active) = mp.offers(oid);
            if (active && payTok == address(0)) {
                expectedEth += amt;
            }
        }

        assertEq(address(mp).balance, expectedEth, "ETH escrow mismatch (trapped or insolvent ETH)");
    }

    function invariant_erc20EscrowConservation() public view {
        uint256 expectedTok = 0;
        uint256 maxLid = handler.maxListingId();
        uint256 maxOid = handler.maxOfferId();

        for (uint256 i = 0; i < actors.length; i++) {
            expectedTok += mp.pendingTokenPayouts(actors[i], address(payToken));
            for (uint256 lid = 1; lid <= maxLid; lid++) {
                (, , address payTok, , , , , , , , ) = mp.listings(lid);
                if (payTok == address(payToken)) {
                    expectedTok += mp.pendingReturns(actors[i], lid);
                }
            }
        }

        for (uint256 lid = 1; lid <= maxLid; lid++) {
            (, , address payTok, CawProfileMarketplace.ListingType lt, , , , , uint256 hbid, address hb, bool active) = mp.listings(lid);
            if (active && lt == CawProfileMarketplace.ListingType.ENGLISH_AUCTION && payTok == address(payToken) && hb != address(0)) {
                expectedTok += hbid;
            }
        }

        for (uint256 oid = 1; oid <= maxOid; oid++) {
            (, , address payTok, uint256 amt, , bool active) = mp.offers(oid);
            if (active && payTok == address(payToken)) {
                expectedTok += amt;
            }
        }

        assertEq(payToken.balanceOf(address(mp)), expectedTok, "ERC20 escrow mismatch (trapped or insolvent tokens)");
    }
}
