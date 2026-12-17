// Daily per-active-user reconciler. Reads cawOwnership(tokenId) from
// L2 for every user that was a sender, recipient, or otherwise touched
// in the last 24h, and asserts equality with our CawOwnershipCurrent
// snapshot. The per-event multiplier checksum in the snapshotter
// catches drift propagated through the multiplier chain; this is the
// safety net for the corner case of a user whose ownership drifted
// but who hasn't been an action participant since.
//
// Bonus duty: discovers L1->L2 deposits. When the daily read shows
// chain ownership higher than ours (and our cached value cannot
// reasonably have decreased through any path we missed), the diff is
// a deposit. We write a CawOwnershipSnapshot{reason:'DEPOSIT'} row
// and update CawOwnershipCurrent so the activity page reflects it.
// Imprecise on timing (we can only attribute "sometime in the last
// 24h"), but the chart is a daily-bucket view anyway.
//
// Both sides of the comparison must describe the SAME point in the chain.
// The ledger trails the chain head (RawEvents poll, confirmation lag,
// catch-up after downtime), so reading cawOwnership at HEAD counts every
// credit the ledger hasn't processed yet (a LIKE/RECAW/FOLLOW received, a
// tip, a validator fee) as a "deposit". The reconciler wrote it into
// CawOwnershipCurrent, and when the ledger then processed the action it
// added the same credit again. So the chain is read at the block BEFORE
// the ledger's cursor (the cursor block itself may still have unprocessed
// events), and tokens the ledger has touched after that block are skipped
// for this run: their cached value already reflects later actions.

import { prisma as defaultPrisma } from '../../prismaClient'
import { getCawProfileLedger } from './cawProfileLedger'

const ONE_DAY_MS = 24 * 60 * 60 * 1000

interface ReconcileResult {
  checked: number
  matched: number
  mismatched: number
  depositsDiscovered: number
  totalDepositAmount: bigint
  skipped: number
}

export interface ReconcileDeps {
  db?: any
  /** cawOwnership(tokenId) as of `blockTag`. */
  readOwnership?: (tokenId: number, blockTag: bigint) => Promise<bigint>
}

/**
 * The last L2 block the ledger recorded an action in. Taken from the
 * action snapshots rather than StakeLedgerState.lastBlock, which a deposit
 * overwrites with its L1 block number. Newest rows first by primary key,
 * so this stops at the first action row.
 */
async function ledgerCursorBlock(db: any): Promise<bigint | null> {
  const row = await db.cawOwnershipSnapshot.findFirst({
    where: { reason: { not: 'DEPOSIT' }, blockNumber: { gt: 0n } },
    orderBy: { id: 'desc' },
    select: { blockNumber: true },
  })
  return row ? BigInt(row.blockNumber) : null
}

