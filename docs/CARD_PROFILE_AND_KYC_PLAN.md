# Card-Funded Profiles — Fiat Onramp Architecture

## Overview

CAW supports two ways to get a profile:

1. **Self-funded (Population A)**: user has a wallet, has ETH/CAW,
   calls `mintAndDeposit` directly. **No lock, no KYC, no gate. Ever.**
   The protocol has zero regulatory exposure from these users.

2. **Sponsor-funded via fiat (card profiles)**: user pays with a card
   (Stripe), a sponsor server mints the profile on their behalf. The
   sponsor server — the entity that accepted fiat — decides at mint
   time whether the profile needs KYC before withdrawing.

**The protocol doesn't mandate KYC.** It provides optional
infrastructure that the fiat-accepting entity can activate if they
face regulatory pressure. Crypto-native users never see it.

---

## Who decides what

```
Population A (self-funded):
  User → mintAndDeposit(...)
  No lock. No KYC. No time-lock. Permissionless forever.

Population B / Card (sponsor-funded via fiat):
  Stripe → Sponsor Server → mintAndDepositSponsored(..., kycLevel, ...)
  The sponsor chooses the level at mint time.
  0 is ungated, 1 is a time-lock, and levels 2 and above require verification.
```

| Decision | Who decides | When |
|---|---|---|
| Whether to accept fiat | Sponsor server operator | Server config |
| Whether card profiles need KYC at withdraw | Sponsor server operator | At mint time (kycLevel parameter) |
| Withdrawal gate level | Sponsor server operator | At mint time |
| What KYC provider to use | Protocol deployer | Verifier slots on CawProfileMinter, registered via PathwayExpander |
| Whether a self-funded profile is locked | Nobody — it's not | N/A |

`CawProfileMinter` stores the selected gate by token ID. The chosen
level is covered by the sponsored mint permit.

---

## The kycLevel parameter

Passed at mint time by the caller of `mintAndDepositSponsored` (the
wallet-direct `mintAndDepositLocked` path was removed 2026-06-08; all
gated mints now flow through the sponsored permit path).

| Level | Name | What it checks | When to use |
|---|---|---|---|
| 0 | None | No gate at all | Sponsor gift / repay-only sponsorship / casual mint. Default. |
| 1 | Time-lock | 180-day auto-unlock, no KYC ever | Stored-value framing for fiat-card mints. |
| 2 | CAPTCHA | Bot resistance (Civic network 1) | Sybil defense only |
| 3 | Uniqueness | Liveness check, no document (Civic network 10) | Moderate defense, no PII collected |
| 4 | ID Document | Passport/ID scan + selfie (Civic network 17) | Full KYC for jurisdictions that require it |

Level 0 is the **default for any sponsored mint** — gifts, repay-only
sponsorships, casual mints. No gate, no time-lock, no KYC. Identical
withdraw behavior to a self-funded mint.

