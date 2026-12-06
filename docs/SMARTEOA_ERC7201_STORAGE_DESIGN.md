# SmartEOA Storage Layout & ERC-7201 Namespacing (Design Note — Draft for Discussion)

- **Status**: Design note only (no contract or runtime changes in this PR).
- **Baseline commit**: `97cd13f3` (`master`)
- **Related open PRs**: `#307` (`SmartEOA.initialize` EOA signature), `#352` (WebAuthn `UP`/`UV`), `#353` (storage-layout regression test), `#438` (off-chain storage reads).

---

## 1. Measured Current Storage Layout & Comment Mismatch

Measured on `master` (`97cd13f3`) via `forge inspect SmartEOA storage-layout`:

| Variable | Type | Slot | Byte Offset | Bytes |
| --- | --- | ---: | ---: | ---: |
| `initialized` | `bool` | `0` | `0` | `1` |
| `ecdsaFallback` | `address` | `0` | `1` | `20` |
| `passkeyPubkeys` | `mapping(bytes32 => struct SmartEOA.PasskeyEntry)` | `1` | `0` | `32` |
| `passkeyHashes` | `bytes32[]` | `2` | `0` | `32` |
| `nonces` | `mapping(address => mapping(uint8 => uint256))` | `3` | `0` | `32` |
| `managementNonce` | `uint256` | `4` | `0` | `32` |
| `executeNonce` | `uint256` | `5` | `0` | `32` |

### Comment vs. Actual Packing Mismatch (`SmartEOA.sol` L103–126)

`solidity/contracts/SmartEOA.sol` currently documents:
- `Slot 0: initialized` (L103)
- `Slot 1: ecdsaFallback` (L109)
- `Slot 2: passkeyPubkeys` (L115)

Because Solidity tightly packs adjacent value types (`bool` = 1 byte, `address` = 20 bytes) into a single 32-byte word, `initialized` (offset 0) and `ecdsaFallback` (offset 1) both live in **Slot 0**, shifting every subsequent variable down by one slot (`passkeyPubkeys` is Slot 1, `passkeyHashes` is Slot 2, ..., `executeNonce` is Slot 5). Any off-chain tool or migration script relying on the comments rather than `forge inspect` would read the wrong slots.

In particular, the inline comment at L106–107 states that `initialized` and `ecdsaFallback` are declared separately and "not relied upon to pack into a single slot", which gives false reassurance — Solidity packs adjacent `bool` + `address` into Slot 0 automatically regardless of separate declarations.

---

## 2. EIP-7702 Storage Collision Risks (Why This Matters Before Mainnet)

Under EIP-7702, storage belongs to the delegating EOA itself rather than the delegate contract, and re-delegating an EOA to a new implementation does **not** clear existing storage slots.

`SmartEOA` currently uses sequential slots `0..5`. If a user brings an EOA that was previously delegated to another EIP-7702 wallet implementation (which typically also uses low sequential slots `0..N`), leftover state in slots `0..5` collides directly with `SmartEOA`:

