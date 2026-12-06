// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../contracts/CawProfileMinter.sol";
import "../contracts/CivicKycVerifier.sol";

contract MockGatewayTokenVerifier is IGatewayTokenVerifier {
  mapping(address => mapping(uint256 => bool)) public verified;

  function setVerified(address account, uint256 network, bool ok) external {
    verified[account][network] = ok;
  }

  function verifyToken(address owner, uint256 network) external view override returns (bool) {
    return verified[owner][network];
  }
}

contract MockProfileOwner {
  mapping(uint256 => address) public owners;

  function setOwner(uint256 tokenId, address owner) external {
    owners[tokenId] = owner;
  }

  function ownerOf(uint256 tokenId) external view returns (address) {
    return owners[tokenId];
  }
}

contract MockRouterWeth {
  function WETH() external pure returns (address) {
    return address(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
  }
}

contract MinterKycUnlockBypassTest is Test {
  using stdStorage for StdStorage;

  MockProfileOwner internal profile;
  MockGatewayTokenVerifier internal civic;
  CivicKycVerifier internal verifier;
  CawProfileMinter internal minter;

  address internal expander = makeAddr("pathwayExpander");
  address internal unverified = makeAddr("unverifiedUser");
  address internal kycMule = makeAddr("kycMule");
  address internal kycUser = makeAddr("kycUser");

  uint256 internal constant CIVIC_NET = 17;
  uint8 internal constant KYC_LEVEL = 2;
  uint8 internal constant TIMELOCK_LEVEL = 1;

  function setUp() public {
    vm.warp(1_700_000_000);
    profile = new MockProfileOwner();
    civic = new MockGatewayTokenVerifier();
    verifier = new CivicKycVerifier(address(civic), CIVIC_NET);

    MockRouterWeth routerStub = new MockRouterWeth();
    minter = new CawProfileMinter(
      makeAddr("caw"),
      address(profile),
      address(routerStub),
      expander
    );

    vm.prank(expander);
    minter.addKycVerifier(KYC_LEVEL, address(verifier));

    civic.setVerified(kycMule, CIVIC_NET, true);
    civic.setVerified(kycUser, CIVIC_NET, true);
  }

  function _seedLock(uint32 tokenId, address owner, uint8 level) internal {
    profile.setOwner(tokenId, owner);
    stdstore.target(address(minter)).sig("withdrawKycLevel(uint32)").with_key(uint256(tokenId)).checked_write(uint256(level));
    stdstore.target(address(minter)).sig("mintedAt(uint32)").with_key(uint256(tokenId)).checked_write(block.timestamp);
  }

  function test_muleTransfer_cannotPermanentlyUnlockKycToken() public {
    uint32 tokenId = 1;
    _seedLock(tokenId, unverified, KYC_LEVEL);

    // Unverified owner cannot withdraw
    vm.expectRevert(CawProfileMinter.KycRequired.selector);
    minter.checkWithdrawAllowed(tokenId, unverified);

    // Transfer NFT to KYC-verified mule; mule attempts to permanently clear the KYC gate
    profile.setOwner(tokenId, kycMule);
    vm.prank(kycMule);
    vm.expectRevert(CawProfileMinter.KycLevelCannotUnlock.selector);
    minter.unlockWithdraw(tokenId);

    // Lock state remains intact; transferring back to unverified user still blocks withdrawal
    assertEq(minter.withdrawKycLevel(tokenId), KYC_LEVEL);
    profile.setOwner(tokenId, unverified);
    vm.expectRevert(CawProfileMinter.KycRequired.selector);
    minter.checkWithdrawAllowed(tokenId, unverified);
  }

  function test_kycUser_withdrawsDynamically_andRevocationBlocksImmediately() public {
    uint32 tokenId = 2;
    _seedLock(tokenId, kycUser, KYC_LEVEL);

    // Verified owner can withdraw directly without calling unlockWithdraw()
    minter.checkWithdrawAllowed(tokenId, kycUser);

    // Permanent unlock is rejected
    vm.prank(kycUser);
    vm.expectRevert(CawProfileMinter.KycLevelCannotUnlock.selector);
    minter.unlockWithdraw(tokenId);

    // After Civic revokes/freezes kycUser, withdrawal is immediately blocked
    civic.setVerified(kycUser, CIVIC_NET, false);
    vm.expectRevert(CawProfileMinter.KycRequired.selector);
    minter.checkWithdrawAllowed(tokenId, kycUser);
  }

  function test_timelockLevel1_unlockWithdrawStillWorksAfter180Days() public {
    uint32 tokenId = 3;
    _seedLock(tokenId, unverified, TIMELOCK_LEVEL);

    vm.expectRevert(CawProfileMinter.WithdrawTimelocked.selector);
    minter.checkWithdrawAllowed(tokenId, unverified);

    vm.prank(unverified);
    vm.expectRevert("Timelock active");
    minter.unlockWithdraw(tokenId);

    vm.warp(1_700_000_000 + 180 days);
    vm.prank(unverified);
    minter.unlockWithdraw(tokenId);

    assertEq(minter.withdrawKycLevel(tokenId), 0);
    assertEq(minter.mintedAt(tokenId), 0);
    minter.checkWithdrawAllowed(tokenId, unverified);
  }

  function test_civicKycVerifier_rejectsZeroAddress() public {
    vm.expectRevert("Zero civic");
    new CivicKycVerifier(address(0), CIVIC_NET);

    assertTrue(verifier.isVerified(kycUser));
    assertFalse(verifier.isVerified(unverified));
  }
}
