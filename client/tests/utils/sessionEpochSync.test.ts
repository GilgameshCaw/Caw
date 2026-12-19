// Quick Sign sessions of a name's previous holder must stop being accepted
// once the transfer reaches L2.
//
// CawProfileLedger._setOwnerOf bumps ownerSessionEpoch[prev] and
// tokenSessionEpoch[tokenId] without emitting SessionRevoked, so the node's
// SessionKey rows stayed active and POST /api/actions kept accepting actions
// that then failed on chain.
//
// Runs against an in-memory fake of the Prisma calls, no database.

import { expect } from 'chai'
import {
  recordPrevOwnerHint,
  invalidateSessionsAfterOwnerSet,
  prevOwnerHintKey,
} from '../../src/utils/sessionEpochSync'

const SELLER = '0x00000000000000000000000000000000000000aa'
const BUYER = '0x00000000000000000000000000000000000000bb'
const OTHER = '0x00000000000000000000000000000000000000cc'
const ZERO = '0x0000000000000000000000000000000000000000'
const TOKEN = 42

type Row = { ownerAddress: string; sessionAddress: string; profileId: number; revokedAt: Date | null }

function fakeDb(rows: Row[]) {
  const chainData = new Map<string, any>()
  const db: any = {
    chainData: {
      async findUnique({ where }: any) { return chainData.get(where.key) ?? null },
      async upsert({ where, create, update }: any) {
        chainData.set(where.key, { key: where.key, value: (chainData.has(where.key) ? update : create).value })
      },
      async deleteMany({ where }: any) { return { count: chainData.delete(where.key) ? 1 : 0 } },
    },
    sessionKey: {
      async findMany({ where }: any) {
        return rows.filter(r =>
          where.ownerAddress.in.includes(r.ownerAddress) &&
          r.revokedAt === null &&
          where.profileId.in.includes(r.profileId))
      },
      async updateMany({ where, data }: any) {
        let count = 0
        for (const r of rows) {
          if (r.ownerAddress === where.ownerAddress && r.sessionAddress === where.sessionAddress && r.revokedAt === null) {
            r.revokedAt = data.revokedAt
            count++
          }
        }
        return { count }
      },
    },
  }
  return { db, chainData }
}

const row = (ownerAddress: string, sessionAddress: string, profileId = 0): Row =>
  ({ ownerAddress, sessionAddress, profileId, revokedAt: null })

/** validSession as the chain answers it: `dead` keys come back zeroed. */
const chain = (dead: string[]) => async (_owner: string, key: string) => ({ expiry: dead.includes(key) ? 0n : 9_999_999_999n })

describe('sessionEpochSync', () => {
  it('marks the seller\'s dead wallet session revoked when the sale lands on L2', async () => {
    const rows = [row(SELLER, '0xs1'), row(BUYER, '0xb1')]
    const { db, chainData } = fakeDb(rows)
    await recordPrevOwnerHint(db, TOKEN, SELLER)
    const n = await invalidateSessionsAfterOwnerSet(db, chain(['0xs1']), TOKEN, BUYER)
    expect(n).to.equal(1)
    expect(rows[0].revokedAt).to.be.instanceOf(Date)
    expect(rows[1].revokedAt).to.equal(null)
    expect(chainData.has(prevOwnerHintKey(TOKEN))).to.equal(false)
  })

  it('leaves a session the chain still accepts (re-registered after the transfer)', async () => {
    const rows = [row(SELLER, '0xs2')]
    const { db } = fakeDb(rows)
    await recordPrevOwnerHint(db, TOKEN, SELLER)
    const n = await invalidateSessionsAfterOwnerSet(db, chain([]), TOKEN, BUYER)
    expect(n).to.equal(0)
    expect(rows[0].revokedAt).to.equal(null)
  })

  it('does not touch the seller\'s token-scoped sessions for other names', async () => {
    const rows = [row(SELLER, '0xother-name', 7), row(SELLER, '0xthis-name', TOKEN)]
    const { db } = fakeDb(rows)
    await recordPrevOwnerHint(db, TOKEN, SELLER)
    await invalidateSessionsAfterOwnerSet(db, chain(['0xother-name', '0xthis-name']), TOKEN, BUYER)
    expect(rows[0].revokedAt).to.equal(null)
    expect(rows[1].revokedAt).to.be.instanceOf(Date)
  })

  it('does nothing for a mint, and nothing when the name came back to the same wallet', async () => {
    const rows = [row(SELLER, '0xs3')]
    const { db, chainData } = fakeDb(rows)
    await recordPrevOwnerHint(db, TOKEN, ZERO)
    expect(chainData.size).to.equal(0)
    await recordPrevOwnerHint(db, TOKEN, SELLER)
    const n = await invalidateSessionsAfterOwnerSet(db, chain(['0xs3']), TOKEN, SELLER)
    expect(n).to.equal(0)
    expect(rows[0].revokedAt).to.equal(null)
  })

  it('checks every holder the name passed through before L2 caught up', async () => {
    const rows = [row(SELLER, '0xs4'), row(OTHER, '0xo4')]
    const { db } = fakeDb(rows)
    await recordPrevOwnerHint(db, TOKEN, SELLER)
    await recordPrevOwnerHint(db, TOKEN, OTHER)
    await recordPrevOwnerHint(db, TOKEN, OTHER) // a rescan records it once
    const n = await invalidateSessionsAfterOwnerSet(db, chain(['0xs4', '0xo4']), TOKEN, BUYER)
    expect(n).to.equal(2)
  })

  it('keeps the hint for a retry when validSession cannot be read', async () => {
    const rows = [row(SELLER, '0xs5')]
    const { db, chainData } = fakeDb(rows)
    await recordPrevOwnerHint(db, TOKEN, SELLER)
    const n = await invalidateSessionsAfterOwnerSet(db, async () => { throw new Error('rpc down') }, TOKEN, BUYER)
    expect(n).to.equal(0)
    expect(rows[0].revokedAt).to.equal(null)
    expect(chainData.has(prevOwnerHintKey(TOKEN))).to.equal(true)
  })
})