- **Slot 0 (`initialized` at byte 0, `ecdsaFallback` at bytes 1..20)**:
  - A non-zero low byte causes `initialize()` to permanently revert with `AlreadyInitialized()`.
  - Non-zero bytes 1..20 are read as `ecdsaFallback` (Population B's primary recovery anchor), potentially granting recovery authority to an unintended address or locking recovery.
- **Slot 2 (`passkeyHashes` array length)**:
  - Residual non-zero data is interpreted as a huge `bytes32[]` length, causing O(N) loops such as `_activePasskeyCount()` to run out of gas (OOG).
- **Slots 4–5 (`managementNonce`, `executeNonce`)**:
  - Residual values directly corrupt these scalar counters, causing signature digest mismatches and availability failures for management or `executeBatch` calls (rather than signature forgery).
- **Slots 1 & 3 (`passkeyPubkeys`, `nonces` mapping bases)**:
  - Mapping base slots hold no data directly (entries live at `keccak256(key . slot)`), so collisions only occur if a prior delegate used a mapping at the same base slot with matching key derivation.

### Pre-Mainnet Asymmetry

The trigger condition is narrow (it only affects EOAs that already used a different EIP-7702 implementation before delegating to `SmartEOA`). However, the cost of addressing it is strongly asymmetric:
- **Before mainnet**: migrating to a namespaced storage root is low-cost and self-contained.
- **After mainnet**: every existing delegated EOA would have live state in slots `0..5`, making a storage-layout migration practically irreversible without complex per-EOA re-delegation and state migration.

---

## 3. Proposed Direction: ERC-7201 Namespaced Storage

Move all 7 state variables into a single ERC-7201 namespaced storage struct rooted at a deterministic pseudo-random slot derived from a CAW-specific namespace ID (for example, `caw.storage.SmartEOA.v1`):

```solidity
// Formula: keccak256(abi.encode(uint256(keccak256("caw.storage.SmartEOA.v1")) - 1)) & ~bytes32(uint256(0xff))
// Computed via `cast index-erc7201 "caw.storage.SmartEOA.v1"`:
bytes32 private constant SMARTEOA_STORAGE_LOCATION =
    0x4a1b1fb622e8c0557c9f3bfe5993770e0a04c7d294aa6526beacd967c7c4dd00;

/// @custom:storage-location erc7201:caw.storage.SmartEOA.v1
struct SmartEOAStorage {
    bool initialized;
    address ecdsaFallback;
    mapping(bytes32 => PasskeyEntry) passkeyPubkeys;
    bytes32[] passkeyHashes;
    mapping(address => mapping(uint8 => uint256)) nonces;
    uint256 managementNonce;
    uint256 executeNonce;
}

function _getSmartEOAStorage() private pure returns (SmartEOAStorage storage $) {
    assembly {
        $.slot := SMARTEOA_STORAGE_LOCATION
    }
}
```

Key properties:
- **Expected minimal runtime gas overhead (subject to benchmarking)**: `SMARTEOA_STORAGE_LOCATION` is a compile-time constant folded into slot offsets, though actual gas impact should be verified with benchmarks once implemented.
- **Clean future extensibility**: new fields append cleanly to the end of `SmartEOAStorage`, and future incompatible revisions can use a new namespace ID (`v2`) if ever needed. As a secondary benefit, isolating storage under a versioned namespace also leaves a clean foundation if `SmartEOA` later adds or transitions to new signature schemes (such as post-quantum verification once EVM precompiles mature) without colliding with existing EOA state.
- **Complementary to `#307`**: `#307` protects `initialize()` against front-running via an EOA signature, while ERC-7201 protects against pre-existing storage collisions from other EIP-7702 delegates. Both address distinct threat models.
- **Scope of isolation**: ERC-7201 avoids accidental collisions with sequential low-slot layouts and distinct namespaces. It does not prevent collisions if another delegate intentionally targets the same namespace ID or slot.

---

## 4. Coordination with Open PRs & Testnet Migration Options

This PR intentionally contains **no contract changes** because refactoring `SmartEOA` storage touches every state read/write and would directly conflict or interact with four open PRs:
- `#307` (`SmartEOA.initialize` EOA signature)
- `#352` (WebAuthn `UP`/`UV` checks)
- `#353` (storage-layout regression tests)
- `#438` (off-chain storage reads)

### Testnet Migration Options (if ERC-7201 is adopted)
- **Option A (Recommended pre-mainnet)**: Clean break on testnet — do not auto-migrate from legacy slots `0..5`. New delegations initialize cleanly in the ERC-7201 namespace, and existing testnet accounts re-register. Simple and easy to audit. The new implementation must exclusively read and write the ERC-7201 namespace; legacy sequential slots `0..5` must not be implicitly trusted or imported during initialization.
- **Option B**: Provide an explicit migration path from legacy slots `0..5`. This is significantly more complex because migration logic must strictly distinguish legitimate legacy `SmartEOA` state from arbitrary leftover data written by another EIP-7702 implementation.

### Alternative: Keep Current Sequential Layout
If `SmartEOA` keeps slots `0..5` as-is, the following mitigations are recommended before mainnet:
1. Explicitly document and enforce the assumption that only fresh/clean EOAs (with no prior EIP-7702 delegate state) are supported.
2. Detect existing third-party EIP-7702 delegations in the onboarding flow before delegating to `SmartEOA`.
3. Correct the slot comments in `SmartEOA.sol` L103–126 to match the actual `forge inspect` layout (`initialized` + `ecdsaFallback` packed in Slot 0).

---

## 5. Questions for Maintainer

1. Do you want to migrate `SmartEOA` to ERC-7201 namespaced storage before mainnet, or keep the current sequential layout (`slots 0..5`)?
2. If migrating to ERC-7201:
   - Should the implementation PR be sequenced after `#307` / `#352` / `#353` / `#438` land?
   - Is **Option A** (clean initialization in the new namespace, testnet users re-register) acceptable?
