// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Minimal interface to CawProfile used ONLY for the auth-fee propagation
///      callout. Typed as a narrow interface so CawNetworkManager doesn't need
///      to import the full CawProfile ABI (saving bytecode and avoiding a
///      circular-import risk). CawNetworkManager calls this externally and
///      forwards msg.value so CawProfile can pay the LZ fee.
interface ICawProfileForAuthFeePropagation {
  function broadcastAllowFreeAuth(uint32 networkId, uint32 lzDestId, uint256 lzTokenAmount) external payable;
}

/// @dev Same narrow-interface pattern, for the tip-target propagation callout.
interface ICawProfileForTipTargetPropagation {
  function broadcastTipTarget(uint32 networkId, uint32 lzDestId, uint256 lzTokenAmount) external payable;
}

/// @dev Narrow view interface for checking unwithdrawn accrued fees before
///      releasing a retired feeAddress back to the open pool.
interface ICawProfileAccruedFees {
  function accruedFees(address feeAddress) external view returns (uint256);
}

struct CawNetwork {
  uint32 id;
  uint32 storageChainEid; // The L2 chain where this network's actions are processed
  string name;
  address feeAddress;
  address ownerAddress;
  uint256 withdrawFee;
  uint256 depositFee;
  uint256 mintFee;
  uint256 authFee;
  // Block at which this network was created, so indexers can scope their
  // historical event scan to [creationBlock, current] instead of scanning
  // the entire contract history. Set once in createNetwork(); never changes.
  uint256 creationBlock;
  // Per-fee upper bounds. Each ceiling is set once at createNetwork() time and
  // can only be *lowered* via lowerXFeeCeiling() — never raised. The
  // corresponding fee setter rejects values that would exceed that fee's
  // ceiling, so a network owner can publicly commit to e.g.
  // "mint stays free forever" (mintFeeCeiling=0) independently of the other
  // fee categories.
  //
  // @dev Indexers: the NetworkCreated event payload carries all four ceilings
  //      via this struct. lowerXFeeCeiling events carry old+new ceiling for
  //      each category separately.
  uint256 withdrawFeeCeiling;
  uint256 depositFeeCeiling;
  uint256 authFeeCeiling;
  uint256 mintFeeCeiling;
  // ETH-denominated validator tip target (wei). The oracle on L2 converts
  // this to CAW; session-signed actions pay min(networkTipCAW, userCeiling).
  // tipCeilingWei is set once at createNetwork and can only decrease.
  uint256 tipTargetWei;
  uint256 tipCeilingWei;
}

/**
 * @title CawNetworkManager
 * @notice Registry of networks and their per-instance API endpoints.
 * @dev Replication destinations used to live here too — pushed to L2 over LayerZero
 *      via CawProfile. That is gone. Per-validator replication targets are now
 *      configuration on the validator (REPLICATE_NETWORK_IDS env), not chain state.
 *      The on-chain part is just identity, fees, owner, storageChainEid, and
 *      instance registry.
 *
 * @dev Audit-trail tags in this contract (e.g. "H-N", "M-N", "Round N",
 *      "Audit fix") mark reviewed findings.
 */
