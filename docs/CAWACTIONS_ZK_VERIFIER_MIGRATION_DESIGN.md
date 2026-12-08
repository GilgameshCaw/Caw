# CawActions Immutable ZK Verifier Boundary & Future Migration Options (Design Note — Draft for Discussion)

- **Status**: Design note only (no contract or runtime changes in this PR).
- **Baseline commit**: `97cd13f3` (`master`)
- **Related open PRs (distinct scope, no overlap)**:
  - `#570` (`@HumbabaCAW`): offline research on opt-in ML-DSA-65 POST key rotation (does not modify `CawActions` or ZK verification).
  - `#573` (Draft): `SmartEOA` ERC-7201 namespaced storage design note (wallet / ERC-1271 layer).
  - `#564` / `#498`: `PathwayExpander` DVN escalation hardening.

---

## 1. Measured Immutability Boundary & Comment-vs-Architecture Contradiction (`97cd13f3`)

Direct source verification on `master` (`97cd13f3`) confirms that neither `CawActions` nor `CawProfileLedger` exposes any post-deploy mutation or upgrade hook on an existing L2 chain:

1. **`CawActions.sol` (L31–35, L235–245, L279–280)**:
   - `CawActions` has no `Ownable` inheritance, no admin setter, and no `delegatecall`.
   - `zkVerifier` (`ISP1Verifier`) and `zkProgramVKey` (`bytes32`) are `immutable` (L239, L245) and assigned once in the constructor (L279–280).
2. **`CawProfileLedger.sol` (L64, L251–264, L284, L295, L388–389, L505–506, L1043)**:
   - `cawActions` (L64) is assigned once in the constructor via nonce prediction (L284; `setCawActions` was removed in `a6df4466` on 2026-06-05, L251–256), and the constructor unconditionally executes `renounceOwnership()` (L295).
   - The `address(this).delegatecall(...)` at L1043 is strictly a self-dispatch for whitelisted LayerZero receiver selectors (`isAuthorizedFunction`) and provides no code-upgrade or wiring-change path.
   - `spendAndDistribute` (L389) rejects any caller other than the pinned `cawActions` with `NotCa()`, and `addToBalance` (L506) rejects unauthorized callers with `Unauth()`.
3. **`CawProfile.sol` (L233–238) & `PathwayExpander.sol` (L40–43, L162)**:
   - `CawProfile.setPeer` (L233) enforces `onlyOnce(keccak256(abi.encode("setPeer", _eid)))`, and `PathwayExpander._addPeer` (L162) reinforces `require(o.peers(eid) == bytes32(0), "PathwayExpander: peer already set")`.

### Two Distinct Operations — Both Impossible on an Existing L2 `eid`

It is important to distinguish two separate operations:
1. **Replacing the `(CawProfileLedger, CawActions)` pair on the same L2 `eid`**: impossible because `CawProfile.setPeer` (L233) and `PathwayExpander._addPeer` (L162) lock each `eid` once.
2. **Updating or disabling only the ZK verification path (`processActionsWithZkSigs`) on an existing L2 `eid`**: also impossible because `(zkVerifier, zkProgramVKey)` are `immutable` in `CawActions` (L239, L245, L279–280) and a sibling `CawActions` cannot write to the existing `CawProfileLedger` (`NotCa()` / `Unauth()`).

### Two Readings of the `CawActions.sol` Comments (L33–35, L237–238, L243–244)

`CawActions.sol` currently states that rotating `zkVerifier` or `zkProgramVKey` *"requires a fresh CawActions deployment"* (L33–34) / *"To use a different verifier, deploy a brand-new CawActions sibling"* (L237–238, L243–244). This phrasing has two readings:
- **(i) Deploying a replacement `CawActions` sibling against the same L2 ledger**: reflects a pre-`a6df4466` (2026-06-05) assumption before `setCawActions` was removed and `renounceOwnership()` was added to `CawProfileLedger`; no longer possible on `97cd13f3`.
- **(ii) Deploying a fresh `(CawProfileLedger, CawActions)` pair on a new L2 `eid`**: still possible via `PathwayExpander.addPeer`, but *"deploy a brand-new CawActions sibling"* omits that a new `eid` **and** a new `CawProfileLedger` are required.

If Option A below is chosen, the goal of a comment-cleanup PR is specifically to remove this ambiguity.

---

## 2. Pre-Mainnet Asymmetry & Future Migration Triggers

Because `CawProfileLedger` renounces ownership at construction and `PathwayExpander` is additions-only per `eid`, deciding whether `(zkVerifier, zkProgramVKey)` is strictly immutable per chain or has a bounded migration/disable hook is strongly asymmetric pre-mainnet vs. post-mainnet.

Over a 5–10 year horizon, three concrete triggers could require touching the ZK verification path:
- **(a) zkVM / circuit maintenance**: SP1 verifier upgrades, circuit bug fixes, or toolchain revisions that change `zkProgramVKey` or the canonical verifier address.
- **(b) Cryptographic migration**: Moving from BN254 pairing-based Groth16 verification toward hash-based STARKs or future Ethereum verifier standards such as draft EIP-8288 / `leanPCS` concepts. *(Note: as of December 2026, EIP-8288 / `leanPCS` are still draft/research-stage; this note does **not** propose migrating to them now.)*
- **(c) Emergency ZK circuit / cryptography disablement**: Disabling `processActionsWithZkSigs` alone (`zkVerifier = address(0)`) if a circuit soundness bug or Groth16 break is discovered, while keeping the standard signature path (`processActions`) operational on the same L2 chain.

*(Note on gas break-even: the `n ≈ 70 actions per batch` figure referenced in Option C below is cited directly from the inline comment in `CawActions.sol` L25–28 — "around `n ≈ 70 actions per batch` today (singleton sig groups, real prod conditions)" — and was not newly benchmarked for this design note.)*

