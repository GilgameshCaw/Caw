// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import {Origin} from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import "../contracts/CawProfileLedger.sol";
import "../contracts/MockLayerZeroEndpoint.sol";

/// @dev Configurable ERC-1271 mock wallet supporting variable-length signatures,
///      bad-magic rejection, and reverting isValidSignature.
contract MockERC1271Wallet {
    bytes4 internal constant MAGIC = 0x1626ba7e;

    enum Mode { AcceptExpectedDigest, ReturnBadMagic, RevertCall }
    Mode public mode = Mode.AcceptExpectedDigest;
    bytes32 public expectedDigest;
    bytes public expectedSig;

    function setAccept(bytes32 digest, bytes calldata sig) external {
        mode = Mode.AcceptExpectedDigest;
        expectedDigest = digest;
        expectedSig = sig;
    }

    function setBadMagic() external {
        mode = Mode.ReturnBadMagic;
    }

    function setRevert() external {
        mode = Mode.RevertCall;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (mode == Mode.RevertCall) revert("wallet reverted");
        if (mode == Mode.ReturnBadMagic) return 0xffffffff;
        if (hash == expectedDigest && keccak256(signature) == keccak256(expectedSig)) {
            return MAGIC;
        }
        return 0xffffffff;
    }
}

/**
 * @title TokenScopedSessionERC1271Test
 * @notice Regression tests for Audit #20:
 *         CawProfileLedger.registerTokenScopedSessionWithSig supports both
 *         variable-length ERC-1271 contract wallet signatures and 65-byte EOA
 *         ECDSA signatures while preserving existing registerTokenScopedSession ABI.
 */