contract CawNetworkManager {

  address public immutable buyAndBurnAddress;

  /// @dev Deployer address. Gates setCawProfile so only the original deployer
  ///      can wire in CawProfile — prevents a front-runner from setting a
  ///      malicious address during the deploy-then-wire window.
  address private immutable _deployer;

  /// @notice CawProfile address used to propagate authFee 0/non-zero state
  ///         to L2 via broadcastAllowFreeAuth. Set exactly once via
  ///         setCawProfile() after both contracts are deployed.
  address public cawProfile;
  /// @dev One-shot guard for setCawProfile. Once set, cawProfile is permanent.
  bool private _cawProfileSet;

  /// @notice CawProfileMinter address. Wired once via setMinter() after deploy
  ///         (deployer-gated, one-shot). Only the Minter may flag a sponsored
  ///         mint as deposit-fee-exempt (Layer 2). Permanent once set.
  address public minter;
  bool private _minterSet;

  /// @dev Transient deposit-fee-exemption flag (Layer 2 authorized sponsors).
  ///      Holds `networkId + 1` (so 0 = "no exemption pending") set by the Minter
  ///      immediately before CawProfile.mintAndDeposit when the resolved sponsor
  ///      is authorized; getDepositFeeAndAddress returns fee 0 for that network
  ///      while set; the Minter clears it right after the mint. Lifetime is one
  ///      synchronous mint call — it cannot leak across transactions.
  uint32 private _feeExemptNetworkPlusOne;

  uint32 public nextNetworkId = 1;
  mapping(uint32 => CawNetwork) public networks;

  // Per-network lockdown flags. A network owner can independently freeze fee
  // changes, ownership changes, or both. This lets a network commit to "trust
  // minimized" status (renounce-equivalent) while keeping access to the gas
  // override below — necessary because the protocol has no admin to fix
  // future cross-chain gas miscalibrations.
  mapping(uint32 => bool) public networkFeesLocked;
  mapping(uint32 => bool) public networkOwnershipLocked;

  // Per-network, per-selector additive gas override for cross-chain LZ
  // messages. CawProfile reads this and adds it on top of the hardcoded
  // gasLimitFor baseline. Strictly ratcheting (only goes up), hard-capped
  // at MAX_GAS_OVERRIDE so a compromised network owner can't grief their
  // users with arbitrarily expensive messages.
  //
  // Why per-network (not global): grief surface is bounded to a single
  // network's users, not the whole protocol. Each network owner has skin in
  // the game (their own users) so they're the right party to tune this.
  mapping(uint32 => mapping(bytes4 => uint128)) public networkGasOverride;

  /// @notice Hard cap on additive gas override per network per selector. Sized
  ///         so the worst-case grief is "cross-chain fees on this network are
  ///         higher" — bounded in dollar terms to fractions of a cent at
  ///         typical L2 gas prices.
  uint128 public constant MAX_GAS_OVERRIDE = 100_000;

  /// @notice Protocol-wide cap on tipCeilingWei at network creation.
  ///         ~$0.01 per action at ETH = $2 000. Networks on cheap L2s (Base)
  ///         lower their own ceiling; this cap is a sanity guardrail.
  uint256 public constant MAX_TIP_TARGET_WEI = 5e12;

  /// @notice Emitted when a network is created. The `network` payload includes
  ///         all four per-fee ceilings (withdrawFeeCeiling, depositFeeCeiling,
  ///         authFeeCeiling, mintFeeCeiling) set at creation time. Indexers that
  ///         previously read a single `feeCeiling` field must be updated to read
  ///         the four individual ceiling fields from this struct.
  event NetworkCreated(uint32 indexed networkId, CawNetwork network);
  event NetworkFeesLocked(uint32 indexed networkId);
  event NetworkOwnershipLocked(uint32 indexed networkId);
  event NetworkGasOverrideSet(uint32 indexed networkId, bytes4 indexed selector, uint128 newAmount);
  /// @notice Emitted on every per-fee setter (setWithdrawFee/setDepositFee/setAuthFee/
  ///         setMintFee). `feeType` is a stable string label so a single event can carry
  ///         every fee category — cheaper than four separate events for an admin-only
  ///         path that fires rarely. setFeeAddress has its own event (FeeAddressUpdated).
  event NetworkFeeUpdated(uint32 indexed networkId, string feeType, uint256 newFee);
  /// @notice Emitted whenever a network owner ratchets a specific fee ceiling down.
  ///         Each ceiling is monotonically non-increasing post-creation, so indexers
  ///         can rely on the latest event being the current ceiling for that fee type.
  event WithdrawFeeCeilingLowered(uint32 indexed networkId, uint256 oldCeiling, uint256 newCeiling);
  event DepositFeeCeilingLowered(uint32 indexed networkId, uint256 oldCeiling, uint256 newCeiling);
  event AuthFeeCeilingLowered(uint32 indexed networkId, uint256 oldCeiling, uint256 newCeiling);
  event MintFeeCeilingLowered(uint32 indexed networkId, uint256 oldCeiling, uint256 newCeiling);
  event TipCeilingLowered(uint32 indexed networkId, uint256 oldCeiling, uint256 newCeiling);

  // ============================================
  // INSTANCE REGISTRY
  // ============================================
  // Permissionless instance registration. Anyone can register an API+validator
  // instance for any network. Details (apiUrl, validatorAddress) live in events
  // to minimize L1 gas costs. Minimal storage tracks ownership for updates.

  uint32 public nextInstanceId = 1;
  mapping(uint32 => address) public instanceOwner;
  mapping(uint32 => bool) public instanceActive;

  event InstanceRegistered(uint32 indexed instanceId, uint32 indexed networkId, address indexed owner, string apiUrl, address validatorAddress);
  event InstanceUpdated(uint32 indexed instanceId, string apiUrl, address validatorAddress);
  event InstanceDeactivated(uint32 indexed instanceId);
  event InstanceActivated(uint32 indexed instanceId);

  /// @notice Emitted once when CawProfile is wired in via setCawProfile().
  event CawProfileSet(address cawProfile);

  constructor(address _buyAndBurn) {
    buyAndBurnAddress = _buyAndBurn;
    _deployer = msg.sender;
  }

  /// @notice One-shot setter for the CawProfile address. Only callable by the
  ///         original deployer (captured in constructor) — prevents a front-runner
  ///         from setting a malicious address during the deploy-then-wire window.
  ///         After the first successful call, cawProfile is permanent.
  ///
  ///         broadcastAllowFreeAuth on CawProfile reads NetworkManager.getAuthFee
  ///         on-chain (cannot lie), so the deployer gate is the only privilege
  ///         this function needs.
  function setCawProfile(address _cawProfile) external {
    require(msg.sender == _deployer, "Not deployer");
    require(!_cawProfileSet, "CawProfile already set");
    require(_cawProfile != address(0), "Zero address");
    _cawProfileSet = true;
    cawProfile = _cawProfile;
    emit CawProfileSet(_cawProfile);
  }

  /// @notice One-shot, deployer-gated wiring of the Minter address (mirrors
  ///         setCawProfile). Only the Minter may set the Layer-2 fee-exempt flag.
  function setMinter(address _minter) external {
    require(msg.sender == _deployer, "Not deployer");
    require(!_minterSet, "Minter already set");
    require(_minter != address(0), "Zero address");
    _minterSet = true;
    minter = _minter;
  }

  /// @notice Minter-gated: flag that the imminent CawProfile.mintAndDeposit for
  ///         `networkId` is by an AUTHORIZED sponsor, so its deposit fee is 0.
  ///         The Minter verifies isAuthorizedSponsor before calling this, then
  ///         calls clearDepositFeeExempt right after the mint. The flag holds
  ///         networkId+1; getDepositFeeAndAddress consumes it (returns fee 0).
  function flagDepositFeeExempt(uint32 networkId) external {
    require(msg.sender == minter, "Not minter");
    _feeExemptNetworkPlusOne = networkId + 1;
  }

  /// @notice Minter-gated: clear the transient exemption flag after the mint.
  function clearDepositFeeExempt() external {
    require(msg.sender == minter, "Not minter");
    _feeExemptNetworkPlusOne = 0;
  }

  /// @dev When the authFee crosses the 0/non-zero boundary, propagate the new
  ///      allowFreeAuth state to L2 via CawProfile.broadcastAllowFreeAuth.
  ///      At both short-circuit paths (within-bucket change or pre-wire), any
  ///      attached msg.value is refunded to msg.sender rather than being stuck
  ///      in the contract.
  function _maybeBroadcastFreeAuth(uint32 networkId, bool wasZero, bool isZero) internal {
    if (wasZero == isZero) {
      _refundIfAny();
      return;
    }
    address cp = cawProfile;
    if (cp == address(0)) {
      _refundIfAny();
      return;
    }
    uint32 destEid = networks[networkId].storageChainEid;
    ICawProfileForAuthFeePropagation(cp).broadcastAllowFreeAuth{value: msg.value}(networkId, destEid, 0);
  }

  /// @dev Push the current tipTargetWei to L2 on every change. Refunds msg.value
  ///      when CawProfile isn't wired yet (pre-link state) so callers don't lose
  ///      ETH attached for the LZ fee. Mirrors _maybeBroadcastFreeAuth.
  function _broadcastTipTarget(uint32 networkId) internal {
    address cp = cawProfile;
    if (cp == address(0)) {
      _refundIfAny();
      return;
    }
    uint32 destEid = networks[networkId].storageChainEid;
    ICawProfileForTipTargetPropagation(cp).broadcastTipTarget{value: msg.value}(networkId, destEid, 0);
  }

  /// @dev Refund msg.value to msg.sender when a broadcast short-circuits.
  ///      Uses .call to avoid gas-limit issues with contract receivers.
  ///      Only called at short-circuit paths where no LZ fee is consumed.
  function _refundIfAny() private {
    if (msg.value == 0) return;
    (bool ok, ) = msg.sender.call{value: msg.value}("");
    require(ok, "Refund failed");
  }

  modifier onlyNetworkOwner(uint32 networkId) {
    require(networks[networkId].ownerAddress == msg.sender, "Not the owner");
    _;
  }

  /// @dev Owner check + reverts if the network has locked fee changes.
  modifier onlyNetworkOwnerNotFeeLocked(uint32 networkId) {
    require(networks[networkId].ownerAddress == msg.sender, "Not the owner");
    require(!networkFeesLocked[networkId], "Fees locked");
    _;
  }

  /// @dev Owner check + reverts if the network has locked ownership transfer.
  modifier onlyNetworkOwnerNotOwnershipLocked(uint32 networkId) {
    require(networks[networkId].ownerAddress == msg.sender, "Not the owner");
    require(!networkOwnershipLocked[networkId], "Ownership locked");
    _;
  }

  // ============================================
  // NETWORK MANAGEMENT
  // ============================================

  function getNetwork(uint32 networkId) public view returns (CawNetwork memory) {
    return networks[networkId];
  }

  function getNetworkOwner(uint32 networkId) public view returns (address) {
    return networks[networkId].ownerAddress;
  }

  function getMintFee(uint32 networkId) public view returns (uint256) {
    return networks[networkId].mintFee;
  }

  function getAuthFee(uint32 networkId) public view returns (uint256) {
    return networks[networkId].authFee;
  }

  function getDepositFee(uint32 networkId) public view returns (uint256) {
    return networks[networkId].depositFee;
  }

  function getWithdrawFee(uint32 networkId) public view returns (uint256) {
    return networks[networkId].withdrawFee;
  }

  /// @dev True iff a network has been registered at this id. createNetwork sets
  ///      the struct's `id` to the same nonzero networkId; an unregistered slot
  ///      reads back as the zero struct so id == 0 => not registered.
  function _networkExists(uint32 networkId) internal view returns (bool) {
    return networks[networkId].id != 0;
  }

  function getMintFeeAndAddress(uint32 networkId) public view returns (uint256, address) {
    require(_networkExists(networkId), "Network does not exist");
    CawNetwork storage network = networks[networkId];
    return (network.mintFee, network.feeAddress);
  }

  function getAuthFeeAndAddress(uint32 networkId) public view returns (uint256, address) {
    require(_networkExists(networkId), "Network does not exist");
    CawNetwork storage network = networks[networkId];
    return (network.authFee, network.feeAddress);
  }

  function getDepositFeeAndAddress(uint32 networkId) public view returns (uint256, address) {
    require(_networkExists(networkId), "Network does not exist");
    CawNetwork storage network = networks[networkId];
    // Layer 2: authorized-sponsor exemption. The Minter set this flag for
    // exactly this mint after verifying the resolved sponsor is authorized;
    // return a 0 deposit fee. feeAddress is still returned (payFee(0, addr) is
    // a no-op). The Minter clears the flag immediately after the mint.
    if (_feeExemptNetworkPlusOne == networkId + 1) {
      return (0, network.feeAddress);
    }
    return (network.depositFee, network.feeAddress);
  }

  function getWithdrawFeeAndAddress(uint32 networkId) public view returns (uint256, address) {
    require(_networkExists(networkId), "Network does not exist");
    CawNetwork storage network = networks[networkId];
    return (network.withdrawFee, network.feeAddress);
  }

  /**
   * @dev Creates a new CawNetwork with the caller as the owner.
   *      Initial fees are set equal to their respective ceilings. Operators
   *      lower fees via setWithdrawFee / setDepositFee / setAuthFee /
   *      setMintFee after creation. Ceilings can only be lowered (never raised)
   *      via lowerWithdrawFeeCeiling / lowerDepositFeeCeiling /
   *      lowerAuthFeeCeiling / lowerMintFeeCeiling.
   *
   *      Pass 0 for a ceiling to publicly commit to a permanently-free fee
   *      in that category. The initial fee for that category is also set to 0.
   *
   * @param name         Human-readable network name.
   * @param feeAddress   Address that receives fees for this network.
   * @param storageChainEid  LayerZero EID of the L2 where this network's actions
   *                         are processed.
   * @param withdrawFeeCeiling  Upper bound on withdrawFee, forever.
   * @param depositFeeCeiling   Upper bound on depositFee, forever.
   * @param authFeeCeiling      Upper bound on authFee, forever.
   * @param mintFeeCeiling      Upper bound on mintFee, forever.
   * @param tipCeilingWei       ETH-denominated tip ceiling (<= MAX_TIP_TARGET_WEI).
   *                            tipTargetWei starts at this value; both can only decrease.
   */
  function createNetwork(
    string calldata name,
    address feeAddress,
    uint32 storageChainEid,
    uint256 withdrawFeeCeiling,
    uint256 depositFeeCeiling,
    uint256 authFeeCeiling,
    uint256 mintFeeCeiling,
    uint256 tipCeilingWei
  ) public payable {
    require(storageChainEid > 0, "Storage chain required");
    require(bytes(name).length > 0, "Name required");
    require(feeAddress != address(0), "Fee address required");
    // Audit fix H-1: feeAddress == buyAndBurn causes payFee to
    // credit buyAndBurn twice per fee event; _withdrawFees then underflows
    // when subtracting protocolAmount from the already-zeroed slot → locked.
    require(feeAddress != buyAndBurnAddress, "Fee address is buyAndBurn");
    address existingOwner = feeAddressOwner[feeAddress];
    require(existingOwner == address(0) || existingOwner == msg.sender, "Fee address in use");
    feeAddressOwner[feeAddress] = msg.sender;
    feeAddressCount[feeAddress]++;
    require(tipCeilingWei <= MAX_TIP_TARGET_WEI, "tip ceiling above protocol cap");
    networks[nextNetworkId] = CawNetwork({
      id: nextNetworkId,
      storageChainEid: storageChainEid,
      name: name,
      feeAddress: feeAddress,
      ownerAddress: msg.sender,
      withdrawFee: withdrawFeeCeiling,
      depositFee: depositFeeCeiling,
      authFee: authFeeCeiling,
      mintFee: mintFeeCeiling,
      creationBlock: block.number,
      withdrawFeeCeiling: withdrawFeeCeiling,
      depositFeeCeiling: depositFeeCeiling,
      authFeeCeiling: authFeeCeiling,
      mintFeeCeiling: mintFeeCeiling,
      tipTargetWei: tipCeilingWei,
      tipCeilingWei: tipCeilingWei
    });

    emit NetworkCreated(nextNetworkId, networks[nextNetworkId]);
    uint32 createdId = nextNetworkId;
    nextNetworkId++;
    // Broadcast initial tip target to L2 if CawProfile is already wired.
    // In the typical deploy sequence, createNetwork runs before setCawProfile,
    // so this is a no-op + msg.value refund at creation time. The Network
    // owner can call setTipTarget(networkId, tipCeilingWei) post-link to push.
    _broadcastTipTarget(createdId);
  }

  /**
   * @dev Changes the owner of a network. Only callable by the current owner.
   * @param networkId The ID of the network.
   * @param newOwner The address of the new owner.
   */
  function changeOwner(uint32 networkId, address newOwner) public onlyNetworkOwnerNotOwnershipLocked(networkId) {
    require(newOwner != address(0), "Zero address");
    address oldOwner = networks[networkId].ownerAddress;
    if (newOwner != oldOwner) {
      address feeAddr = networks[networkId].feeAddress;
      require(feeAddressCount[feeAddr] == 1, "Shared fee address");
      feeAddressOwner[feeAddr] = newOwner;
    }
    networks[networkId].ownerAddress = newOwner;
  }

  /**
  * @dev Sets the withdraw fee for a network. Only callable by the owner.
  * @param networkId The ID of the network.
    * @param fee The new withdraw fee.
      */
  function setWithdrawFee(uint32 networkId, uint256 fee) public onlyNetworkOwnerNotFeeLocked(networkId) {
    require(fee <= networks[networkId].withdrawFeeCeiling, "fee exceeds ceiling");
    networks[networkId].withdrawFee = fee;
    emit NetworkFeeUpdated(networkId, "withdraw", fee);
  }

  /**
   * @dev Sets the auth fee for a network. Only callable by the owner.
   * @param networkId The ID of the network.
   * @param fee The new auth fee.
   */
  function setAuthFee(uint32 networkId, uint256 fee) public payable onlyNetworkOwnerNotFeeLocked(networkId) {
    require(fee <= networks[networkId].authFeeCeiling, "fee exceeds ceiling");
    bool wasZero = networks[networkId].authFee == 0;
    networks[networkId].authFee = fee;
    emit NetworkFeeUpdated(networkId, "auth", fee);
    _maybeBroadcastFreeAuth(networkId, wasZero, fee == 0);
  }

  /**
   * @dev Sets the deposit fee for a network. Only callable by the owner.
   * @param networkId The ID of the network.
   * @param fee The new deposit fee.
   */
  function setDepositFee(uint32 networkId, uint256 fee) public onlyNetworkOwnerNotFeeLocked(networkId) {
    require(fee <= networks[networkId].depositFeeCeiling, "fee exceeds ceiling");
    networks[networkId].depositFee = fee;
    emit NetworkFeeUpdated(networkId, "deposit", fee);
  }

  // ── Authorized sponsors (Layer 2: open sponsored mint fee exemption) ────────
  // A per-network set of sponsor addresses whose sponsored mints are exempt from
  // the deposit fee. Set by the NETWORK OWNER — the same category as the fee
  // setters above (a tenant parameter, not a protocol privilege; the core
  // contracts stay ownerless). Default empty = behaves exactly as before.
  //
  // SECURITY: the exemption is keyed to the Minter-RESOLVED sponsor address
  // (CawProfileMinter resolves `_msgSender().code.length==0 ? _msgSender() :
  // tx.origin`, then sets it on CawProfile, which checks it here). It is NEVER
  // keyed on a raw tx.origin or a caller-supplied field — only the network's
  // own authorized addresses get the exemption, so a self-sponsoring attacker
  // (who is not in this set) pays the normal fee.
  mapping(uint32 => mapping(address => bool)) private _authorizedSponsors;

  // Per-feeAddress ownership & reference count (append-only after slot 9).
  // Prevents another owner from pointing a dummy network at a victim's feeAddress
  // and calling CawProfile.withdrawFeesFor(attackerNetId, 0) to sandwich-drain fees.
  mapping(address => address) public feeAddressOwner;
  mapping(address => uint256) public feeAddressCount;

  event AuthorizedSponsorSet(uint32 indexed networkId, address indexed sponsor, bool authorized);

  // Audit fix L2-SPONSOR-1: gate sponsor management on onlyNetworkOwner,
  // NOT onlyNetworkOwnerNotFeeLocked. Sponsor management is an operational-security
  // concern (rotate/revoke a compromised sponsor key) independent of fee policy.
  // Fee-lock freezes fee VALUES + the fee address; it must not freeze the ability
  // to revoke a leaked sponsor key, or a fee-locked network could never stop a
  // compromised sponsor from minting fee-exempt forever.
  function addAuthorizedSponsor(uint32 networkId, address sponsor) external onlyNetworkOwner(networkId) {
    require(sponsor != address(0), "zero sponsor");
    _authorizedSponsors[networkId][sponsor] = true;
    emit AuthorizedSponsorSet(networkId, sponsor, true);
  }

  function removeAuthorizedSponsor(uint32 networkId, address sponsor) external onlyNetworkOwner(networkId) {
    _authorizedSponsors[networkId][sponsor] = false;
    emit AuthorizedSponsorSet(networkId, sponsor, false);
  }

  function isAuthorizedSponsor(uint32 networkId, address sponsor) external view returns (bool) {
    return _authorizedSponsors[networkId][sponsor];
  }

  function setMintFee(uint32 networkId, uint256 fee) public onlyNetworkOwnerNotFeeLocked(networkId) {
    require(fee <= networks[networkId].mintFeeCeiling, "fee exceeds ceiling");
    networks[networkId].mintFee = fee;
    emit NetworkFeeUpdated(networkId, "mint", fee);
  }

  /**
   * @dev Set all four fees in a single call. Useful for periodic price-pegged adjustments.
   *      Only callable by the network owner.
   * @param networkId The ID of the network.
   * @param withdrawFee New withdraw fee
   * @param depositFee New deposit fee
   * @param authFee New auth fee
   * @param mintFee New mint fee
   */
  function setFees(uint32 networkId, uint256 withdrawFee, uint256 depositFee, uint256 authFee, uint256 mintFee) public payable onlyNetworkOwnerNotFeeLocked(networkId) {
    CawNetwork storage network = networks[networkId];
    require(withdrawFee <= network.withdrawFeeCeiling, "fee exceeds ceiling");
    require(depositFee <= network.depositFeeCeiling, "fee exceeds ceiling");
    require(authFee <= network.authFeeCeiling, "fee exceeds ceiling");
    require(mintFee <= network.mintFeeCeiling, "fee exceeds ceiling");
    bool wasZero = network.authFee == 0;
    network.withdrawFee = withdrawFee;
    network.depositFee = depositFee;
    network.authFee = authFee;
    network.mintFee = mintFee;
    // One event per category — same shape as the per-fee setters so indexers
    // can treat setFees and setWithdrawFee/setAuthFee/etc. uniformly.
    emit NetworkFeeUpdated(networkId, "withdraw", withdrawFee);
    emit NetworkFeeUpdated(networkId, "deposit", depositFee);
    emit NetworkFeeUpdated(networkId, "auth", authFee);
    emit NetworkFeeUpdated(networkId, "mint", mintFee);
    _maybeBroadcastFreeAuth(networkId, wasZero, authFee == 0);
  }

  /// @dev Audit fix ACCT-1: fees are accrued per-ADDRESS in
  ///      CawProfile.accruedFees, and CawProfile.withdrawFees() lets ANY address
  ///      pull its own accrued balance at any time — independent of whether it is
  ///      still the network's current feeAddress. So rotating feeAddress here does
  ///      NOT orphan the old address's fees: the old address keeps its claim and
  ///      can withdraw whenever it wants. Draining the old address first is
  ///      deliberately NOT required — that would let a non-withdrawing old address
  ///      block fee-address changes. The only
  ///      unrecoverable case is an old feeAddress that is a contract which can
  ///      neither call withdrawFees nor receive the swapped CAW — an operator
  ///      self-inflicted edge, not a protocol fund risk. Operators SHOULD pull
  ///      via withdrawFees before retiring an address.
  function setFeeAddress(uint32 networkId, address feeAddress) public onlyNetworkOwnerNotFeeLocked(networkId) {
    // createNetwork enforces non-zero feeAddress; mirror it here so a
    // network owner can't accidentally (or maliciously) zero it out and
    // break payFee accounting (CAW.transfer to address(0) reverts on
    // standard ERC-20s, stranding the network's accrued fees forever).
    // Audit fix CCM-1.
    require(feeAddress != address(0), "Fee address required");
    // Audit fix H-1: mirror the buyAndBurn guard from createNetwork.
    require(feeAddress != buyAndBurnAddress, "Fee address is buyAndBurn");
    address oldFeeAddress = networks[networkId].feeAddress;
    if (feeAddress != oldFeeAddress) {
      address targetOwner = feeAddressOwner[feeAddress];
      require(targetOwner == address(0) || targetOwner == msg.sender, "Fee address in use");
      if (--feeAddressCount[oldFeeAddress] == 0 && _canReleaseFeeAddress(oldFeeAddress)) {
        delete feeAddressOwner[oldFeeAddress];
      }
      feeAddressOwner[feeAddress] = msg.sender;
      feeAddressCount[feeAddress]++;
      networks[networkId].feeAddress = feeAddress;
    }
  }

  function _canReleaseFeeAddress(address feeAddr) internal view returns (bool) {
    if (feeAddressCount[feeAddr] != 0) return false;
    if (cawProfile == address(0) || cawProfile.code.length == 0) return false;
    try ICawProfileAccruedFees(cawProfile).accruedFees(feeAddr) returns (uint256 bal) {
      return bal == 0;
    } catch {
      return false;
    }
  }

  /// @notice Permissionlessly release a retired feeAddress once its accrued fee
  ///         balance on CawProfile has been drained to zero.
  function releaseUnusedFeeAddress(address feeAddr) external {
    require(feeAddressOwner[feeAddr] != address(0), "Not bound");
    require(_canReleaseFeeAddress(feeAddr), "Fee address in use or has accrued fees");
    delete feeAddressOwner[feeAddr];
  }

  /**
   * @notice Lower the withdraw fee ceiling for a network. Strictly monotonic:
   *         the new ceiling must be **less than** the current ceiling, and must
   *         not drop below the currently-set withdrawFee (otherwise the existing
   *         fee would become retroactively illegal).
   * @dev Subject to the same owner + fee-lock gate as the per-fee setters.
   * @param networkId  The ID of the network.
   * @param newCeiling The new upper bound on withdrawFee.
   */
  function lowerWithdrawFeeCeiling(uint32 networkId, uint256 newCeiling) public onlyNetworkOwnerNotFeeLocked(networkId) {
    CawNetwork storage network = networks[networkId];
    uint256 oldCeiling = network.withdrawFeeCeiling;
    require(newCeiling < oldCeiling, "must be lower");
    require(newCeiling >= network.withdrawFee, "below withdrawFee");
    network.withdrawFeeCeiling = newCeiling;
    emit WithdrawFeeCeilingLowered(networkId, oldCeiling, newCeiling);
  }

  /**
   * @notice Lower the deposit fee ceiling for a network. Strictly monotonic:
   *         the new ceiling must be **less than** the current ceiling, and must
   *         not drop below the currently-set depositFee.
   * @param networkId  The ID of the network.
   * @param newCeiling The new upper bound on depositFee.
   */
  function lowerDepositFeeCeiling(uint32 networkId, uint256 newCeiling) public onlyNetworkOwnerNotFeeLocked(networkId) {
    CawNetwork storage network = networks[networkId];
    uint256 oldCeiling = network.depositFeeCeiling;
    require(newCeiling < oldCeiling, "must be lower");
    require(newCeiling >= network.depositFee, "below depositFee");
    network.depositFeeCeiling = newCeiling;
    emit DepositFeeCeilingLowered(networkId, oldCeiling, newCeiling);
  }

  /**
   * @notice Lower the auth fee ceiling for a network. Strictly monotonic:
   *         the new ceiling must be **less than** the current ceiling, and must
   *         not drop below the currently-set authFee.
   * @param networkId  The ID of the network.
   * @param newCeiling The new upper bound on authFee.
   */
  function lowerAuthFeeCeiling(uint32 networkId, uint256 newCeiling) public onlyNetworkOwnerNotFeeLocked(networkId) {
    CawNetwork storage network = networks[networkId];
    uint256 oldCeiling = network.authFeeCeiling;
    require(newCeiling < oldCeiling, "must be lower");
    require(newCeiling >= network.authFee, "below authFee");
    network.authFeeCeiling = newCeiling;
    emit AuthFeeCeilingLowered(networkId, oldCeiling, newCeiling);
  }

  /**
   * @notice Lower the mint fee ceiling for a network. Strictly monotonic:
   *         the new ceiling must be **less than** the current ceiling, and must
   *         not drop below the currently-set mintFee.
   * @param networkId  The ID of the network.
   * @param newCeiling The new upper bound on mintFee.
   */
  function lowerMintFeeCeiling(uint32 networkId, uint256 newCeiling) public onlyNetworkOwnerNotFeeLocked(networkId) {
    CawNetwork storage network = networks[networkId];
    uint256 oldCeiling = network.mintFeeCeiling;
    require(newCeiling < oldCeiling, "must be lower");
    require(newCeiling >= network.mintFee, "below mintFee");
    network.mintFeeCeiling = newCeiling;
    emit MintFeeCeilingLowered(networkId, oldCeiling, newCeiling);
  }

  function getWithdrawFeeCeiling(uint32 networkId) public view returns (uint256) {
    return networks[networkId].withdrawFeeCeiling;
  }

  function getDepositFeeCeiling(uint32 networkId) public view returns (uint256) {
    return networks[networkId].depositFeeCeiling;
  }

  function getAuthFeeCeiling(uint32 networkId) public view returns (uint256) {
    return networks[networkId].authFeeCeiling;
  }

  function getMintFeeCeiling(uint32 networkId) public view returns (uint256) {
    return networks[networkId].mintFeeCeiling;
  }

  // ============================================
  // TIP TARGET (per-network, ETH-denominated)
  // ============================================

  function setTipTarget(uint32 networkId, uint256 target) public payable onlyNetworkOwnerNotFeeLocked(networkId) {
    require(target <= networks[networkId].tipCeilingWei, "target exceeds ceiling");
    networks[networkId].tipTargetWei = target;
    emit NetworkFeeUpdated(networkId, "tip", target);
    _broadcastTipTarget(networkId);
  }

  function lowerTipCeiling(uint32 networkId, uint256 newCeiling) public payable onlyNetworkOwnerNotFeeLocked(networkId) {
    CawNetwork storage n = networks[networkId];
    uint256 old = n.tipCeilingWei;
    require(newCeiling < old, "must be lower");
    require(newCeiling >= n.tipTargetWei, "below tipTarget");
    n.tipCeilingWei = newCeiling;
    emit TipCeilingLowered(networkId, old, newCeiling);
    // tipTargetWei doesn't change here (require above), so no broadcast needed.
    _refundIfAny();
  }

  function getTipTargetWei(uint32 networkId) external view returns (uint256) {
    return networks[networkId].tipTargetWei;
  }

  function getTipCeilingWei(uint32 networkId) external view returns (uint256) {
    return networks[networkId].tipCeilingWei;
  }

  // ============================================
  // LOCKDOWN
  // ============================================

  /// @notice Permanently freeze fee changes for this network. Cannot be undone.
  /// @dev After this, setWithdrawFee/setAuthFee/setDepositFee/setMintFee/
  ///      setFees/setFeeAddress all revert for this network. The gas override
  ///      remains tunable so the network can still respond to future LZ
  ///      gas miscalibrations.
  function lockNetworkFees(uint32 networkId) external onlyNetworkOwner(networkId) {
    networkFeesLocked[networkId] = true;
    emit NetworkFeesLocked(networkId);
  }

  /// @notice Permanently freeze ownership transfer for this network. Cannot
  ///         be undone. After this, changeOwner reverts for this network and
  ///         the current owner remains the gas-override controller forever.
  function lockNetworkOwnership(uint32 networkId) external onlyNetworkOwner(networkId) {
    networkOwnershipLocked[networkId] = true;
    emit NetworkOwnershipLocked(networkId);
  }

  // ============================================
  // GAS OVERRIDE (ratcheting, capped)
  // ============================================

  /// @notice Bump the additive cross-chain gas budget for a specific selector
  ///         on this network. Strictly ratcheting (newAmount > current) and
  ///         hard-capped at MAX_GAS_OVERRIDE.
  /// @dev Only the network owner can call. Stays callable even after
  ///      lockNetworkFees / lockNetworkOwnership — that's by design, this is
  ///      the recovery hatch the protocol relies on.
  function setGasOverride(uint32 networkId, bytes4 selector, uint128 newAmount)
    external onlyNetworkOwner(networkId)
  {
    require(newAmount > networkGasOverride[networkId][selector], "Must increase");
    require(newAmount <= MAX_GAS_OVERRIDE, "Above cap");
    networkGasOverride[networkId][selector] = newAmount;
    emit NetworkGasOverrideSet(networkId, selector, newAmount);
  }

  function gasOverride(uint32 networkId, bytes4 selector) external view returns (uint128) {
    return networkGasOverride[networkId][selector];
  }

  function getStorageChainEid(uint32 networkId) public view returns (uint32) {
    return networks[networkId].storageChainEid;
  }

  // ============================================
  // INSTANCE MANAGEMENT
  // ============================================
  // Permissionless: anyone can register an instance for any existing network.
  // All instance details (apiUrl, validatorAddress) are stored in events only.

  /**
   * @notice Register a new instance for a network. Permissionless.
   * @param networkId The network this instance serves (must exist)
   * @param apiUrl The public API endpoint URL
   * @param validatorAddress The wallet that submits txns and collects tips
   */
  function registerInstance(uint32 networkId, string calldata apiUrl, address validatorAddress) external returns (uint32) {
    require(networks[networkId].id != 0, "Network does not exist");
    require(bytes(apiUrl).length > 0, "API URL required");
    require(validatorAddress != address(0), "Validator address required");
    uint32 id = nextInstanceId++;
    instanceOwner[id] = msg.sender;
    instanceActive[id] = true;
    emit InstanceRegistered(id, networkId, msg.sender, apiUrl, validatorAddress);
    return id;
  }

  /**
   * @notice Update an instance's details. Only callable by instance owner.
   * @param instanceId The instance to update
   * @param apiUrl The new API endpoint URL
   * @param validatorAddress The new validator wallet address
   */
  function updateInstance(uint32 instanceId, string calldata apiUrl, address validatorAddress) external {
    require(instanceOwner[instanceId] == msg.sender, "Not instance owner");
    require(bytes(apiUrl).length > 0, "API URL required");
    require(validatorAddress != address(0), "Validator address required");
    emit InstanceUpdated(instanceId, apiUrl, validatorAddress);
  }

  /**
   * @notice Deactivate an instance. Only callable by instance owner.
   */
  function deactivateInstance(uint32 instanceId) external {
    require(instanceOwner[instanceId] == msg.sender, "Not instance owner");
    instanceActive[instanceId] = false;
    emit InstanceDeactivated(instanceId);
  }

  /**
   * @notice Reactivate an instance. Only callable by instance owner.
   */
  function activateInstance(uint32 instanceId) external {
    require(instanceOwner[instanceId] == msg.sender, "Not instance owner");
    instanceActive[instanceId] = true;
    emit InstanceActivated(instanceId);
  }
}
