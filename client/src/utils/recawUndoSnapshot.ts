// Copy of the repost rows POST /api/actions deletes for an optimistic
// hide:recaw:, kept in ChainData under (sender, original post). Keyed by the
// post rather than the hide's cawonce, so a second undo of the same repost
// (whose POST finds nothing left to delete) still finds the copy, and a hide
// that lands drops it whichever attempt it was.
//
// markTxQueueFailed uses it to put the repost back when the hide fails on
// chain; handleHideAction drops it once the hide lands.

type Db = { chainData: any }

const DATE_FIELDS = ['createdAt', 'updatedAt'] as const

export function recawUndoSnapshotKey(senderId: number, originalCawId: number): string {
  return `optimistic-undo-recaw:${senderId}:post:${originalCawId}`
}

/** Store the scalar columns of the Caw rows about to be deleted. */
export async function saveRecawUndoSnapshot(
  db: Db,
  senderId: number,
  originalCawId: number,
  rows: Array<Record<string, any>>,
): Promise<void> {
  const value = rows.map(row => {
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined || (typeof v === 'object' && v !== null && !(v instanceof Date))) continue
      out[k] = v instanceof Date ? v.toISOString() : v
    }
    return out
  })
  const key = recawUndoSnapshotKey(senderId, originalCawId)
  await db.chainData.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  })
}

/** The stored rows, ready for caw.create, or null when there is no copy. */
export async function readRecawUndoSnapshot(
  db: Db,
  senderId: number,
  originalCawId: number,
): Promise<Array<Record<string, any>> | null> {
  const row = await db.chainData.findUnique({ where: { key: recawUndoSnapshotKey(senderId, originalCawId) } })
  if (!row || !Array.isArray(row.value)) return null
  return row.value.map((r: Record<string, any>) => {
    const out = { ...r }
    for (const f of DATE_FIELDS) if (typeof out[f] === 'string') out[f] = new Date(out[f])
    return out
  })
}

export async function dropRecawUndoSnapshot(db: Db, senderId: number, originalCawId: number): Promise<void> {
  await db.chainData.deleteMany({ where: { key: recawUndoSnapshotKey(senderId, originalCawId) } })
}
