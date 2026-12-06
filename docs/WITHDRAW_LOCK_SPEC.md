# Withdraw Lock Spec — Card-Funded Profiles

## Summary

Sponsors select a withdrawal gate when they mint a profile. Level 0 has
no gate, level 1 applies a 180-day time-lock, and levels 2 and above
require the current owner's KYC verification on each withdrawal.

## Contract behavior (L1)

`mintAndDepositSponsored` carries the selected `kycLevel` in the signed
permit. `CawProfileMinter` stores the level and mint timestamp per token
when a gate is selected. `CawProfile.withdrawTo` calls the Minter's
`checkWithdrawAllowed` with the current token owner before proceeding.

### Clearing an expired time-lock

The token owner may call `CawProfileMinter.unlockWithdraw(tokenId)` to
clear a level-1 time-lock after 180 days. Withdrawals are already allowed
once the time-lock expires, so clearing the stored gate is optional.

### KYC-gated withdrawals

At levels 2 and above, each withdrawal requires a configured verifier
and a valid attestation for the current token owner. An expired, revoked,
or frozen verification cannot authorize the withdrawal. A token owner's
call to `unlockWithdraw` reverts with `KycLevelCannotUnlock()` even if the
owner is currently verified.

### Transfer behavior

The gate follows the token. A transfer preserves the original mint
timestamp for a level-1 time-lock. For a KYC-gated profile, withdrawals
are checked against the new owner's verification.

### What's NOT locked

- **Posting, liking, following** — fully functional. No gate.
- **Earning yield** — the deposit earns rewards normally. Rewards
  accumulate in the staking contract and are withdrawable... wait, no.
  Rewards are part of the deposit balance. If withdrawals are locked,
  rewards are also locked. They stay productive but can't be pulled.
- **Transfers** — allowed. The profile NFT is freely transferable.
- **Marketplace sales** — allowed. The seller receives ETH (or
  whatever the listing currency is) from the buyer. The buyer gets
  the profile + its locked deposit.

## Stripe integration (server side)

### Flow

1. FE shows "Buy a CAW profile — $25" button
2. FE creates a Stripe Checkout session via `POST /api/stripe/create-checkout`
3. User completes Stripe Checkout (card, Apple Pay, Google Pay)
4. Stripe sends webhook to `POST /api/stripe/webhook`
5. Server validates webhook signature, extracts:
   - `metadata.username` — the username the user chose in the FE pre-checkout
   - `metadata.walletAddress` — the user's SmartEOA or fresh EOA
   - `amount_total` — USD cents paid
6. Server converts `amount_total` to CAW via the current price
7. Server uses the sponsored mint flow with the selected `kycLevel` in the signed permit
8. Server records the purchase in a `StripePurchase` DB table
9. FE polls for the new profile (same as existing mint takeover flow)

### Env vars

- `STRIPE_SECRET_KEY` — server-side API key (mode 0600 .env)
- `STRIPE_WEBHOOK_SECRET` — for validating webhook signatures
- `VITE_STRIPE_PUBLISHABLE_KEY` — client-side (in FE .env, publishable)
- `STRIPE_PRICE_ID` — the Stripe Price object for "CAW Profile" product

### Pricing model

Fixed-tier pricing or dynamic? Options:
- Fixed: "$25 profile" as a Stripe Product/Price
- Dynamic: user picks their deposit amount, server creates a Checkout
  Session with a custom amount. More flexible but slightly more code.

Recommendation: dynamic. The user picks their deposit on the FE (same
slider as the existing deposit step), server creates a custom-amount
Checkout Session. Username-cost is derived from the username length.

## KYC provider integration

### Civic Pass (recommended for MVP)

- Free tier: sufficient for launch volume
- SDK: `@civic/gateway-react` for FE widget, `@civic/solana-gateway-ts`
  for on-chain (Solana-native but they have EVM adapters)
- On-chain: `IGatewayTokenVerifier.verifyToken(address, network)`
- Networks: CAPTCHA (bot-only), uniqueness (one-per-person),
  ID document (full KYC). Use the configured verification level for withdrawals.

### zkMe (recommended for privacy-first launch)

- Zero-knowledge: user proves "I passed KYC" without revealing identity
  to us. We never see their name, DOB, document.
- SBT on-chain: adapter checks the current token owner's attestation
- 30+ EVM chains including Base, Arbitrum
- FATF compliant

### Deployment

1. Deploy the verifier adapter with the provider's gateway address and network ID.
2. Register the adapter for a level of 2 or higher via `PathwayExpander.addKycVerifier`.
3. Show the provider's verification flow when the profile owner needs to verify.
4. After verifying, the owner can retry the withdrawal. Each withdrawal checks
   the current owner's attestation.

## Timeline

- **Next contract deploy**: deploy the Minter with the time-lock-only
  `unlockWithdraw` behavior and register the required verifier levels.
  Previously deployed Minter contracts keep their original behavior.
- **After Singapore entity confirms**: Stripe integration
- **Before mainnet**: choose Civic vs zkMe, deploy the adapter
