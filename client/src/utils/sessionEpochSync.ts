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

type Db = { chainData: any; sessionKey: any }

/** What CawProfileLedger.validSession returns: a zeroed struct when the epoch no longer matches. */
export type ReadValidSession = (owner: string, sessionKey: string) => Promise<{ expiry: bigint }>

const ZERO = '0x0000000000000000000000000000000000000000'

export function prevOwnerHintKey(tokenId: number): string {
  return `session-epoch-prev-owners:${tokenId}`
}

/** Called for every L1 Transfer that is not a mint: `from` may lose its sessions once L2 catches up. */
export async function recordPrevOwnerHint(db: Db, tokenId: number, fromAddr: string): Promise<void> {
  const from = fromAddr.toLowerCase()
  if (from === ZERO) return
  const key = prevOwnerHintKey(tokenId)
  const row = await db.chainData.findUnique({ where: { key } })
  const owners: string[] = Array.isArray(row?.value?.owners) ? row.value.owners : []
  if (owners.includes(from)) return
  const value = { owners: [...owners, from] }
  await db.chainData.upsert({ where: { key }, create: { key, value }, update: { value } })
}

/**
 * Handle OwnerSet(tokenId, newOwner) from the L2 ledger. Returns how many
 * SessionKey rows were marked revoked. A failed validSession read leaves that
 * row and the hints alone, so the next OwnerSet or a rescan can retry.
 */
export async function invalidateSessionsAfterOwnerSet(
  db: Db,
  readValidSession: ReadValidSession,
  tokenId: number,
  newOwner: string,
): Promise<number> {
  const key = prevOwnerHintKey(tokenId)
  const row = await db.chainData.findUnique({ where: { key } })
  const hinted: string[] = Array.isArray(row?.value?.owners) ? row.value.owners : []
  const owner = newOwner.toLowerCase()
  const candidates = hinted.filter(a => a !== owner)
  if (candidates.length === 0) {
    if (row) await db.chainData.deleteMany({ where: { key } })
    return 0
  }

  const rows = await db.sessionKey.findMany({
    where: {
      ownerAddress: { in: candidates },
      revokedAt: null,
      profileId: { in: [0, tokenId] },
    },
    select: { ownerAddress: true, sessionAddress: true },
  })

  let revoked = 0
  let unread = false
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

  if (!unread) await db.chainData.deleteMany({ where: { key } })
  return revoked
}
