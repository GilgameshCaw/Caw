// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "forge-std/Test.sol";
import "../contracts/SmartEOA.sol";
import "../contracts/interfaces/ISmartEOA.sol";

/**
 * @title SmartEOAInvalidPubkeyTest
 * @notice Regression tests for Audit #8:
 *         1. SmartEOA.initialize / addPasskey must reject zero passkey coordinates
 *            (pubkeyX == 0 collides with the "not enrolled / deleted" sentinel and
 *            creates an unremovable ghost entry; pubkeyY == 0 is not on P-256).
 *         2. ISmartEOA.executeBatch must be marked `payable` to match SmartEOA.sol.
 *
 *         Uses only ecdsaFallback 65-byte secp256k1 signatures (no vm.etch on 0x0100).
 */
contract SmartEOAInvalidPubkeyTest is Test {
    SmartEOA account;

    uint256 constant ECDSA_PK = 0xA11CE;
    address ecdsaAddr;
    address recipient = makeAddr("recipient");

    bytes32 constant PK1_X = bytes32(uint256(0x1111));
    bytes32 constant PK1_Y = bytes32(uint256(0x2222));
    bytes32 constant PK2_X = bytes32(uint256(0x3333));
    bytes32 constant PK2_Y = bytes32(uint256(0x4444));

    function setUp() public {
        account = new SmartEOA();
        ecdsaAddr = vm.addr(ECDSA_PK);
    }

    function _signDigest(bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ECDSA_PK, digest);
        return abi.encodePacked(r, s, v);
    }

    function _managementDigest(string memory opName, bytes memory params, uint256 nonce)
        internal
        view
        returns (bytes32)
    {
        bytes32 domainSep = keccak256(abi.encodePacked("SmartEOA", block.chainid, address(account)));
        bytes32 structHash = keccak256(abi.encodePacked(keccak256(bytes(opName)), keccak256(params), nonce));
        return keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
    }

    function _executeDigest(ISmartEOA.Call[] memory calls, uint256 nonce)
        internal
        view
        returns (bytes32)
    {
        bytes32 domainSep = keccak256(abi.encode(keccak256("SmartEOA"), block.chainid, address(account)));
        bytes32[] memory callHashes = new bytes32[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            callHashes[i] = keccak256(abi.encode(calls[i].to, calls[i].value, keccak256(calls[i].data)));
        }
        bytes32 structHash = keccak256(abi.encode(
            keccak256(bytes("executeBatch")),
            keccak256(abi.encodePacked(callHashes)),
            nonce
        ));
        return keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
    }

    function _initAndEnterRecovery() internal {
        account.initialize(PK1_X, PK1_Y, ecdsaAddr, payable(address(0)), "");
        bytes32 pk1Hash = keccak256(abi.encodePacked(PK1_X, PK1_Y));
        bytes32 rmDigest = _managementDigest("removePasskey", abi.encode(pk1Hash), account.managementNonceOf());
        account.removePasskey(pk1Hash, _signDigest(rmDigest));
    }

    /// @notice Case 1: initialize rejects pubkeyX == 0.
    function test_initialize_rejectsZeroPubkeyX() public {
        vm.expectRevert(SmartEOA.InvalidPubkey.selector);
        account.initialize(bytes32(0), PK1_Y, ecdsaAddr, payable(address(0)), "");
    }

    /// @notice Case 2: initialize rejects pubkeyY == 0.
    function test_initialize_rejectsZeroPubkeyY() public {
        vm.expectRevert(SmartEOA.InvalidPubkey.selector);
        account.initialize(PK1_X, bytes32(0), ecdsaAddr, payable(address(0)), "");
    }

    /// @notice Case 3: addPasskey rejects newPubkeyX == 0 and does not advance managementNonce.
    function test_addPasskey_rejectsZeroPubkeyX() public {
        _initAndEnterRecovery();
        uint256 nonceBefore = account.managementNonceOf();
        bytes32 digest = _managementDigest("addPasskey", abi.encode(bytes32(0), PK2_Y), nonceBefore);

        vm.expectRevert(SmartEOA.InvalidPubkey.selector);
        account.addPasskey(bytes32(0), PK2_Y, _signDigest(digest));

        assertEq(account.managementNonceOf(), nonceBefore, "managementNonce must not advance on revert");
    }

    /// @notice Case 4: addPasskey rejects newPubkeyY == 0 and does not advance managementNonce.
    function test_addPasskey_rejectsZeroPubkeyY() public {
        _initAndEnterRecovery();
        uint256 nonceBefore = account.managementNonceOf();
        bytes32 digest = _managementDigest("addPasskey", abi.encode(PK2_X, bytes32(0)), nonceBefore);

        vm.expectRevert(SmartEOA.InvalidPubkey.selector);
        account.addPasskey(PK2_X, bytes32(0), _signDigest(digest));

        assertEq(account.managementNonceOf(), nonceBefore, "managementNonce must not advance on revert");
    }

    /// @notice Case 5: ISmartEOA.executeBatch is payable and forwards 1 wei to calls[0].to.
    function test_iSmartEOA_executeBatch_isPayable() public {
        account.initialize(PK1_X, PK1_Y, ecdsaAddr, payable(address(0)), "");

        ISmartEOA.Call[] memory calls = new ISmartEOA.Call[](1);
        calls[0] = ISmartEOA.Call({to: recipient, value: 1 wei, data: ""});

        bytes32 digest = _executeDigest(calls, 0);
        bytes memory sig = _signDigest(digest);

        uint256 balBefore = recipient.balance;
        ISmartEOA(address(account)).executeBatch{value: 1 wei}(calls, 0, sig);
        assertEq(recipient.balance - balBefore, 1 wei, "recipient must receive 1 wei");
    }
}