Level 1 is the **stored-value framing**: withdraw is locked for 180
days, then unlocks automatically. No verification, no identity, no
friction. The time-lock alone is enough to make the regulatory
argument ("this isn't a fiat-to-crypto bridge — value lives
on-platform for months").

Levels 2-4 are **dormant by default.** They exist in the contract so
a sponsor server operator can flip them on without a protocol redeploy
if a regulator demands it. The community never sees them unless
regulatory force-majeure requires it.

The sponsor selects the level at mint time. A level-1 owner may clear
the stored gate with `unlockWithdraw` after 180 days. At levels 2 and
above, the gate remains attached to the profile and each withdrawal
checks the current owner's verification.

---

## Contract behavior

- `CawProfile.withdrawTo` calls `CawProfileMinter.checkWithdrawAllowed`
  with the current token owner.
- `CawProfileMinter` stores `withdrawKycLevel` and `mintedAt` for gated
  sponsored mints. Level 0 has no withdrawal gate and level 1 permits
  withdrawals once 180 days have elapsed.
- At levels 2 and above, a missing verifier causes `KycNotConfigured()`.
  A failed verification causes `KycRequired()`. An owner's call to
  `unlockWithdraw` instead reverts with `KycLevelCannotUnlock()`.
- `PathwayExpander.addKycVerifier` registers a verifier for an unused
  slot at level 2 or above.

---

## Flow: self-funded user (Population A)

```
User has wallet + ETH/CAW
  → calls mintAndDeposit(...) on CawProfileMinter
  → profile created with withdrawKycLevel = 0, mintedAt = 0
  → withdraw is fully permissionless from second zero
  → no KYC. ever. the protocol doesn't know or care who they are.
```

## Flow: card-funded user (time-lock — kycLevel = 1)

```
User clicks "Buy a profile — $25"
  → Stripe Checkout
  → webhook fires on sponsor server
  → server uses mintAndDepositSponsored with kycLevel = 1
  → profile created with withdrawKycLevel = 1, mintedAt = block.timestamp
  → user can post, like, follow, earn yield immediately
  → withdraw is locked for 180 days (time-lock)
  → after 180 days: withdraw auto-unlocks. no KYC needed.
  → user never scanned an ID, never proved who they are
```

## Flow: card-funded user (ID-document verification — kycLevel = 4)

```
Sponsor server selects level 4 for new ID-document-gated mints
  → webhook uses mintAndDepositSponsored with kycLevel = 4
  → profile created with withdrawKycLevel = 4, mintedAt = block.timestamp
  → user can post, like, follow, earn yield immediately
  → withdraw requires Civic Pass ID-document verification
  → the owner completes verification and retries the withdrawal
  → subsequent withdrawals still require valid verification
```

---

## Transfer semantics

- Lock travels with the tokenId, not the wallet.
- Self-funded profiles: no lock, transfers are clean.
- Card profiles: lock transfers with the NFT. New owner inherits
  the remaining time-lock or must pass their own verification for each withdrawal.
- A buyer on the marketplace who buys a locked profile knows
  what they're getting (the lock state is readable on-chain).

---

## Do we need Moonpay?

**No.** With the Stripe path, Moonpay is redundant for the primary
use case (fiat onboarding). Here's why:

| | Stripe (card profiles) | Moonpay |
|---|---|---|
| What user gets | A withdraw-locked CAW profile | ETH in their wallet |
| KYC at purchase | None | Always (birthday, address, phone) |
| Friction | 2 seconds (standard card checkout) | 2-5 minutes + phone verification |
| Who holds fiat | Partner entity (Stripe merchant) | Moonpay |
| User needs a wallet? | No (server mints for them) | Yes (ETH has to go somewhere) |
| Regulatory burden | Stored-value exemption (digital good) | Moonpay is the MSB |
| Withdrawal | 180-day time-lock when level 1 is selected | Permissionless (they have ETH) |

**Moonpay makes sense only for users who specifically want ETH in
their own wallet** — i.e., users who already understand crypto and
want to self-custody from the start. Those users probably already
have a wallet and can use the normal Population A path.

### Recommendation

- **Keep Moonpay code** (it's built, gated behind env vars, costs
  nothing to maintain).
- **Don't promote it.** The "Buy with card" button routes to Stripe,
  not Moonpay.
- **Remove Moonpay from the sign-in modal** (or keep it as a hidden
  option for operators who have Moonpay biz registration).
- **Moonpay becomes a "power user" feature** for operators who want
  to offer direct ETH onramp alongside Stripe. Most operators won't.

---

## What's already built

| Component | Status | Notes |
|---|---|---|
| Withdrawal gate (CawProfileMinter) | ✅ Built | Stores the level and mint timestamp per gated token |
| `mintAndDepositSponsored` (Minter) | ✅ Built | Sponsored permit includes the withdrawal gate level |
| `IKycVerifier` interface | ✅ Built | No changes needed |
| `CivicKycVerifier` adapter | ✅ Built | No changes needed |
| Stripe checkout + webhook routes | ✅ Built | Needs: pass kycLevel from server config |
| StripePurchase Prisma model | ✅ Built | No changes needed |
| Moonpay URL-signing route | ✅ Built | Keep as-is, deprioritize |
| FE: CardCheckout page | ✅ Built | No changes needed |
| FE: WithdrawLockStatus component | ✅ Built | Update to show time-lock countdown vs KYC prompt |
| FE: useWithdrawLocked hook | ✅ Built | Update to read kycLevel + mintedAt |
| Free-auth path (CawActions) | ✅ Built | No changes needed |
| broadcastAllowFreeAuth relay | ✅ Built | No changes needed |

## Sponsor and frontend integration

- Set the sponsored mint permit's `kycLevel` from the sponsor's policy.
- Read `withdrawKycLevel(tokenId)` and `mintedAt(tokenId)` from the Minter.
  Show the time remaining for level 1 and a verification prompt for gated
  withdrawals at levels 2 and above.
- Use `unlockWithdraw` only to clear an expired level-1 time-lock. In the
  KYC flow, retry the withdrawal after verification.

---

## Env vars (sponsor server config)

| Var | Default | Effect |
|---|---|---|
| `CARD_KYC_LEVEL` | `0` | Withdrawal gate in the sponsored mint permit. 0 = no gate, 1 = 180-day time-lock, 2+ = per-withdrawal verification. |
| `CARD_TIMELOCK_DAYS` | `180` | (FE display only — the contract constant is immutable at 180 days) |
| `STRIPE_SECRET_KEY` | unset | Gates the Stripe checkout routes |
| `STRIPE_WEBHOOK_SECRET` | unset | Stripe signature verification |
| `VITE_STRIPE_PUBLISHABLE_KEY` | unset | FE Stripe checkout |

---

## Summary

The protocol is KYC-neutral. Self-funded users are never locked.
Card-funded users get a time-lock (180 days) by default — no KYC,
no identity, no friction. If a specific sponsor server operator
faces regulatory pressure, they flip `CARD_KYC_LEVEL` in their
server config and future card mints require verification. Existing
profiles are unaffected. The community never sees KYC unless a
fiat-accepting operator is forced to turn it on.
