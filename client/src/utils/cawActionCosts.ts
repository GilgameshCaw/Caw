// Per-action CAW costs, mirroring CawActions._applyAction (`solidity/contracts/CawActions.sol:619`).
//
// Three slots per action type:
//   - SPEND:    whole CAW the sender pays (subtracted from sender balance)
//   - COMMUNAL: whole CAW that inflates rewardMultiplier (everyone earns proportionally)
//   - RECEIVE:  whole CAW credited directly to the recipient's balance
//
// SPEND = COMMUNAL + RECEIVE for actions with a fixed protocol cost. The
// contract calls `spendDistributeAndAddTokensToBalance(sender, SPEND, COMMUNAL, recipient, RECEIVE)`
// for LIKE/RECAW/FOLLOW and `spendAndDistributeTokens(sender, SPEND, COMMUNAL)` for CAW.
//
// Variable-cost types (TIP via OTHER, WITHDRAW) carry their amounts in the
// action's `amounts[]` array — see ActionData. They have zero fixed cost
// here; the snapshotter reads the per-action amounts.

export type FixedCostActionType = 'CAW' | 'LIKE' | 'RECAW' | 'FOLLOW'

export interface ActionCost {
  spend: bigint
  communal: bigint
  receive: bigint
}

export const ACTION_BASELINE_AND_CAP = {
  CAW:    { baseline: 5000n,  ethCap: 500_000_000_000n },   // 5e11
  LIKE:   { baseline: 2000n,  ethCap: 200_000_000_000n },   // 2e11
  RECAW:  { baseline: 4000n,  ethCap: 400_000_000_000n },   // 4e11
  FOLLOW: { baseline: 30000n, ethCap: 3_000_000_000_000n }, // 30e11
} as const

export const CAP_STALE_THRESHOLD_SECONDS = 86400n // 24 hours (solidity/contracts/CawActions.sol:229)

/**
 * CawActions' deploy-time bootstrap ratio (constructor args `_bootstrapRatio`,
 * `_bootstrapExpiry`, packed into the internal immutable `_bootstrap`).
 * While `block.timestamp < expiry` and the oracle has no fresh sample,
 * `_getCost` caps costs with this ratio instead of returning the baseline.
 * The contract exposes no getter for it, so it has to come from the deploy.
 */
export interface CostBootstrap {
  ratio: bigint
  expiry: bigint
}

function parseUint(raw: unknown): bigint | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null
  return BigInt(raw.trim())
}

/**
 * Resolve the bootstrap for the configured CawActions deployment.
 * CAW_ACTIONS_BOOTSTRAP_RATIO / CAW_ACTIONS_BOOTSTRAP_EXPIRY (env) win; else
 * the values solidity/scripts/deploy.js writes into abi/addresses.ts. Returns
 * null when neither is set or the pair is disabled (0, 0) — then only the
 * oracle path applies, as before.
 */
export function resolveCostBootstrap(
  env: Record<string, string | undefined> = process.env,
  generated: Record<string, unknown> = {},
): CostBootstrap | null {
  const ratio = parseUint(env.CAW_ACTIONS_BOOTSTRAP_RATIO) ?? parseUint(generated.CAW_ACTIONS_BOOTSTRAP_RATIO)
  const expiry = parseUint(env.CAW_ACTIONS_BOOTSTRAP_EXPIRY) ?? parseUint(generated.CAW_ACTIONS_BOOTSTRAP_EXPIRY)
  if (ratio === null || expiry === null || ratio === 0n || expiry === 0n) return null
  return { ratio, expiry }
}

/**
 * Compute the effective action cost taking into account CawActions._getCost dynamic capping.
 * Ratio selection mirrors the contract:
 *   1. a fresh oracle sample (capRatio != 0 and no older than CAP_STALE_THRESHOLD);
 *   2. otherwise the deploy-time bootstrap ratio while the block is before its expiry;
 *   3. otherwise baseline manifesto costs.
 * Mirrors CawActions._getCost and CawActions._applyAction split logic.
 */
export function getActionCost(
  typeName: FixedCostActionType,
  capRatio: bigint = 0n,
  lastUpdatedAt: bigint = 0n,
  currentTimestampSeconds: bigint = 0n,
  bootstrap: CostBootstrap | null = null,
): ActionCost {
  const spec = ACTION_BASELINE_AND_CAP[typeName]
  let cost: bigint = spec.baseline

  const isFresh =
    capRatio > 0n &&
    (lastUpdatedAt === 0n ||
      currentTimestampSeconds === 0n ||
      (currentTimestampSeconds >= lastUpdatedAt &&
        currentTimestampSeconds - lastUpdatedAt <= CAP_STALE_THRESHOLD_SECONDS))

  let ratio = 0n
  if (isFresh) {
    ratio = capRatio
  } else if (
    bootstrap &&
    bootstrap.ratio > 0n &&
    currentTimestampSeconds > 0n &&
    currentTimestampSeconds < bootstrap.expiry
  ) {
    ratio = bootstrap.ratio
  }

  if (ratio > 0n) {
    let capped = ((spec.ethCap << 112n) / ratio) / 10n**18n
    if (capped === 0n) capped = 1n
    if (capped < spec.baseline) cost = capped
  }

  if (typeName === 'CAW') {
    return { spend: cost, communal: cost, receive: 0n }
  } else if (typeName === 'LIKE') {
    const communal = cost / 5n
    return { spend: cost, communal, receive: cost - communal }
  } else if (typeName === 'RECAW') {
    const communal = cost / 2n
    return { spend: cost, communal, receive: cost - communal }
  } else if (typeName === 'FOLLOW') {
    const communal = cost / 5n
    return { spend: cost, communal, receive: cost - communal }
  }
  return { spend: cost, communal: cost, receive: 0n }
}

export const ACTION_COST: Record<FixedCostActionType, ActionCost> = {
  CAW:    getActionCost('CAW', 0n),
  LIKE:   getActionCost('LIKE', 0n),
  RECAW:  getActionCost('RECAW', 0n),
  FOLLOW: getActionCost('FOLLOW', 0n),
}

// Numeric tag mapping. The contract uses a uint8 enum; the database uses
// the string enum (Prisma `ActionType`). The tags below mirror
// `solidity/contracts/CawActions.sol:619` ActionType ordering.
export const ACTION_TYPE_NUM_TO_NAME = {
  0: 'CAW',
  1: 'LIKE',
  2: 'UNLIKE',
  3: 'RECAW',
  4: 'FOLLOW',
  5: 'UNFOLLOW',
  6: 'WITHDRAW',
  7: 'OTHER',
} as const

export type ActionTypeName = (typeof ACTION_TYPE_NUM_TO_NAME)[keyof typeof ACTION_TYPE_NUM_TO_NAME]