export async function runDailyReconciliation(deps: ReconcileDeps = {}): Promise<ReconcileResult> {
  const db = deps.db ?? defaultPrisma
  const result: ReconcileResult = {
    checked: 0,
    matched: 0,
    mismatched: 0,
    depositsDiscovered: 0,
    totalDepositAmount: 0n,
    skipped: 0,
  }

  const since = new Date(Date.now() - ONE_DAY_MS)
  // Distinct active tokenIds from yesterday's ledger activity.
  const activeRows = await db.cawOwnershipSnapshot.findMany({
    where: { blockTimestamp: { gte: since } },
    select: { tokenId: true },
    distinct: ['tokenId'],
  })
  const tokenIds: number[] = activeRows.map((r: { tokenId: number }) => r.tokenId)
  if (tokenIds.length === 0) return result

  const cursor = await ledgerCursorBlock(db)
  if (cursor === null || cursor < 2n) {
    console.warn('[StakeLedger] Reconciler: the ledger has recorded no action yet; nothing to compare against')
    return result
  }
  const pinned = cursor - 1n

  let readOwnership = deps.readOwnership
  if (!readOwnership) {
    let contract: any
    try {
      contract = getCawProfileLedger()
    } catch (err: any) {
      console.error('[StakeLedger] Reconciler: cannot get L2 contract:', err?.message ?? err)
      return result
    }
    readOwnership = async (tokenId, blockTag) =>
      BigInt(await contract.cawOwnership(tokenId, { blockTag: Number(blockTag) }))
  }

  // Sequential rather than parallel — RPC providers throttle hard, and
  // the active-user set in v1 is small. If this becomes slow we can
  // chunk into Promise.all batches of ~10.
  for (const tokenId of tokenIds) {
    let onChain: bigint
    try {
      onChain = await readOwnership(tokenId, pinned)
    } catch (err: any) {
      // No fallback to HEAD: that is exactly the comparison this avoids.
      console.warn(`[StakeLedger] Reconciler: tokenId=${tokenId} read at block ${pinned} failed: ${err?.message ?? err}`)
      continue
    }

    // Read our value first, then make sure the ledger hasn't touched the
    // token after the pinned block. If an action lands between the two
    // reads, the check sees it and the token is skipped.
    const currentRow = await db.cawOwnershipCurrent.findUnique({ where: { tokenId } })
    const cached = currentRow ? BigInt(currentRow.ownership) : 0n
    const touchedLater = await db.cawOwnershipSnapshot.findFirst({
      where: { tokenId, reason: { not: 'DEPOSIT' }, blockNumber: { gt: pinned } },
      select: { id: true },
    })
    if (touchedLater) {
      result.skipped++
      continue
    }
    result.checked++

    if (onChain === cached) {
      result.matched++
      continue
    }

    if (onChain > cached) {
      // Likely a deposit (no other path inflates ownership without an
      // Action that we'd have ledgered). Write a DEPOSIT row at NOW
      // (best timing we can offer — true block timestamp is unknown
      // without scanning LZ deposit events) and update the cache.
      const diff = onChain - cached
      // We don't know the multiplier at deposit time precisely; for the
      // delta column we record the diff in ownership-space directly,
      // and the balance/multiplier columns reflect the post-deposit
      // state. Acceptable: the chart consumer reads `delta` (in CAW
      // wei) and we approximate that as ownership_diff × current
      // multiplier / 1e18 — which is what the user actually sees
      // because the multiplier in effect during display is the same.
      const stateRow = await db.stakeLedgerState.findFirst()
      const multiplier = stateRow ? BigInt(stateRow.multiplier) : 10n ** 18n
      const balanceDelta = (diff * multiplier) / (10n ** 18n)
      const balance = (onChain * multiplier) / (10n ** 18n)
      const now = new Date()

      await db.$transaction(async (tx: any) => {
        await tx.cawOwnershipSnapshot.create({
          data: {
            tokenId,
            blockNumber: 0n,
            blockTimestamp: now,
            txHash: 'reconciler-discovered',
            logIndex: 0,
            actionIndex: null,
            ownership: onChain.toString(),
            multiplier: multiplier.toString(),
            balance: balance.toString(),
            delta: balanceDelta.toString(),
            reason: 'DEPOSIT',
            actionType: null,
            counterpartyTokenId: null,
          },
        })
        await tx.cawOwnershipCurrent.upsert({
          where: { tokenId },
          create: { tokenId, ownership: onChain.toString() },
          update: { ownership: onChain.toString(), updatedAt: now },
        })
      })

      result.depositsDiscovered++
      result.totalDepositAmount += balanceDelta
      console.log(`[StakeLedger] Reconciler: discovered deposit for tokenId=${tokenId} (~${balanceDelta} wei)`)
      continue
    }

    // onChain < cached: real divergence. Cache says the user has more
    // CAW than the contract does. This is a bug — log loudly and do
    // NOT auto-correct (we'd be hiding the drift the operator should
    // investigate).
    result.mismatched++
    console.error(
      `[StakeLedger] Reconciler MISMATCH: tokenId=${tokenId} chain=${onChain} cached=${cached} at block ${pinned}. ` +
        `Ledger over-counted this user. Investigate before reseeding.`,
    )
  }

  console.log(
    `[StakeLedger] Reconciler done at block ${pinned}: checked=${result.checked} matched=${result.matched} ` +
      `mismatched=${result.mismatched} deposits=${result.depositsDiscovered} skipped=${result.skipped} ` +
      `(total ~${result.totalDepositAmount} wei)`,
  )
  return result
}
