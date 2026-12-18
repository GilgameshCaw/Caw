// RewardMultiplierSnapshot must keep one row per action even when two
// transactions in one block produce the same (blockNumber, logIndex,
// actionIndex). RawEvent logIndex is the batch's log index plus the action's
// position in the batch, so a 2-action batch at log 2 (positions 2, 3) and
// a 1-action batch at log 3 (position 3) overlap.
//
// Integration-style: writes through the same createMany(skipDuplicates)
// call shape StakeLedger.recordAction uses, against a real database.
// Requires DATABASE_URL to point at a disposable caw_test_* database; the
// suite is skipped otherwise.

import { expect } from 'chai'
import { PrismaClient } from '@prisma/client'

const dbUrl = process.env.DATABASE_URL ?? ''
const usable = /\/caw_test_[A-Za-z0-9_]*(\?|$)/.test(dbUrl)

const BLOCK = 990000001n
const TX_A = '0x' + 'a'.repeat(64)
const TX_B = '0x' + 'b'.repeat(64)

function row(txHash: string, logIndex: number, before: string, after: string) {
  return {
    blockNumber: BLOCK,
    txHash,
    logIndex,
    actionIndex: 0,
    blockTimestamp: new Date('2026-12-18T00:00:00Z'),
    multiplierBefore: before,
    multiplierAfter: after,
    communalAmount: '1',
    actionType: 'CAW',
  }
}

;(usable ? describe : describe.skip)('RewardMultiplierSnapshot key', () => {
  const prisma = new PrismaClient()

  async function reset() {
    await prisma.rewardMultiplierSnapshot.deleteMany({ where: { blockNumber: BLOCK } })
  }

  before(reset)
  after(async () => {
    await reset()
    await prisma.$disconnect()
  })

  it('keeps a row for each tx when positions overlap in one block', async () => {
    // Tx A: two actions at derived positions 2 and 3.
    await prisma.rewardMultiplierSnapshot.createMany({
      data: [row(TX_A, 2, '100', '101'), row(TX_A, 3, '101', '102')],
      skipDuplicates: true,
    })
    // Tx B: one action at derived position 3.
    await prisma.rewardMultiplierSnapshot.createMany({
      data: [row(TX_B, 3, '102', '103')],
      skipDuplicates: true,
    })

    const rows = await prisma.rewardMultiplierSnapshot.findMany({
      where: { blockNumber: BLOCK },
      orderBy: [{ multiplierBefore: 'asc' }],
    })
    expect(rows.map(r => `${r.txHash.slice(0, 3)}:${r.logIndex}`)).to.deep.equal([
      '0xa:2',
      '0xa:3',
      '0xb:3',
    ])
  })

  it('still dedupes a replay of the same action', async () => {
    const res = await prisma.rewardMultiplierSnapshot.createMany({
      data: [row(TX_B, 3, '102', '103')],
      skipDuplicates: true,
    })
    expect(res.count).to.equal(0)
    expect(await prisma.rewardMultiplierSnapshot.count({ where: { blockNumber: BLOCK } })).to.equal(3)
  })
})