contract TokenScopedSessionERC1271Test is Test {
    bytes32 private constant TOKEN_DELEGATION_TYPEHASH = keccak256(
        "TokenSessionDelegation(uint32 profileId,address sessionKey,uint64 expiry,uint8 scopeBitmap,uint256 spendLimit,uint64 perActionTipRate,uint256 nonce)"
    );

    MockLayerZeroEndpoint lzEndpoint;
    CawProfileLedger ledger;
    MockERC1271Wallet smartWallet;

    uint32 constant L1_EID = 1;
    uint32 constant L2_EID = 2;

    uint256 constant EOA_PK = 0xE0A1;
    address eoaOwner;
    address l1Peer = makeAddr("l1CawProfile");
    address sessionKey = makeAddr("sessionKey");
    address newOwner = makeAddr("newOwner");

    uint64 lzNonce = 1;

    function setUp() public {
        vm.warp(1_750_000_000);
        eoaOwner = vm.addr(EOA_PK);
        smartWallet = new MockERC1271Wallet();

        lzEndpoint = new MockLayerZeroEndpoint(L2_EID);
        ledger = new CawProfileLedger(
            L2_EID,
            address(lzEndpoint),
            address(0),
            l1Peer,
            makeAddr("acts"),
            makeAddr("erc"),
            false,
            address(this)
        );
        vm.prank(ledger.owner());
        ledger.setPeer(L1_EID, bytes32(uint256(uint160(l1Peer))));
    }

    function _setOwnerViaLz(uint32 tokenId, address owner, uint64 stamp) internal {
        uint32[] memory tids = new uint32[](1);
        tids[0] = tokenId;
        address[] memory owns = new address[](1);
        owns[0] = owner;
        uint64[] memory stamps = new uint64[](1);
        stamps[0] = stamp;

        bytes memory innerCall = abi.encodeWithSelector(
            CawProfileLedger.updateOwners.selector,
            tids, owns, stamps
        );
        bytes memory payload = abi.encodePacked(bytes32(0), bytes4(0), innerCall);
        Origin memory origin = Origin({
            srcEid: L1_EID,
            sender: bytes32(uint256(uint160(l1Peer))),
            nonce: lzNonce
        });
        vm.prank(address(lzEndpoint));
        ledger.lzReceive(origin, bytes32(uint256(lzNonce)), payload, address(this), "");
        lzNonce++;
    }

    function _tokenDigest(
        uint32 profileId,
        address sk,
        uint64 expiry,
        uint8 scopeBitmap,
        uint256 spendLimit,
        uint64 tipRate,
        uint256 nonce
    ) internal view returns (bytes32) {
        uint8 bm = scopeBitmap & 0xBF;
        return keccak256(abi.encodePacked(
            "\x19\x01",
            ledger.eip712DomainHash(),
            keccak256(abi.encode(
                TOKEN_DELEGATION_TYPEHASH,
                profileId, sk, expiry, bm, spendLimit, tipRate, nonce
            ))
        ));
    }

    /// @notice Case 1: Variable-length (non-65-byte) ERC-1271 signature registers token-scoped session.
    function test_case1_erc1271_variableLengthSig_registersTokenScopedSession() public {
        uint32 profileId = 10;
        _setOwnerViaLz(profileId, address(smartWallet), 1);

        uint64 expiry = uint64(block.timestamp + 1 days);
        uint8 scope = 0xBF;
        uint256 spendLimit = 1_000_000;
        uint64 tipRate = 1_000_000;
        uint256 nonce = ledger.tokenSessionNonce(profileId);
        bytes memory varLenSig = new bytes(96); // non-65-byte WebAuthn/multisig-like blob
        varLenSig[0] = 0xAB;

        bytes32 digest = _tokenDigest(profileId, sessionKey, expiry, scope, spendLimit, tipRate, nonce);
        smartWallet.setAccept(digest, varLenSig);

        ledger.registerTokenScopedSessionWithSig(
            profileId, sessionKey, expiry, scope, spendLimit, tipRate, nonce, varLenSig
        );

        CawProfileLedger.StoredSession memory s = ledger.validSession(address(smartWallet), sessionKey);
        assertEq(s.profileId, profileId, "profileId must match");
        assertEq(s.scopeBitmap, 0xBF, "scopeBitmap must match");
        (, , uint32 storedEpoch, , , ) = ledger.sessions(address(smartWallet), sessionKey);
        assertEq(s.epoch, storedEpoch, "epoch must match stored tokenSessionEpoch");
        assertEq(s.expiry, expiry, "expiry must match");
        assertEq(s.spendLimit, spendLimit, "spendLimit must match");
        assertEq(ledger.tokenSessionNonce(profileId), nonce + 1, "tokenSessionNonce must increment by 1");
    }

    /// @notice Case 2: ERC-1271 returning bad magic or reverting both revert with BadSig().
    function test_case2_erc1271_rejectsBadMagicAndRevert() public {
        uint32 profileId = 11;
        _setOwnerViaLz(profileId, address(smartWallet), 1);

        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes memory sig = hex"deadbeef";

        smartWallet.setBadMagic();
        vm.expectRevert(CawProfileLedger.BadSig.selector);
        ledger.registerTokenScopedSessionWithSig(profileId, sessionKey, expiry, 0xBF, 100_000, 0, 0, sig);

        smartWallet.setRevert();
        vm.expectRevert(CawProfileLedger.BadSig.selector);
        ledger.registerTokenScopedSessionWithSig(profileId, sessionKey, expiry, 0xBF, 100_000, 0, 0, sig);
    }

    /// @notice Case 3: EOA 65-byte ECDSA signature works via registerTokenScopedSessionWithSig.
    function test_case3_eoa_65ByteSig_registersTokenScopedSession() public {
        uint32 profileId = 12;
        _setOwnerViaLz(profileId, eoaOwner, 1);

        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes32 digest = _tokenDigest(profileId, sessionKey, expiry, 0xBF, 500_000, 500, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(EOA_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        ledger.registerTokenScopedSessionWithSig(profileId, sessionKey, expiry, 0xBF, 500_000, 500, 0, sig);

        CawProfileLedger.StoredSession memory stored = ledger.validSession(eoaOwner, sessionKey);
        assertEq(stored.profileId, profileId);
        assertEq(stored.expiry, expiry);
        assertEq(ledger.tokenSessionNonce(profileId), 1);
    }

    /// @notice Case 4: Signature bound to profileId A cannot be reused for profileId B (even same owner).
    function test_case4_crossProfileReplay_revertsBadSig() public {
        uint32 profileA = 20;
        uint32 profileB = 21;
        _setOwnerViaLz(profileA, address(smartWallet), 1);
        _setOwnerViaLz(profileB, address(smartWallet), 1);

        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes memory sig = new bytes(80);
        bytes32 digestA = _tokenDigest(profileA, sessionKey, expiry, 0xBF, 100_000, 0, 0);
        smartWallet.setAccept(digestA, sig);

        // Using profileA's signature for profileB must fail BadSig()
        vm.expectRevert(CawProfileLedger.BadSig.selector);
        ledger.registerTokenScopedSessionWithSig(profileB, sessionKey, expiry, 0xBF, 100_000, 0, 0, sig);
    }

    /// @notice Case 5: Non-existent profile (ownerOf == address(0)) reverts BadSig().
    function test_case5_nonExistentProfile_revertsBadSig() public {
        uint32 missingProfileId = 9999;
        uint64 expiry = uint64(block.timestamp + 1 days);

        vm.expectRevert(CawProfileLedger.BadSig.selector);
        ledger.registerTokenScopedSessionWithSig(
            missingProfileId, sessionKey, expiry, 0xBF, 100_000, 0, 0, new bytes(80)
        );
    }

    /// @notice Case 6: WITHDRAW bit force-cleared (0xFF -> 0xBF), expired/bad-nonce rejected,
    ///         and transfer via updateOwners invalidates validSession via tokenSessionEpoch bump.
    function test_case6_maskExpiredBadNonceAndTransferInvalidation() public {
        uint32 profileId = 30;
        _setOwnerViaLz(profileId, address(smartWallet), 1);

        // Expired timestamp reverts Expired()
        vm.expectRevert(CawProfileLedger.Expired.selector);
        ledger.registerTokenScopedSessionWithSig(
            profileId, sessionKey, uint64(block.timestamp), 0xFF, 100_000, 0, 0, new bytes(80)
        );

        // Wrong nonce reverts BadNonce()
        uint64 expiry = uint64(block.timestamp + 1 days);
        vm.expectRevert(CawProfileLedger.BadNonce.selector);
        ledger.registerTokenScopedSessionWithSig(
            profileId, sessionKey, expiry, 0xFF, 100_000, 0, 1, new bytes(80)
        );

        // Register with scopeBitmap = 0xFF -> masked to 0xBF (WITHDRAW bit 6 cleared)
        bytes memory sig = new bytes(96);
        bytes32 digest = _tokenDigest(profileId, sessionKey, expiry, 0xFF, 100_000, 0, 0);
        smartWallet.setAccept(digest, sig);

        ledger.registerTokenScopedSessionWithSig(
            profileId, sessionKey, expiry, 0xFF, 100_000, 0, 0, sig
        );

        CawProfileLedger.StoredSession memory beforeTransfer = ledger.validSession(address(smartWallet), sessionKey);
        assertEq(beforeTransfer.scopeBitmap, 0xBF, "WITHDRAW bit must be force-cleared");
        assertEq(beforeTransfer.expiry, expiry, "session must be valid before transfer");

        // Transfer token to newOwner via updateOwners -> bumps tokenSessionEpoch[profileId]
        _setOwnerViaLz(profileId, newOwner, 2);

        CawProfileLedger.StoredSession memory afterTransfer = ledger.validSession(address(smartWallet), sessionKey);
        assertEq(afterTransfer.expiry, 0, "session must be invalidated after transfer");
    }
}