### Explicit Post-Quantum Scope Boundary (Non-Goal)

Replacing `zkVerifier` from Groth16 to a hash-based STARK / `leanPCS` verifier protects **only the ZK proof verification layer**. In `CawActions.sol` (L428–460), `processActionsWithZkSigs` currently commits `keccak256(packedSigs)` where the underlying signatures are ECDSA (secp256k1). End-to-end post-quantum security separately requires migrating:
- the user signature layer (`SmartEOA` / ERC-1271 `#573`, action-key rotation research `#570`),
- session-key verification in `CawProfileLedger` / `CawActions`, and
- LayerZero DVN attestation infrastructure.

---

## 3. Architectural Options & Trust Boundaries

### Option A — Keep Full Immutability on Existing Chains (Status Quo + Fix Stale Comments)

- Keep `zkVerifier` and `zkProgramVKey` strictly `immutable` on every deployed `CawActions`.
- If a verifier upgrade or cryptographic migration is ever required, deploy a fresh `(CawProfileLedger, CawActions)` pair on a **new L2 chain (new `eid`)** via `PathwayExpander.addPeer`.
- **Migration cost**: Deploying a new pair on a different L2 `eid` does **not** automatically migrate existing users' L2 CAW balances, active sessions, or per-network action state — users must withdraw via L1, re-deposit to the new L2, and re-register sessions.
- If Option A is chosen, update the comments in `CawActions.sol` (L33–35, L235–245) to resolve the ambiguity between reading (i) and reading (ii) in Section 1.
- **Trade-off**: Zero post-deploy admin risk from day 1, at the cost of no in-place verifier upgrade, no in-place emergency disable of `processActionsWithZkSigs`, and manual user migration to a new `eid`.

### Option B — Bounded, Timelocked, Renounceable Migration/Disable Hook for `(zkVerifier, zkProgramVKey)`

- **Where authority lives**: `CawProfileLedger` keeps its unconditional `renounceOwnership()` in the constructor (no owner is reintroduced on the ledger). All balance, accounting, withdrawal, and action-execution logic in `CawActions` and `CawProfileLedger` remains non-proxy and immutable. The bounded, timelocked update/disable hook lives **solely on `CawActions`** (invocable only by a dedicated timelock contract or a restricted `PathwayExpander` method scoped exclusively to `(zkVerifier, zkProgramVKey)`).
- **Hard-coded bounds** (following the bounded-step pattern used in `PathwayExpander` DVN configuration):
  - **Long public timelock** (e.g., 30-day delay, public proposal event, cancellable before execution).
  - **Strict cap on migrations** (e.g., at most 1–2 rotations total) plus an **irreversible disable path** to `zkVerifier = address(0)` (reverting `processActionsWithZkSigs` with `ZkNotConfigured()` while leaving `processActions` intact).
  - **Permanent lock via `renounceOwnership()`** once a migration completes or if the hook is deemed no longer needed. **Post-renounce constraint**: once permanently renounced, neither further verifier updates nor disabling the ZK path is ever possible again on that chain.
- **ABI compatibility**: `IZKActionsVerifier.sol` (`ISP1Verifier.verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes)`, L10–16) and `CawActions.sol` L454–460 (`publicValues = abi.encode(packedActionsHash, keccak256(packedSigs), keccak256(signers), eip712DomainHash)`) are already Groth16-agnostic at the ABI boundary; a future STARK or `leanPCS` adapter contract can conform to the exact same interface without changing `CawActions` core logic.
- **Explicit Risks & Trust Boundaries of Option B**:
  1. **Pre-renounce admin & indirect accounting/auth risk**: Even though `CawProfileLedger` itself remains immutable, `processActionsWithZkSigs` trusts `zkVerifier.verifyProof` to attest signer recovery (`keccak256(signers)`) and skips on-chain `ecrecover`. Until authority is renounced, a compromised admin/multisig that survives the timelock window (or a defective verifier) could activate a verifier that accepts forged proofs, indirectly compromising action authentication and L2 balance accounting.
  2. **Timelock opt-out limitations**: A 30-day timelock only protects users who actively monitor proposals and can withdraw from L2 within the window; inactive users or users unable to exit promptly are not fully protected.
  3. **Out-of-scope layers**: Option B does **not** cover direct `ecrecover` in `processActions`, session keys in `CawProfileLedger`, or LayerZero DVN post-quantum security.

### Option C — Deploy with `_zkVerifier = address(0)` Initially

- Use the existing constructor option (`CawActions.sol` L31–32, L437) to deploy with `_zkVerifier = address(0)`, running solely on the standard signature path (`processActions`).
- **Irreversibility**: Under the current `immutable` design, deploying with `_zkVerifier = address(0)` is equally irreversible — the ZK path can never be enabled later on that same L2 `eid`.
- **Trade-off**: Eliminates Groth16/verifier dependency on that chain entirely, but permanently gives up the ZK batch gas savings (`n ≈ 70` actions/batch break-even, per `CawActions.sol` L25–28 comment; not newly benchmarked here) on that `eid`.

---

## 4. Questions for Maintainer

1. Is the inability to update or disable `(zkVerifier, zkProgramVKey)` on an existing L2 chain intentional (**Option A**), or should a bounded, timelocked, renounceable hook (**Option B**) be considered before mainnet?
2. If **Option A** is preferred, should we open a small follow-up PR to align the comments in `CawActions.sol` (L33–35, L235–245) with the actual per-`eid` immutability boundary?
3. If **Option B** is preferred, what parameters and governance boundary do you want: timelock duration, maximum rotation count, whether `address(0)` emergency disable should share the timelock or have a separate path, and whether authority should live in `PathwayExpander` or a dedicated timelock?
