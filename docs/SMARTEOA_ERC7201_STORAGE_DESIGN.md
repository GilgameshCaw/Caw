# SmartEOA Storage Layout & ERC-7201 Namespacing (Design Note — Draft for Discussion)

- **Status**: Design note only (no contract or runtime changes in this PR).
- **Baseline commit**: `97cd13f3` (`master`)
- **Related open PRs**: `#438` (direct storage-layout dependency), `#307` / `#352` (direct code overlap in `SmartEOA.sol`), `#353` (no direct modification to `SmartEOA.sol`; generic storage-layout regression harness).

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

Under EIP-7702, storage belongs to the delegating EOA itself rather than the delegate contract. Critically, **account storage persists both across re-delegation and after delegation removal** (clearing the `0xef0100...` delegation designator does **not** clear previously written storage slots).

`SmartEOA` currently uses sequential slots `0..5`. If a user brings an EOA that was previously delegated to another EIP-7702 wallet implementation (even if that prior delegation was later removed), leftover state in slots `0..5` collides directly with `SmartEOA`:

- **Slot 0 (`initialized` at byte 0, `ecdsaFallback` at bytes 1..20 — residual authorization state)**:
  - A non-zero low byte causes `initialize()` to permanently revert with `AlreadyInitialized()`.
  - `ecdsaFallback` is **not** recovery-only: in `SmartEOA`, it also holds authority over `isValidSignature` (ERC-1271 signature validation), `executeBatch` (arbitrary transaction execution / fund movement), and passkey management (`addPasskey`, `removePasskey`, `cancelPendingPasskey`, `rotateEcdsaFallback`). Consequently, a residual unintended address in bytes 1..20 can propagate across recovery, execution, and passkey administration (the concrete security impact depends on the provenance and who controls the residual address).
- **Slot 2 (`passkeyHashes` array length — residual array-length availability)**:
  - Residual non-zero data is interpreted as a huge `bytes32[]` length, causing O(N) passkey scans in both `_activePasskeyCount()` and `isValidSignature()` to run out of gas (OOG), breaking availability (DoS) for legitimate signers.
- **Slots 4–5 (`managementNonce`, `executeNonce` — residual nonce interpretation)**:
  - Clients that read `managementNonceOf()` / `executeNonceOf()` directly from on-chain state do not necessarily become immediately unusable solely due to a non-zero starting value. However, residual values break off-chain signing flows that assume a clean `nonce == 0` start, cause state confusion, and risk overflow/revert near `type(uint256).max`.
- **Slots 1 & 3 (`passkeyPubkeys`, `nonces` mapping bases)**:
  - Mapping base slots hold no data directly (entries live at `keccak256(key . slot)`), so collisions only occur if a prior delegate used a mapping at the same base slot with matching key derivation.

### Pre-Mainnet Asymmetry

The trigger condition is narrow (it only affects EOAs that previously executed under a different EIP-7702 implementation before delegating to `SmartEOA`). However, the cost of addressing it is strongly asymmetric:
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

### Authorization Lifecycle & Replay Across State Resets

**Storage isolation is not replay protection.** In the current `SmartEOA`, `_managementDigest`, `_executeDigest`, and `nonces[verifyingContract][actionType]` bind `(chainid, address(this), nonce, ...)` but do **not** bind the storage namespace, migration version, or delegate implementation address.

Consequently, if an EOA undergoes a state reset or clean re-initialization under Option A (fresh ERC-7201 namespace where `managementNonce`, `executeNonce`, and `nonces` start back at `0`) and re-registers the **same** `ecdsaFallback` or passkey, previously consumed signatures from the prior layout/version become replayable.

Storage isolation (ERC-7201) and cross-migration replay protection are therefore **separate design requirements**. Any implementation adopting ERC-7201 must explicitly pair it with one of:
1. **Domain separation in digests**: bind the storage namespace ID, migration version, or delegate implementation address into `_managementDigest` / `_executeDigest` (and any future signed payloads), **or**
2. **Mandatory key rotation on migration**: require rotating `ecdsaFallback` and passkeys when moving to a fresh namespace.

