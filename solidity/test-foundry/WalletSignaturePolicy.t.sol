// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import "../contracts/CawActions.sol";
import "../contracts/CawActionsERC1271.sol";

interface PolicyVm {
    function addr(uint256) external returns (address);
    function sign(uint256,bytes32) external returns (uint8,bytes32,bytes32);
    function getNonce(address) external view returns (uint64);
    function computeCreateAddress(address, uint256) external pure returns (address);
    function expectRevert(bytes4) external;
    function prank(address) external;
}

/// Minimal ledger and verifier doubles. The ZK double accepts the proof so the
/// test reaches the action contract's policy check after proof verification.
contract PolicyFixture {
    address public immutable owner;
    address public sessionKey;
    function setSession(address key) external { sessionKey = key; }
    function validSession(address wallet,address key) external view returns (CawProfileLedger.StoredSession memory session) {
        if (wallet == owner && key == sessionKey) {
            session.expiry = type(uint64).max;
            session.scopeBitmap = 1;
        }
    }
    constructor(address wallet) { owner = wallet; }
    function ownerOf(uint256) external view returns (address) { return owner; }
    function authenticated(uint32,uint32) external pure returns (bool) { return true; }
    function spendAndDistributeTokens(uint32,uint256,uint256) external {}
    function verifyProof(bytes32,bytes calldata,bytes calldata) external pure {}
}

contract WalletSignaturePolicyTest {
    PolicyVm constant vm = PolicyVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    CawActions actions;
    CawActionsERC1271 sibling;
    bytes32 acceptedDigest;
    bytes constant witness = hex"12345678";

    function setUp() public {
        PolicyFixture fixture = new PolicyFixture(address(this));
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        actions = new CawActions(address(fixture),address(fixture),bytes32(uint256(1)),predicted,address(0),0,0);
        sibling = new CawActionsERC1271(address(actions));
        require(address(sibling) == predicted);
    }

    function isValidSignature(bytes32 digest, bytes calldata sig) external view returns (bytes4) {
        return digest == acceptedDigest && keccak256(sig) == keccak256(witness)
            ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function post(uint32 nonce) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(0),uint32(7),uint32(0),uint32(0),uint32(1),nonce,
            uint8(0),uint8(0),uint16(2),"hi");
    }

    function groupSig(uint16 count) internal pure returns (bytes memory) {
        return abi.encodePacked(uint16(1),count,uint8(27),bytes32(uint256(1)),bytes32(uint256(1)));
    }

    function testLegacyRoutesRejectAfterOptIn() public {
        actions.requireWalletSignatures();
        for (uint16 n = 1; n <= 2; ++n) {
            bytes memory packed = abi.encodePacked(n,post(1));
            if (n == 2) packed = bytes.concat(packed,post(2));
            bytes memory sig = groupSig(n);
            vm.expectRevert(CawActions.WalletSignatureOnly.selector);
            actions.processActions(0,packed,sig,0,0);
            (uint256 successes,) = actions.safeProcessActions(0,packed,sig,0,0);
            require(successes == 0 && !actions.isCawonceUsed(7,1));
            bytes memory signers = abi.encodePacked(address(this));
            if (n == 2) signers = bytes.concat(signers,signers);
            vm.expectRevert(CawActions.WalletSignatureOnly.selector);
            actions.processActionsWithZkSigs(0,packed,sig,signers,"",0,0);
        }
    }

    function digest(uint32 nonce) internal view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)"),
            uint8(0),uint32(7),uint32(0),uint32(0),uint32(1),nonce,
            keccak256(""),keccak256(""),keccak256("hi")));
        return keccak256(abi.encodePacked(hex"1901",actions.eip712DomainHash(),structHash));
    }

    function testExistingSessionSignsBeforePolicyOnly() public {
        uint256 key = 12345;
        PolicyFixture(address(actions.cawProfile())).setSession(vm.addr(key));
        for (uint32 nonce = 1; nonce <= 2; ++nonce) {
            (uint8 v,bytes32 r,bytes32 s) = vm.sign(key,digest(nonce));
            bytes memory sig = abi.encodePacked(uint16(1),uint16(1),v,r,s);
            if (nonce == 2) {
                actions.requireWalletSignatures();
                vm.expectRevert(CawActions.WalletSignatureOnly.selector);
            }
            actions.processActions(0,abi.encodePacked(uint16(1),post(nonce)),sig,0,0);
            require(actions.isCawonceUsed(7,nonce) == (nonce == 1));
        }
    }

    function testWalletAuthorizesPostAfterOptIn() public {
        actions.requireWalletSignatures();
        acceptedDigest = digest(1);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = witness;
        bytes32[] memory commitments = new bytes32[](1);
        commitments[0] = keccak256(witness);
        sibling.processActionsERC1271(0,abi.encodePacked(uint16(1),post(1)),sigs,commitments,0,0);
        require(actions.isCawonceUsed(7,1));
    }

    function testPlainAccountCannotOptIn() public {
        vm.expectRevert(CawActions.WalletRouteUnavailable.selector);
        vm.prank(address(123));
        actions.requireWalletSignatures();
    }
}
