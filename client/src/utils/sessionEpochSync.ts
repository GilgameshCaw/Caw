// Keep SessionKey rows in step with the ledger's session epochs.
//
// When a name changes hands on L2, CawProfileLedger._setOwnerOf bumps
// ownerSessionEpoch[prev] (every wallet-scoped session of the previous
// holder dies) and tokenSessionEpoch[tokenId] (token-scoped sessions for
// that name die). No SessionRevoked event is emitted, so without this the
// node's SessionKey rows stay active: POST /api/actions keeps accepting
// actions signed with a dead session, and they fail on chain.
//
// OwnerSet(tokenId, newOwner) carries no previous owner, so the L1 Transfer
// watcher records each `from` address here first. When OwnerSet lands on L2,
// every active row of those addresses that can be affected is checked with
// validSession() and marked revoked if the chain says it no longer holds.
//
// The hint row is shared by the L1 watcher and L2 sync, so every write is a
// compare-and-set on the value that was read: a hint recorded while the other
// side is mid-way is never overwritten or deleted. An OwnerSet that could not
// finish leaves `pendingOwner` on the hint, and retryPendingOwnerSets() picks
// it up on the next sync tick instead of waiting for another OwnerSet.

type Db = { chainData: any; sessionKey: any }

/** What CawProfileLedger.validSession returns: a zeroed struct when the epoch no longer matches. */
export type ReadValidSession = (owner: string, sessionKey: string) => Promise<{ expiry: bigint }>

type Hint = { owners: string[]; pendingOwner?: string }

const ZERO = '0x0000000000000000000000000000000000000000'
const HINT_PREFIX = 'session-epoch-prev-owners:'
const CAS_ATTEMPTS = 5

export function prevOwnerHintKey(tokenId: number): string {
  return `${HINT_PREFIX}${tokenId}`
}

function readHint(row: any): Hint {
  const v = row?.value
  const owners: string[] = Array.isArray(v?.owners) ? v.owners : []
  const pendingOwner = typeof v?.pendingOwner === 'string' ? v.pendingOwner : undefined
  return pendingOwner ? { owners, pendingOwner } : { owners }
}

/**
 * Apply `next` to the hint row for `key` with compare-and-set. `next` returns
 * the new value, `null` to delete the row, or `undefined` for no change.
 * Returns false only if every attempt lost a race.
 */
async function updateHint(
  db: Db,
  key: string,
  next: (hint: Hint, exists: boolean) => Hint | null | undefined,
): Promise<boolean> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const row = await db.chainData.findUnique({ where: { key } })
    const value = next(readHint(row), !!row)
    if (value === undefined) return true
    if (!row) {
      if (value === null) return true
      try {
        await db.chainData.create({ data: { key, value } })
        return true
      } catch (err: any) {
        if (err?.code === 'P2002') continue
        throw err
      }
    }
    const where = { key, value: { equals: row.value } }
    const res = value === null
      ? await db.chainData.deleteMany({ where })
      : await db.chainData.updateMany({ where, data: { value } })
    if ((res?.count ?? 0) === 1) return true
  }
  return false
}

/** Called for every L1 Transfer that is not a mint: `from` may lose its sessions once L2 catches up. */
export async function recordPrevOwnerHint(db: Db, tokenId: number, fromAddr: string): Promise<void> {
  const from = fromAddr.toLowerCase()
  if (from === ZERO) return
  const ok = await updateHint(db, prevOwnerHintKey(tokenId), hint =>
    hint.owners.includes(from) ? undefined : { ...hint, owners: [...hint.owners, from] })
  if (!ok) throw new Error(`Could not record previous owner for tokenId=${tokenId}: hint kept changing`)
}

/** Leave a note that OwnerSet(tokenId, newOwner) still has to be applied. */
export async function markOwnerSetPending(db: Db, tokenId: number, newOwner: string): Promise<void> {
  const owner = newOwner.toLowerCase()
  await updateHint(db, prevOwnerHintKey(tokenId), hint =>
    hint.pendingOwner === owner ? undefined : { ...hint, pendingOwner: owner })
}

/**
 * Handle OwnerSet(tokenId, newOwner) from the L2 ledger. Returns how many
 * SessionKey rows were marked revoked. A failed validSession read keeps the
 * hint with `pendingOwner` set, so retryPendingOwnerSets() tries again.
 */
export async function invalidateSessionsAfterOwnerSet(
  db: Db,
  readValidSession: ReadValidSession,
  tokenId: number,
  newOwner: string,
): Promise<number> {
  const key = prevOwnerHintKey(tokenId)
  const row = await db.chainData.findUnique({ where: { key } })
  if (!row) return 0
  const read = readHint(row)
  const owner = newOwner.toLowerCase()
  const candidates = read.owners.filter(a => a !== owner)

  let revoked = 0
  let unread = false
  if (candidates.length > 0) {
    const rows = await db.sessionKey.findMany({
      where: {
        ownerAddress: { in: candidates },
        revokedAt: null,
        profileId: { in: [0, tokenId] },
      },
      select: { ownerAddress: true, sessionAddress: true },
    })

    for (const r of rows) {
      let expiry: bigint
      try {
        expiry = BigInt((await readValidSession(r.ownerAddress, r.sessionAddress)).expiry)
      } catch {
        unread = true
        continue
      }
      if (expiry !== 0n) continue
      const res = await db.sessionKey.updateMany({
        where: { ownerAddress: r.ownerAddress, sessionAddress: r.sessionAddress, revokedAt: null },
        data: { revokedAt: new Date(), lastSyncedAt: new Date() },
      })
      revoked += res?.count ?? 0
    }
  }

  // Drop only the owners handled here. A hint recorded meanwhile stays for
  // the next OwnerSet; a newer pendingOwner (a later OwnerSet) is kept.
  await updateHint(db, key, hint => {
    if (unread) {
      return hint.pendingOwner === owner ? undefined : { ...hint, pendingOwner: owner }
    }
    const owners = hint.owners.filter(a => !read.owners.includes(a))
    const pendingOwner = hint.pendingOwner === owner ? undefined : hint.pendingOwner
    if (owners.length === 0 && !pendingOwner) return null
    return pendingOwner ? { owners, pendingOwner } : { owners }
  })
  return revoked
}

/**
 * Retry every OwnerSet that could not finish (a failed validSession read or a
 * DB error in the handler). Safe to call on every sync tick.
 */
export async function retryPendingOwnerSets(db: Db, readValidSession: ReadValidSession): Promise<number> {
  const rows = await db.chainData.findMany({ where: { key: { startsWith: HINT_PREFIX } } })
  let revoked = 0
  for (const row of rows) {
    const { pendingOwner } = readHint(row)
    if (!pendingOwner) continue
    const tokenId = Number(String(row.key).slice(HINT_PREFIX.length))
    if (!Number.isInteger(tokenId)) continue
    try {
      revoked += await invalidateSessionsAfterOwnerSet(db, readValidSession, tokenId, pendingOwner)
    } catch {
      // Stays pending; tried again next tick.
    }
  }
  return revoked
}
