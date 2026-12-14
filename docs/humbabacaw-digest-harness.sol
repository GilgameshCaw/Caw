// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// Local test harness for the published CAW ABI, not the deployed contract.
// The domain context is supplied as a parameter to run synthetic address cases.
contract CawDigestHarness {
    struct Action {
        uint8 actionType;
        uint32 senderId;
        uint32 receiverId;
        uint32 receiverCawonce;
        uint32 networkId;
        uint32 cawonce;
        uint32[] recipients;
        uint64[] amounts;
        bytes text;
    }
    bytes32 constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 constant ACTION_TYPEHASH = keccak256(
        "ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)"
    );

    function digests(uint256 chainId, address verifyingContract, Action calldata a)
        external pure returns (bytes32 domainHash, bytes32 actionHash, bytes32 digest)
    {
        domainHash = keccak256(abi.encode(
            DOMAIN_TYPEHASH, keccak256(bytes("Caw Protocol")), keccak256(bytes("1")), chainId, verifyingContract
        ));
        actionHash = keccak256(abi.encode(
            ACTION_TYPEHASH, a.actionType, a.senderId, a.receiverId, a.receiverCawonce, a.networkId, a.cawonce,
            keccak256(abi.encodePacked(a.recipients)), keccak256(abi.encodePacked(a.amounts)), keccak256(a.text)
        ));
        digest = keccak256(abi.encodePacked(hex"1901", domainHash, actionHash));
    }
}
