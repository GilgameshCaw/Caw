// The daily reconciler must compare our cached ownership with the chain at
// the point the ledger has reached, not at HEAD. Reading HEAD while the
// ledger trails it turned every not-yet-processed credit into a "deposit",
// which was then counted again when the ledger processed the action.

import { expect } from 'chai'
import { runDailyReconciliation } from '../../../src/services/StakeLedger/dailyReconciler'

type Snap = { id: bigint; tokenId: number; blockNumber: bigint; reason: string; blockTimestamp: Date }

function fakeDb(snaps: Snap[], current: Record<number, bigint>) {
  const writes: Array<{ tokenId: number; ownership: string }> = []
  const matches = (s: Snap, where: any) =>
    (where.tokenId === undefined || s.tokenId === where.tokenId) &&
    (!where.reason?.not || s.reason !== where.reason.not) &&
    (where.blockNumber?.gt === undefined || s.blockNumber > where.blockNumber.gt) &&
    (!where.blockTimestamp?.gte || s.blockTimestamp >= where.blockTimestamp.gte)
  const snapshot = {
    findMany: async ({ where }: any) => [...new Set(snaps.filter(s => matches(s, where)).map(s => s.tokenId))].map(tokenId => ({ tokenId })),
    findFirst: async ({ where }: any) => {
      const hits = snaps.filter(s => matches(s, where)).sort((a, b) => Number(b.id - a.id))
      return hits[0] ?? null
    },
    create: async () => ({}),
  }
  const cur = {
    findUnique: async ({ where }: any) => (where.tokenId in current ? { ownership: current[where.tokenId].toString() } : null),
    upsert: async ({ where, update }: any) => { writes.push({ tokenId: where.tokenId, ownership: update.ownership }) },
  }
  const db: any = {
    cawOwnershipSnapshot: snapshot,
    cawOwnershipCurrent: cur,
    stakeLedgerState: { findFirst: async () => ({ multiplier: (10n ** 18n).toString() }) },
    $transaction: async (fn: any) => fn(db),
  }
  return { db, writes }
}

describe('StakeLedger daily reconciler — compares at the ledger cursor', () => {
  const now = new Date()
  // Ledger has recorded actions up to L2 block 1000. Token 7 got a LIKE at
  // block 1005 that the ledger hasn't processed yet (chain HEAD includes it).
  const snaps: Snap[] = [
    { id: 1n, tokenId: 7, blockNumber: 990n, reason: 'ACTION_RECIPIENT', blockTimestamp: now },
    { id: 2n, tokenId: 9, blockNumber: 1000n, reason: 'ACTION_SPEND_BASE', blockTimestamp: now },
  ]
  const atBlock: Record<string, bigint> = { '999': 100n, head: 180n }

  it('does not mistake a credit the ledger has not processed yet for a deposit', async () => {
    const { db, writes } = fakeDb(snaps, { 7: 100n, 9: 50n })
    const blocks: bigint[] = []
    const r = await runDailyReconciliation({
      db,
      readOwnership: async (tokenId, blockTag) => {
        blocks.push(blockTag)
        // HEAD would say 180 for token 7; at the cursor it is still 100.
        return tokenId === 7 ? atBlock[blockTag.toString()] ?? atBlock.head : 50n
      },
    })
    expect(blocks.every(b => b === 999n)).to.equal(true)
    expect(r.depositsDiscovered).to.equal(0)
    expect(writes).to.have.length(0)
    // Token 9 was touched in the cursor block itself → skipped this run.
    expect(r.skipped).to.equal(1)
    expect(r.matched).to.equal(1)
  })

  it('still discovers a real deposit that landed before the cursor', async () => {
    const { db, writes } = fakeDb(snaps, { 7: 100n, 9: 50n })
    const r = await runDailyReconciliation({ db, readOwnership: async (t) => (t === 7 ? 130n : 50n) })
    expect(r.depositsDiscovered).to.equal(1)
    expect(writes).to.deep.equal([{ tokenId: 7, ownership: '130' }])
  })

  it('ignores the L1 block a deposit wrote when finding the cursor', async () => {
    const withDeposit = [...snaps, { id: 3n, tokenId: 7, blockNumber: 5n, reason: 'DEPOSIT', blockTimestamp: now }]
    const { db } = fakeDb(withDeposit, { 7: 100n, 9: 50n })
    const blocks: bigint[] = []
    await runDailyReconciliation({ db, readOwnership: async (_t, b) => { blocks.push(b); return 100n } })
    expect(blocks[0]).to.equal(999n)
  })

  it('skips a token whose historical read fails instead of reading HEAD', async () => {
    const { db, writes } = fakeDb(snaps, { 7: 100n, 9: 50n })
    const r = await runDailyReconciliation({ db, readOwnership: async () => { throw new Error('missing trie node') } })
    expect(r.checked).to.equal(0)
    expect(writes).to.have.length(0)
  })
})
