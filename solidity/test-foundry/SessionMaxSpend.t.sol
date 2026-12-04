// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import { Origin, MessagingParams, MessagingReceipt, MessagingFee } from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import "../contracts/CawProfileMinter.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/SessionMessageParser.sol";

contract MockLzEndpointForMaxSpend {
    function setDelegate(address) external {}
}

contract MockSwapRouterForMaxSpend {
    function WETH() external pure returns (address) { return address(0xBEEF); }
}

/// @notice Regression tests for Finding NEW-4 (`MAX_SESSION_SPEND` unit fix):
///         Covers all 6 session registration paths on `CawProfileLedger` plus
///         the L1 early guard in `CawProfile._decodeSession` and cross-chain
///         `lzDepositMintSession` failure/rollback/retry semantics.
contract SessionMaxSpendTest is Test {
    uint256 constant OWNER_PK = 0xA11CE;
    uint256 constant ONE_BILLION = 1_000_000_000;
    uint32  constant L1_EID = 1;
    uint32  constant L2_EID = 2;

    bytes32 constant DELEGATION_TYPEHASH = keccak256(
        "SessionDelegation(address sessionKey,uint64 expiry,uint8 scopeBitmap,uint256 spendLimit,uint64 perActionTipRate,uint256 nonce)"
    );
    bytes32 constant TOKEN_DELEGATION_TYPEHASH = keccak256(
        "TokenSessionDelegation(uint32 profileId,address sessionKey,uint64 expiry,uint8 scopeBitmap,uint256 spendLimit,uint64 perActionTipRate,uint256 nonce)"
    );
    bytes4 constant LZ_BUNDLE_SELECTOR = bytes4(
        keccak256("lzDepositMintSession(uint32,uint32,uint256,string,address,uint64,uint256,uint64,uint32[],address[],uint64[])")
    );

    MockLzEndpointForMaxSpend ep;
    CawProfileLedger ledger;    // bypassLZ = true (co-deployed)
    CawProfileLedger lzLedger;  // bypassLZ = false (cross-chain L2)
    CawProfileMinter l1Minter;

    address owner;
    address sessionKey = makeAddr("sessionKey");
    address cawActions = makeAddr("cawActions");
    address cawProfileAddr = makeAddr("cawProfile");
    address erc1271Sibling = makeAddr("erc1271Sibling");
    address pathwayExpander = makeAddr("pathwayExpander");
    address minterAddr = makeAddr("minter");

    function setUp() public {
        owner = vm.addr(OWNER_PK);
        ep = new MockLzEndpointForMaxSpend();

        // Co-deployed (bypassLZ = true) ledger
        ledger = new CawProfileLedger(
            L1_EID,
            address(ep),
            address(0),
            cawProfileAddr,
            cawActions,
            erc1271Sibling,
            true,
            pathwayExpander
        );
        vm.prank(cawProfileAddr);
        ledger.setOwnerOf(1, owner, uint64(block.number));

        // Cross-chain (bypassLZ = false) L2 ledger with cawProfileAddr as L1 peer
        lzLedger = new CawProfileLedger(
            L1_EID,
            address(ep),
            address(0),
            cawProfileAddr,
            cawActions,
            erc1271Sibling,
            false,
            pathwayExpander
        );

        // L1 CawProfileMinter (only entry point allowed to bundle sessionExtra into CawProfile)
        MockSwapRouterForMaxSpend router = new MockSwapRouterForMaxSpend();
        l1Minter = new CawProfileMinter(
            makeAddr("cawToken"),
            cawProfileAddr,
            address(router),
            pathwayExpander
        );
    }

    function _signWalletDelegation(
        address sk,
        uint64 expiry,
        uint8 scopeBitmap,
        uint256 spendLimit,
        uint64 tipRate,
        uint256 nonce
    ) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01",
            ledger.eip712DomainHash(),
            keccak256(abi.encode(DELEGATION_TYPEHASH, sk, expiry, scopeBitmap, spendLimit, tipRate, nonce))
        ));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signPersonal(bytes memory message) internal pure returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19Ethereum Signed Message:\n",
            SessionMessageParser.uint2str(message.length),
            message
        ));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);
        return abi.encodePacked(r, s, v);
    }

    function _buildPersonalMsg(string memory spendLine) internal pure returns (bytes memory) {
        return abi.encodePacked(
            "Enable Quick Sign\n",
            "------------------\n",
            "Spend limit:\n",
            spendLine, "\n",
            "\n",
            "Tip per action:\n",
            "1000 CAW\n",
            "\n",
            "Expires:\n",
            "25 April 2030 00:00:00 UTC\n",
            "\n",
            "CAW Key:\n",
            "0x1111111111111111111111111111111111111111"
        );
    }

    function _buildLzBundlePayload(
        uint32 networkId,
        uint32 tokenId,
        uint256 depositAmount,
        string memory username,
        address sk,
        uint64 expiry,
        uint256 spendLimit,
        uint64 tipRate,
        uint32[] memory tokenIds,
        address[] memory owners,
        uint64[] memory stamps
    ) internal pure returns (bytes memory) {
        // 36-byte price sample prefix (all zeros) + selector + ABI args
        bytes memory pricePrefix = new bytes(36);
        bytes memory body = abi.encodeWithSelector(
            LZ_BUNDLE_SELECTOR,
            networkId, tokenId, depositAmount, username,
            sk, expiry, spendLimit, tipRate,
            tokenIds, owners, stamps
        );
        return abi.encodePacked(pricePrefix, body);
    }

    // ── Path 1: registerSession (EIP-712) ─────────────────────────────────
    function test_registerSession_allows1BWholeCaw_andRevertsAbove1B() public {
        uint64 expiry = uint64(block.timestamp + 1 days);

        bytes memory sigTooHigh = _signWalletDelegation(sessionKey, expiry, 0xBF, ONE_BILLION + 1, 1000, 0);
        vm.expectRevert(CawProfileLedger.SpendLimitTooHigh.selector);
        ledger.registerSession(owner, sessionKey, expiry, 0xBF, ONE_BILLION + 1, 1000, 0, sigTooHigh);

        bytes memory sigExact = _signWalletDelegation(sessionKey, expiry, 0xBF, ONE_BILLION, 1000, 0);
        ledger.registerSession(owner, sessionKey, expiry, 0xBF, ONE_BILLION, 1000, 0, sigExact);

        CawProfileLedger.StoredSession memory stored = ledger.validSession(owner, sessionKey);
        assertEq(stored.spendLimit, ONE_BILLION, "1B whole CAW spendLimit must be stored");
    }

    // ── Path 2: registerSessionPersonal ("999B CAW" vs "1B CAW") ──────────
    function test_registerSessionPersonal_rejects999BCAW_andAllows1BCAW() public {
        bytes memory phishingMsg = _buildPersonalMsg("999B CAW");
        bytes memory phishingSig = _signPersonal(phishingMsg);
        vm.expectRevert(CawProfileLedger.SpendLimitTooHigh.selector);
        ledger.registerSessionPersonal(owner, phishingMsg, phishingSig);

        bytes memory validMsg = _buildPersonalMsg("1B CAW");
        bytes memory validSig = _signPersonal(validMsg);
        ledger.registerSessionPersonal(owner, validMsg, validSig);

        CawProfileLedger.StoredSession memory stored = ledger.validSession(
            owner,
            address(0x1111111111111111111111111111111111111111)
        );
        assertEq(stored.spendLimit, ONE_BILLION, "1B CAW personal_sign session must be stored");
    }

    // ── Path 3: registerTokenScopedSession ────────────────────────────────
    function test_registerTokenScopedSession_allows1BWholeCaw_andRevertsAbove1B() public {
        uint64 expiry = uint64(block.timestamp + 1 days);

        bytes32 digestTooHigh = keccak256(abi.encodePacked(
            "\x19\x01",
            ledger.eip712DomainHash(),
            keccak256(abi.encode(TOKEN_DELEGATION_TYPEHASH, uint32(1), sessionKey, expiry, uint8(0xBF), ONE_BILLION + 1, uint64(1000), uint256(0)))
        ));
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(OWNER_PK, digestTooHigh);
        vm.expectRevert(CawProfileLedger.SpendLimitTooHigh.selector);
        ledger.registerTokenScopedSession(1, sessionKey, expiry, 0xBF, ONE_BILLION + 1, 1000, 0, v1, r1, s1);

        bytes32 digestExact = keccak256(abi.encodePacked(
            "\x19\x01",
            ledger.eip712DomainHash(),
            keccak256(abi.encode(TOKEN_DELEGATION_TYPEHASH, uint32(1), sessionKey, expiry, uint8(0xBF), ONE_BILLION, uint64(1000), uint256(0)))
        ));
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(OWNER_PK, digestExact);
        ledger.registerTokenScopedSession(1, sessionKey, expiry, 0xBF, ONE_BILLION, 1000, 0, v2, r2, s2);

        CawProfileLedger.StoredSession memory stored = ledger.validSession(owner, sessionKey);
        assertEq(stored.spendLimit, ONE_BILLION);
        assertEq(stored.profileId, 1);
    }

    // ── Path 4: registerSessionFromActions ────────────────────────────────
    function test_registerSessionFromActions_allows1BWholeCaw_andRevertsAbove1B() public {
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.prank(cawActions);
        vm.expectRevert(CawProfileLedger.SpendLimitTooHigh.selector);
        ledger.registerSessionFromActions(owner, sessionKey, expiry, ONE_BILLION + 1, 1000);

        vm.prank(cawActions);
        ledger.registerSessionFromActions(owner, sessionKey, expiry, ONE_BILLION, 1000);

        CawProfileLedger.StoredSession memory stored = ledger.validSession(owner, sessionKey);
        assertEq(stored.spendLimit, ONE_BILLION);
    }

    // ── Path 5: registerSessionFromL1 (bypassLZ direct L1→L2) ─────────────
    function test_registerSessionFromL1_allows1BWholeCaw_andRevertsAbove1B() public {
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.prank(cawProfileAddr);
        vm.expectRevert(CawProfileLedger.SpendLimitTooHigh.selector);
        ledger.registerSessionFromL1(owner, sessionKey, expiry, ONE_BILLION + 1, 1000);

        vm.prank(cawProfileAddr);
        ledger.registerSessionFromL1(owner, sessionKey, expiry, ONE_BILLION, 1000);

        CawProfileLedger.StoredSession memory stored = ledger.validSession(owner, sessionKey);
        assertEq(stored.spendLimit, ONE_BILLION);
    }

    // ── Path 6a: lzDepositMintSession happy path (spendLimit == 1B) ───────
    function test_lzDepositMintSession_withinLimit_succeedsAtomically() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint32[] memory tids = new uint32[](2);
        address[] memory owns = new address[](2);
        uint64[] memory stmps = new uint64[](2);
        tids[0] = 99; owns[0] = makeAddr("piggybackOwner"); stmps[0] = uint64(block.number);
        tids[1] = 42; owns[1] = owner;                      stmps[1] = uint64(block.number);

        bytes memory payload = _buildLzBundlePayload(
            1, 42, 5_000 ether, "alice", sessionKey, expiry, ONE_BILLION, 1000, tids, owns, stmps
        );
        Origin memory origin = Origin(L1_EID, bytes32(uint256(uint160(cawProfileAddr))), 1);

        vm.prank(address(ep));
        lzLedger.lzReceive(origin, bytes32(uint256(1)), payload, address(this), "");

        assertEq(lzLedger.usernames(42), "alice");
        assertEq(lzLedger.totalCaw(), 5_000 ether);
        assertTrue(lzLedger.authenticated(1, 42));
        assertEq(lzLedger.ownerOf(42), owner);
        assertEq(lzLedger.ownerOf(99), owns[0]);
        assertEq(lzLedger.validSession(owner, sessionKey).spendLimit, ONE_BILLION);
    }

    // ── Path 6b: lzDepositMintSession oversized payload directly on L2 ────
    // Verifies atomic rollback (no partial deposit/username/auth/ownerOf state)
    // and deterministic revert on retry of the failed LZ message.
    function test_lzDepositMintSession_aboveLimit_revertsAtomicallyAndOnRetry() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint32[] memory tids = new uint32[](2);
        address[] memory owns = new address[](2);
        uint64[] memory stmps = new uint64[](2);
        tids[0] = 99; owns[0] = makeAddr("piggybackOwner"); stmps[0] = uint64(block.number);
        tids[1] = 42; owns[1] = owner;                      stmps[1] = uint64(block.number);

        bytes memory payload = _buildLzBundlePayload(
            1, 42, 5_000 ether, "alice", sessionKey, expiry, ONE_BILLION + 1, 1000, tids, owns, stmps
        );
        Origin memory origin = Origin(L1_EID, bytes32(uint256(uint160(cawProfileAddr))), 1);

        // First delivery attempt reverts with SpendLimitTooHigh
        vm.prank(address(ep));
        vm.expectRevert(CawProfileLedger.SpendLimitTooHigh.selector);
        lzLedger.lzReceive(origin, bytes32(uint256(1)), payload, address(this), "");

        // Zero partial state persisted (deposit, username, auth, piggybacked ownerOf, session all rolled back)
        assertEq(bytes(lzLedger.usernames(42)).length, 0, "username must not persist on revert");
        assertEq(lzLedger.totalCaw(), 0, "totalCaw must not persist on revert");
        assertFalse(lzLedger.authenticated(1, 42), "auth must not persist on revert");
        assertEq(lzLedger.ownerOf(42), address(0), "minted ownerOf must not persist on revert");
        assertEq(lzLedger.ownerOf(99), address(0), "piggybacked ownerOf must not persist on revert");
        assertEq(lzLedger.validSession(owner, sessionKey).expiry, 0, "session must not persist on revert");

        // Retrying the same failed LZ payload deterministically reverts again (cannot self-heal on L2)
        vm.prank(address(ep));
        vm.expectRevert(CawProfileLedger.SpendLimitTooHigh.selector);
        lzLedger.lzReceive(origin, bytes32(uint256(1)), payload, address(this), "");
    }

    // ── L1 early guard: CawProfileMinter rejects > 1B on all 3 bundled entry points ─
    function test_l1Minter_rejectsAbove1B_onAllThreeBundledQuickSignPaths() public {
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.expectRevert(CawProfileMinter.SpendLimitTooHigh.selector);
        l1Minter.mintAndAuthAndQuickSign(1, "alice", L2_EID, 0, sessionKey, expiry, ONE_BILLION + 1, 1000);

        vm.expectRevert(CawProfileMinter.SpendLimitTooHigh.selector);
        l1Minter.mintAndDepositAndQuickSign(1, "alice", 0, L2_EID, 0, sessionKey, expiry, ONE_BILLION + 1, 1000);

        vm.expectRevert(CawProfileMinter.SpendLimitTooHigh.selector);
        l1Minter.mintAndDepositAndQuickSignZap(1, "alice", 1 ether, 0, sessionKey, expiry, ONE_BILLION + 1, 1000, L2_EID, 0);
    }
}
