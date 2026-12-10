/**
 * Atomically claim pending TxQueue rows by transitioning `status: 'pending' -> 'processing'`
 * in a single `updateManyAndReturn` query.
 *
 * Races against `POST /api/txqueue/:id/cancel` (which atomically transitions
 * `status: 'pending' -> 'cancelled'`): rows cancelled between `fetchPendingQueue()`
 * and this claim are NOT overwritten and are excluded from `claimed`, preserving
 * the original `entries` order (`createdAt asc, id asc`).
 */

export interface TxQueueClaimDelegate {
  updateManyAndReturn(args: {
    where: { id: { in: number[] }; status: 'pending' }
    data: { status: 'processing' }
    select: { id: true }
  }): Promise<Array<{ id: number }>>
}

export async function claimPendingEntries<T extends { id: number }>(
  txQueue: TxQueueClaimDelegate,
  entries: T[],
): Promise<{ claimed: T[]; skippedIds: number[] }> {
  if (entries.length === 0) {
    return { claimed: [], skippedIds: [] }
  }

  const ids = entries.map((e) => e.id)
  const updated = await txQueue.updateManyAndReturn({
    where: { id: { in: ids }, status: 'pending' },
    data: { status: 'processing' },
    select: { id: true },
  })

  const claimedSet = new Set(updated.map((r) => r.id))
  const claimed: T[] = []
  const skippedIds: number[] = []
  for (const entry of entries) {
    if (claimedSet.has(entry.id)) {
      claimed.push(entry)
    } else {
      skippedIds.push(entry.id)
    }
  }
  return { claimed, skippedIds }
}
