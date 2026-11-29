// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;
interface ProfileMint {function mint(uint32,address,string calldata,uint32,uint256) external payable;}
contract FreeNetwork {
    function mintProfile(address profile,address owner) external {
        ProfileMint(profile).mint(1,owner,"localholder",1,0);
    }
    fallback(bytes calldata) external returns(bytes memory){return abi.encode(uint256(0),address(0));}
}
