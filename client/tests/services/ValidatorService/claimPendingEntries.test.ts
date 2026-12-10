import { expect } from 'chai'
import fs from 'fs'
import path from 'path'
import { claimPendingEntries, type TxQueueClaimDelegate } from '../../../src/services/ValidatorService/claimPendingEntries'

interface MockRow {
  id: number
  status: string
  signedTx: string
  createdAt: number
}

function makeInMemoryTxQueue(initialRows: MockRow[]) {
  const rows = new Map<number, MockRow>(initialRows.map((r) => [r.id, { ...r }]))
  let updateManyAndReturnCalls = 0
  let lastArgs: any = null

  const delegate: TxQueueClaimDelegate = {
    async updateManyAndReturn(args) {
      updateManyAndReturnCalls++
      lastArgs = args
      const matched: Array<{ id: number }> = []
      // Deliberately return in reverse ID order to verify caller order preservation
      for (const id of [...args.where.id.in].reverse()) {
        const row = rows.get(id)
        if (row && row.status === args.where.status) {
          row.status = args.data.status
          matched.push({ id: row.id })
        }
      }
      return matched
    },
  }

  // Simulates POST /api/txqueue/:id/cancel
  function cancelRow(id: number): number {
    const row = rows.get(id)
    if (row && row.status === 'pending') {
      row.status = 'cancelled'
      row.signedTx = ''
      return 1
    }
    return 0
  }

  return {
    delegate,
    rows,
    cancelRow,
    getCallCount: () => updateManyAndReturnCalls,
    getLastArgs: () => lastArgs,
  }
}

describe('ValidatorService claimPendingEntries (G-2)', () => {
  it('1) returns empty arrays without querying DB when entries is empty', async () => {
    const db = makeInMemoryTxQueue([])
    const res = await claimPendingEntries(db.delegate, [])
    expect(res).to.deep.equal({ claimed: [], skippedIds: [] })
    expect(db.getCallCount()).to.equal(0)
  })

  it('2) claims all pending rows with status="pending" guard and preserves original order', async () => {
    const entries: MockRow[] = [
      { id: 10, status: 'pending', signedTx: '0x10', createdAt: 100 },
      { id: 20, status: 'pending', signedTx: '0x20', createdAt: 200 },
      { id: 30, status: 'pending', signedTx: '0x30', createdAt: 300 },
    ]
    const db = makeInMemoryTxQueue(entries)

    const res = await claimPendingEntries(db.delegate, entries)
    expect(db.getCallCount()).to.equal(1)
    expect(db.getLastArgs()).to.deep.equal({
      where: { id: { in: [10, 20, 30] }, status: 'pending' },
      data: { status: 'processing' },
      select: { id: true },
    })
    expect(res.claimed.map((e) => e.id)).to.deep.equal([10, 20, 30])
    expect(res.skippedIds).to.deep.equal([])
    expect(db.rows.get(10)!.status).to.equal('processing')
    expect(db.rows.get(20)!.status).to.equal('processing')
    expect(db.rows.get(30)!.status).to.equal('processing')
  })

  it('3) does not overwrite concurrently cancelled rows and excludes them from claimed', async () => {
    const entries: MockRow[] = [
      { id: 1, status: 'pending', signedTx: '0x01', createdAt: 100 },
      { id: 2, status: 'pending', signedTx: '0x02', createdAt: 200 },
      { id: 3, status: 'pending', signedTx: '0x03', createdAt: 300 },
    ]
    const db = makeInMemoryTxQueue(entries)

    // Race: user cancels row #2 right after fetchPendingQueue() and before claim
    expect(db.cancelRow(2)).to.equal(1)
    expect(db.rows.get(2)!.status).to.equal('cancelled')

    const res = await claimPendingEntries(db.delegate, entries)
    expect(res.claimed.map((e) => e.id)).to.deep.equal([1, 3])
    expect(res.skippedIds).to.deep.equal([2])
    // Row #2 must stay 'cancelled' (never overwritten back to 'processing')
    expect(db.rows.get(2)!.status).to.equal('cancelled')
    expect(db.rows.get(1)!.status).to.equal('processing')
    expect(db.rows.get(3)!.status).to.equal('processing')
  })

  it('4) returns empty claimed and all IDs in skippedIds when every row was cancelled', async () => {
    const entries: MockRow[] = [
      { id: 5, status: 'pending', signedTx: '0x05', createdAt: 100 },
      { id: 6, status: 'pending', signedTx: '0x06', createdAt: 200 },
    ]
    const db = makeInMemoryTxQueue(entries)
    db.cancelRow(5)
    db.cancelRow(6)

    const res = await claimPendingEntries(db.delegate, entries)
    expect(res.claimed).to.deep.equal([])
    expect(res.skippedIds).to.deep.equal([5, 6])
    expect(db.rows.get(5)!.status).to.equal('cancelled')
    expect(db.rows.get(6)!.status).to.equal('cancelled')
  })

  it('5) preserves input order even when DB RETURNING returns rows in a different order', async () => {
    const entries: MockRow[] = [
      { id: 101, status: 'pending', signedTx: '0xa', createdAt: 1 },
      { id: 42, status: 'pending', signedTx: '0xb', createdAt: 2 },
      { id: 999, status: 'pending', signedTx: '0xc', createdAt: 3 },
    ]
    const db = makeInMemoryTxQueue(entries)

    const res = await claimPendingEntries(db.delegate, entries)
    expect(res.claimed.map((e) => e.id)).to.deep.equal([101, 42, 999])
  })

  it('6) verifies ValidatorService/index.ts uses claimPendingEntries for both ECDSA and ERC-1271 paths without unconditional processing updateMany', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../src/services/ValidatorService/index.ts'),
      'utf8',
    )
    const claimCalls = src.match(/claimPendingEntries\(prisma\.txQueue,/g) ?? []
    expect(claimCalls.length).to.equal(2)
    expect(src).to.not.match(/prisma\.txQueue\.updateMany\(\{\s*where:\s*\{\s*id:\s*\{\s*in:\s*(?:idsToMark|erc1271Ids)\s*\}\s*\},\s*data:\s*\{\s*status:\s*'processing'\s*\}/)
  })
})
