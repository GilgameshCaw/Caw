// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;
interface ProfileMint {function mint(uint32,address,string calldata,uint32,uint256) external payable;}
contract FreeNetwork {
    uint256 private immutable withdrawalFee;
    address private immutable operator;

    constructor(uint256 fee, address recipient) {
        withdrawalFee = fee;
        operator = recipient;
    }

    function getWithdrawFee(uint32) external view returns (uint256) {
        return withdrawalFee;
    }

    function getWithdrawFeeAndAddress(uint32) external view returns (uint256, address) {
        return (withdrawalFee, operator);
    }

    function mintProfile(address profile,address owner) external {
        ProfileMint(profile).mint(1,owner,"localholder",1,0);
    }
    fallback(bytes calldata) external returns(bytes memory){return abi.encode(uint256(0),address(0));}
}
