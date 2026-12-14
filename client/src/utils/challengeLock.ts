import { prisma } from '../prismaClient'

/**
 * Cross-node dedup for the fraud-challenge pipeline.
 *
 * Multiple validator instances sharing a database can race to send the same
 * LZ challenge or call resolveChallenge, burning fees for no benefit. These
 * helpers use an INSERT...ON CONFLICT DO NOTHING semantic (via Prisma's
 * unique-key handling) to guarantee only one node acts per (kind, submission,
 * checkpoint) tuple.
 *
 * Stale locks (a node crashed before release) are reclaimable after
 * `expiresAt`. Default TTL is 5 minutes — long enough for a tx to land on L2
 * and receipt to be parsed, short enough that a dead node doesn't block real
 * work for long.
 */
const DEFAULT_TTL_MS = 5 * 60 * 1000

function lockKey(kind: string, submissionId: bigint | number, checkpointId: bigint | number = 0) {
  return `${kind}:${submissionId}:${checkpointId}`
}

export interface ClaimChallengeLockResult {
  claimed: boolean
  previousTxHash?: string | null
  claimedAt?: Date
}

/**
 * Try to claim a lock and return whether an expired lock's previous txHash was
 * present before takeover.
 *
 * The expired-lock takeover path uses `updateMany` with a `where` that
 * includes the old expiry — this makes the takeover atomic (two nodes
 * racing each other will collide on the key, and the second writer's
 * `where` will fail once the first has bumped `claimedAt`).
 */
export async function tryClaimChallengeLockWithState(
  kind: string,
  submissionId: bigint | number,
  checkpointId: bigint | number,
  holder: string,
  ttlMs: number = DEFAULT_TTL_MS,
  db: Pick<typeof prisma, 'challengeLock'> = prisma,
): Promise<ClaimChallengeLockResult> {
  const key = lockKey(kind, submissionId, checkpointId)
  const now = new Date()
  const expiresAt = new Date(now.getTime() + ttlMs)

  try {
    await db.challengeLock.create({
      data: {
        key, kind,
        submissionId: BigInt(submissionId),
        checkpointId: BigInt(checkpointId),
        holder,
        claimedAt: now,
        expiresAt,
      },
    })
    return { claimed: true, previousTxHash: null, claimedAt: now }
  } catch (err: any) {
    // P2002 = Unique constraint violation — someone else has the key.
    // Check whether it's stale; if so, try to take it over.
    if (err?.code !== 'P2002') throw err
  }

  const existing = await db.challengeLock.findUnique({
    where: { key },
    select: { expiresAt: true, txHash: true },
  })
  if (!existing || existing.expiresAt >= now) {
    return { claimed: false }
  }
  const previousTxHash = existing.txHash

  // Expired takeover (CAS): only succeeds if neither expiresAt nor txHash
  // changed since findUnique, preventing a stale previousTxHash or racing
  // takeover from colliding. Preserve `txHash` on the row so that if this
  // process crashes before reconciling `previousTxHash`, the next takeover
  // still sees it instead of blindly rebroadcasting.
  const taken = await db.challengeLock.updateMany({
    where: { key, expiresAt: existing.expiresAt, txHash: existing.txHash },
    data: { holder, claimedAt: now, expiresAt, outcome: null },
  })
  if (taken.count === 1) {
    return { claimed: true, previousTxHash, claimedAt: now }
  }
  return { claimed: false }
}

/**
 * Durably persist a precomputed transaction hash onto an active lock row
 * BEFORE broadcasting the signed transaction. Returns `true` only if the
 * exact lease (key + holder + optional claimedAt) was updated.
 */
export async function persistChallengeLockTxHash(
  kind: string,
  submissionId: bigint | number,
  checkpointId: bigint | number,
  txHash: string,
  holder: string,
  expectedClaimedAt?: Date,
  db: Pick<typeof prisma, 'challengeLock'> = prisma,
): Promise<boolean> {
  const key = lockKey(kind, submissionId, checkpointId)
  try {
    const res = await db.challengeLock.updateMany({
      where: {
        key,
        holder,
        ...(expectedClaimedAt ? { claimedAt: expectedClaimedAt } : {}),
      },
      data: { txHash },
    })
    return res.count === 1
  } catch (err: any) {
    console.warn(`[ChallengeLock] Failed to persist txHash for lock ${key}:`, err?.message || err)
    return false
  }
}

/**
 * Try to claim a lock. Returns true if this caller now holds it, false if
 * another caller already holds a non-expired lock.
 */
export async function tryClaimChallengeLock(
  kind: string,
  submissionId: bigint | number,
  checkpointId: bigint | number,
  holder: string,
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<boolean> {
  const { claimed } = await tryClaimChallengeLockWithState(kind, submissionId, checkpointId, holder, ttlMs)
  return claimed
}

/**
 * Release a lock by marking its outcome.
 * - On 'success': keep `expiresAt` intact so other nodes do not duplicate a
 *   challenge that already landed on-chain.
 * - On 'error': set `expiresAt` to epoch 0 so the next poll cycle or another
 *   monitor node can immediately reclaim and retry instead of waiting out the
 *   full 10-minute TTL during a fraud-proof window.
 */
export async function releaseChallengeLock(
  kind: string,
  submissionId: bigint | number,
  checkpointId: bigint | number,
  outcome: 'success' | 'error',
  txHash?: string,
  holder?: string,
  db: Pick<typeof prisma, 'challengeLock'> = prisma,
  options?: { preserveExpiry?: boolean; expectedClaimedAt?: Date },
): Promise<boolean> {
  const key = lockKey(kind, submissionId, checkpointId)
  try {
    const data: { outcome: 'success' | 'error'; txHash: string | null; expiresAt?: Date } = {
      outcome,
      txHash: txHash ?? null,
    }
    if (outcome === 'error' && !options?.preserveExpiry) {
      data.expiresAt = new Date(0)
    }
    if (holder !== undefined) {
      const res = await db.challengeLock.updateMany({
        where: {
          key,
          holder,
          ...(options?.expectedClaimedAt ? { claimedAt: options.expectedClaimedAt } : {}),
        },
        data,
      })
      return res.count > 0
    } else {
      await db.challengeLock.update({
        where: { key },
        data,
      })
      return true
    }
  } catch (err: any) {
    console.warn(`[ChallengeLock] Failed to release lock ${key} (outcome=${outcome}):`, err?.message || err)
    return false
  }
}

/** Look up whether a lock exists and is still valid. */
export async function getChallengeLock(
  kind: string,
  submissionId: bigint | number,
  checkpointId: bigint | number,
) {
  return prisma.challengeLock.findUnique({ where: { key: lockKey(kind, submissionId, checkpointId) } })
}