### ERC-7201 Trust Boundaries & Non-Goals

ERC-7201 mitigates accidental storage-slot collisions with sequential low-slot layouts and distinct namespaces, but by itself does **not** protect against:
1. **Authorization replay across state resets or namespace migrations** (addressed separately above).
2. **Intentional or accidental reuse of the same namespace ID** (`caw.storage.SmartEOA.v1`) by another delegate contract.
3. **Arbitrary storage writes by a malicious or compromised delegate** that an EOA authorizes.

---

## 4. Coordination with Open PRs & Testnet Migration Options

This PR intentionally contains **no contract changes** because refactoring `SmartEOA` storage interacts differently with four open PRs:

- **Direct storage-layout dependency**:
  - `#438`: `passkeyState.ts` and `SmartEOAStorageSlots.t.sol` read `SmartEOA` storage using fixed sequential slot assumptions; any ERC-7201 migration must update those slot calculations in lockstep.
- **Direct code overlap in `SmartEOA.sol`**:
  - `#307` (`SmartEOA.initialize` EOA signature) and `#352` (WebAuthn `UP`/`UV` checks) edit `SmartEOA.sol` directly, so merge ordering should be coordinated to avoid unnecessary rebases.
- **No direct modification to `SmartEOA.sol`**:
  - `#353` (generic storage-layout snapshot regression harness) does not modify `SmartEOA.sol` itself and is not a direct blocker; if `SmartEOA` is added to the snapshot suite later, its golden snapshot will reflect whichever layout lands.

### Testnet Migration Options (if ERC-7201 is adopted)
- **Option A (Recommended pre-mainnet)**: Clean break on testnet — do not auto-migrate from legacy slots `0..5`. New delegations initialize cleanly in the ERC-7201 namespace, and existing testnet accounts re-register (paired with the replay-protection requirement in Section 3). Simple and easy to audit. The new implementation must exclusively read and write the ERC-7201 namespace; legacy sequential slots `0..5` must not be implicitly trusted or imported during initialization.
- **Option B**: Provide an explicit migration path from legacy slots `0..5`. This is significantly more complex because migration logic must strictly distinguish legitimate legacy `SmartEOA` state from arbitrary leftover data written by another EIP-7702 implementation.

### Alternative (Option C): Keep Current Sequential Layout
If `SmartEOA` keeps slots `0..5` as-is, the following mitigations are recommended before mainnet, **with explicit awareness of their detection limits**:
1. Explicitly document and enforce the assumption that only fresh/clean EOAs (with no prior EIP-7702 delegate state) are supported.
2. Check for existing third-party EIP-7702 delegations (`0xef0100...`) and non-zero slots `0..5` during onboarding — **noting that this check is incomplete**:
   - Checking only for an active `0xef0100...` delegation designator does **not** guarantee clean storage, because storage persists after delegation removal.
   - Even direct inspection of scalar slots `0..5` cannot exhaustively verify the mapping regions (Slots 1 and 3, whose entries live at `keccak256(key . slot)`).
3. Correct the slot comments in `SmartEOA.sol` L103–126 to match the actual `forge inspect` layout (`initialized` + `ecdsaFallback` packed in Slot 0).

---

## 5. Questions for Maintainer

1. Do you want to migrate `SmartEOA` to ERC-7201 namespaced storage before mainnet, or keep the current sequential layout (`slots 0..5`)?
2. If migrating to ERC-7201:
   - Should the implementation PR be sequenced after `#307` / `#352` / `#438` land (with `#353` updated if `SmartEOA` is added to its snapshot list)?
   - Is **Option A** (clean initialization in the new namespace, testnet users re-register) acceptable?
   - For cross-migration replay protection, do you prefer **domain-separating the digests** (binding namespace ID / version / implementation address) or **enforcing key rotation** on migration?
