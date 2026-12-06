// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import {Origin} from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/CawProfileMinter.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

/// @dev Minimal ERC-20 for Minter CAW burn + deposit.
contract A25FixMockCAW {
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

/// @dev Minimal Uniswap V2 router stub.
contract A25FixMockRouter {
    address public immutable WETH;
    constructor(address w) { WETH = w; }
    function swapExactETHForTokens(uint256, address[] calldata, address, uint256)
        external payable returns (uint256[] memory) { revert("unused"); }
}

/// @dev Minimal CawProfile mock for L1 Minter QuickSign tests.
contract A25FixMockProfile {
    uint32 private _nextId = 1;
    function nextId() external view returns (uint32) { return _nextId; }
    function setLzRefundTo(address payable) external {}
    function mintAndDeposit(
        uint32, address, string memory, uint32 newId, uint256, uint32, uint256, bytes calldata, uint32, uint256
    ) external payable { _nextId = newId + 1; }
    function mintAndAuth(
        uint32, address, string memory, uint32 newId, uint32, uint256, bytes calldata
    ) external payable { _nextId = newId + 1; }
}

/**
 * @title LzSessionExpiryGracefulSkipTest
 * @notice Regression tests for Audit #25:
 *         - Case 1: Expired LZ delivery in lzDepositMintSession skips session only;
 *                   mint, deposit, auth, and piggybacked ownership updates succeed.
 *         - Case 2: spendLimit > MAX_SESSION_SPEND in lzDepositMintSession skips session only;
 *                   mint, deposit, auth, and piggybacked ownership updates succeed.
 *         - Case 3: Valid expiry + spendLimit registers session with 0xBF scope and bumps sessionNonce.
 *         - Case 4: CawProfileMinter QuickSign entrypoints revert Expired() on expiry <= block.timestamp.
 */
contract LzSessionExpiryGracefulSkipTest is Test {
    MockLayerZeroEndpoint lzEndpoint;
    CawProfileLedger ledger;

    A25FixMockCAW caw;
    A25FixMockRouter router;
    A25FixMockProfile mockProfile;
    CawProfileMinter minter;

    uint32 constant L1_EID = 1;
    uint32 constant L2_EID = 2;
    uint32 constant NETWORK_ID = 1;
    uint256 constant MAX_SESSION_SPEND = 1_000_000_000 ether;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address sessionKey = makeAddr("sessionKey");
    address l1PeerAddr = makeAddr("l1CawProfile");

    function setUp() public {
        vm.warp(1_750_000_000);

        lzEndpoint = new MockLayerZeroEndpoint(L2_EID);
        ledger = new CawProfileLedger(
            L2_EID,
            address(lzEndpoint),
            address(0),
            l1PeerAddr,
            makeAddr("acts"),
            makeAddr("erc"),
            false,
            address(this)
        );
        vm.prank(ledger.owner());
        ledger.setPeer(L1_EID, bytes32(uint256(uint160(l1PeerAddr))));

        caw = new A25FixMockCAW();
        router = new A25FixMockRouter(makeAddr("weth"));
        mockProfile = new A25FixMockProfile();
        minter = new CawProfileMinter(
            address(caw),
            address(mockProfile),
            address(router),
            address(this)
        );

        caw.mint(alice, 10_000_000_000 ether);
        vm.deal(alice, 10 ether);
        vm.prank(alice);
        caw.approve(address(minter), type(uint256).max);
    }

    function _deliverLzDepositMintSession(
        uint32 aliceTokenId,
        uint32 bobTokenId,
        uint256 depositAmt,
        string memory username,
        uint64 expiry,
        uint256 spendLimit,
        uint64 nonce
    ) internal {
        uint32[] memory tids = new uint32[](2);
        tids[0] = bobTokenId;
        tids[1] = aliceTokenId;

        address[] memory owns = new address[](2);
        owns[0] = bob;
        owns[1] = alice;

        uint64[] memory stamps = new uint64[](2);
        stamps[0] = 1;
        stamps[1] = 1;

        bytes memory innerCall = abi.encodeWithSelector(
            CawProfileLedger.lzDepositMintSession.selector,
            NETWORK_ID,
            aliceTokenId,
            depositAmt,
            username,
            sessionKey,
            expiry,
            spendLimit,
            uint64(1_000_000),
            tids,
            owns,
            stamps
        );
        bytes memory payload = abi.encodePacked(bytes32(0), bytes4(0), innerCall);

        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(l1PeerAddr))),
            nonce: nonce
        });

        vm.prank(address(lzEndpoint));
        ledger.lzReceive(origin, bytes32(uint256(nonce)), payload, address(this), "");
    }

    /// @notice Case 1: Expired LZ delivery skips session only (emitting SessionSkipped);
    ///         mint/deposit/auth/piggyback all commit.
    function test_case1_expiredLzDelivery_skipsSessionAndCommitsMintDepositAuthAndPiggyback() public {
        uint32 aliceTokenId = 42;
        uint32 bobTokenId = 99;
        uint256 depositAmt = 100 ether;
        uint64 expiredTs = uint64(block.timestamp); // expiry <= block.timestamp
        uint256 totalCawBefore = ledger.totalCaw();

        vm.expectEmit(true, true, false, false, address(ledger));
        emit CawProfileLedger.SessionSkipped(aliceTokenId, sessionKey);
        _deliverLzDepositMintSession(aliceTokenId, bobTokenId, depositAmt, "alice", expiredTs, 10 ether, 1);

        assertEq(ledger.usernames(aliceTokenId), "alice", "alice username must be committed");
        assertEq(ledger.cawBalanceOf(aliceTokenId), depositAmt, "alice deposit balance must be committed");
        assertEq(ledger.totalCaw() - totalCawBefore, depositAmt, "totalCaw must reflect deposit");
        assertTrue(ledger.authenticated(NETWORK_ID, aliceTokenId), "alice auth must be committed");
        assertEq(ledger.ownerOf(aliceTokenId), alice, "alice ownerOf must be committed");
        assertEq(ledger.ownerOf(bobTokenId), bob, "piggybacked bob ownerOf must be committed");

        (uint64 sExpiry,,,,,) = ledger.sessions(alice, sessionKey);
        assertEq(sExpiry, 0, "expired session must be skipped");
        assertEq(ledger.sessionNonce(alice), 0, "sessionNonce must not increment when skipped");
    }

    /// @notice Case 2: spendLimit > MAX_SESSION_SPEND skips session only (emitting SessionSkipped);
    ///         mint/deposit/auth/piggyback all commit.
    function test_case2_excessiveSpendLimit_skipsSessionAndCommitsMintDepositAuthAndPiggyback() public {
        uint32 aliceTokenId = 43;
        uint32 bobTokenId = 100;
        uint256 depositAmt = 50 ether;
        uint64 validExpiry = uint64(block.timestamp + 1 days);
        uint256 totalCawBefore = ledger.totalCaw();

        vm.expectEmit(true, true, false, false, address(ledger));
        emit CawProfileLedger.SessionSkipped(aliceTokenId, sessionKey);
        _deliverLzDepositMintSession(
            aliceTokenId,
            bobTokenId,
            depositAmt,
            "alice2",
            validExpiry,
            MAX_SESSION_SPEND + 1,
            2
        );

        assertEq(ledger.usernames(aliceTokenId), "alice2", "alice2 username must be committed");
        assertEq(ledger.cawBalanceOf(aliceTokenId), depositAmt, "alice2 deposit balance must be committed");
        assertEq(ledger.totalCaw() - totalCawBefore, depositAmt, "totalCaw must reflect deposit");
        assertTrue(ledger.authenticated(NETWORK_ID, aliceTokenId), "alice2 auth must be committed");
        assertEq(ledger.ownerOf(aliceTokenId), alice, "alice2 ownerOf must be committed");
        assertEq(ledger.ownerOf(bobTokenId), bob, "piggybacked bob ownerOf must be committed");

        (uint64 sExpiry,,,,,) = ledger.sessions(alice, sessionKey);
        assertEq(sExpiry, 0, "over-cap session must be skipped");
        assertEq(ledger.sessionNonce(alice), 0, "sessionNonce must not increment when skipped");
    }

    /// @notice Case 3: Valid expiry + spendLimit registers 0xBF session and increments sessionNonce.
    function test_case3_validSession_registersWith0xBFScopeAndBumpsNonce() public {
        uint32 aliceTokenId = 44;
        uint32 bobTokenId = 101;
        uint256 depositAmt = 25 ether;
        uint64 validExpiry = uint64(block.timestamp + 1 days);
        uint256 validSpendLimit = 10 ether;

        _deliverLzDepositMintSession(
            aliceTokenId,
            bobTokenId,
            depositAmt,
            "alice3",
            validExpiry,
            validSpendLimit,
            3
        );

        assertEq(ledger.usernames(aliceTokenId), "alice3");
        assertEq(ledger.cawBalanceOf(aliceTokenId), depositAmt);
        assertTrue(ledger.authenticated(NETWORK_ID, aliceTokenId));
        assertEq(ledger.ownerOf(aliceTokenId), alice);
        assertEq(ledger.ownerOf(bobTokenId), bob);

        (uint64 sExpiry, uint8 sScope,, uint64 sTipRate, uint32 sProfileId, uint256 sSpendLimit) =
            ledger.sessions(alice, sessionKey);
        assertEq(sExpiry, validExpiry, "session expiry must match");
        assertEq(sScope, 0xBF, "session scope must be 0xBF");
        assertEq(sTipRate, 1_000_000, "tip rate must match");
        assertEq(sProfileId, 0, "wallet-scoped session has profileId == 0");
        assertEq(sSpendLimit, validSpendLimit, "spendLimit must match");
        assertEq(ledger.sessionNonce(alice), 1, "sessionNonce must increment by 1");
    }

    /// @notice Case 4: All three CawProfileMinter QuickSign entrypoints revert Expired() on expiry <= block.timestamp.
    function test_case4_l1Minter_quickSignEntrypoints_revertExpired() public {
        uint64 expiredTs = uint64(block.timestamp);

        vm.startPrank(alice);

        vm.expectRevert(CawProfileMinter.Expired.selector);
        minter.mintAndDepositAndQuickSign(
            NETWORK_ID, "exp1", 100 ether, L2_EID, 0, sessionKey, expiredTs, 10 ether, uint64(1_000_000)
        );

        vm.expectRevert(CawProfileMinter.Expired.selector);
        minter.mintAndAuthAndQuickSign(
            NETWORK_ID, "exp2", L2_EID, 0, sessionKey, expiredTs, 10 ether, uint64(1_000_000)
        );

        vm.expectRevert(CawProfileMinter.Expired.selector);
        minter.mintAndDepositAndQuickSignZap{value: 1 ether}(
            NETWORK_ID, "exp3", 0.5 ether, 1,
            sessionKey, expiredTs, 10 ether, uint64(1_000_000), L2_EID, 0
        );

        vm.stopPrank();
    }

    /// @notice Case 5: When ownerOf[tokenId] == address(0) (empty ownership arrays) even with valid
    ///         expiry and spendLimit, session registration is skipped (emitting SessionSkipped) while
    ///         mint, deposit, and auth still commit cleanly.
    function test_case5_zeroOwner_skipsSessionAndCommitsMintDepositAndAuth() public {
        uint32 tokenId = 45;
        uint256 depositAmt = 75 ether;
        uint64 validExpiry = uint64(block.timestamp + 1 days);
        uint256 validSpendLimit = 10 ether;
        uint256 totalCawBefore = ledger.totalCaw();

        uint32[] memory emptyTids = new uint32[](0);
        address[] memory emptyOwns = new address[](0);
        uint64[] memory emptyStamps = new uint64[](0);

        bytes memory innerCall = abi.encodeWithSelector(
            CawProfileLedger.lzDepositMintSession.selector,
            NETWORK_ID,
            tokenId,
            depositAmt,
            "alice5",
            sessionKey,
            validExpiry,
            validSpendLimit,
            uint64(1_000_000),
            emptyTids,
            emptyOwns,
            emptyStamps
        );
        bytes memory payload = abi.encodePacked(bytes32(0), bytes4(0), innerCall);

        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(l1PeerAddr))),
            nonce: 5
        });

        vm.expectEmit(true, true, false, false, address(ledger));
        emit CawProfileLedger.SessionSkipped(tokenId, sessionKey);
        vm.prank(address(lzEndpoint));
        ledger.lzReceive(origin, bytes32(uint256(5)), payload, address(this), "");

        assertEq(ledger.usernames(tokenId), "alice5", "username must be committed");
        assertEq(ledger.cawBalanceOf(tokenId), depositAmt, "deposit balance must be committed");
        assertEq(ledger.totalCaw() - totalCawBefore, depositAmt, "totalCaw must reflect deposit");
        assertTrue(ledger.authenticated(NETWORK_ID, tokenId), "auth must be committed");
        assertEq(ledger.ownerOf(tokenId), address(0), "ownerOf remains zero");

        (uint64 sExpiry,,,,,) = ledger.sessions(address(0), sessionKey);
        assertEq(sExpiry, 0, "session must not be written under address(0)");
        assertEq(ledger.sessionNonce(address(0)), 0, "sessionNonce[address(0)] must remain 0");
    }
}
