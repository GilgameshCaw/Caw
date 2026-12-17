// The ledger and the poll rules must use the block's timestamp, not the time
// this node stored the RawEvent (RawEvent.createdAt) or the time it happens to
// process the action.

import { expect } from 'chai'
import {
  _setBlockTimeReaderForTests,
  isVoteTooLate,
  pollEndsAt,
  resolveBlockTime,
} from '../../../src/services/ActionProcessor/blockTime'
import { getActionCost } from '../../../src/utils/cawActionCosts'

describe('ActionProcessor blockTime', () => {
  afterEach(() => _setBlockTimeReaderForTests(null))

  it('returns the block timestamp, not the insert time, and reads each block once', async () => {
    let reads = 0
    _setBlockTimeReaderForTests(async (n) => { reads++; return n === 100n ? 1_790_000_000 : null })
    const insertedLater = new Date(1_790_000_000_000 + 7_200_000)
    const t1 = await resolveBlockTime(100n, insertedLater)
    const t2 = await resolveBlockTime(100n, insertedLater)
    expect(t1.getTime()).to.equal(1_790_000_000_000)
    expect(t2.getTime()).to.equal(1_790_000_000_000)
    expect(reads).to.equal(1)
  })

  it('retries once, then falls back to the given time', async () => {
    let reads = 0
    _setBlockTimeReaderForTests(async () => { reads++; throw new Error('rpc down') })
    const fallback = new Date(123_000)
    expect((await resolveBlockTime(5n, fallback)).getTime()).to.equal(123_000)
    expect(reads).to.equal(2)
    let n = 0
    _setBlockTimeReaderForTests(async () => { n++; if (n === 1) throw new Error('blip'); return 1_000 })
    expect((await resolveBlockTime(6n, fallback)).getTime()).to.equal(1_000_000)
  })

  it('a cap sample fresh at the block stays fresh however late the event is stored', async () => {
    const ratio = 6790207473144214254423584n
    const sampleAt = 1790395616n
    const blockSec = sampleAt + 23n * 3600n
    _setBlockTimeReaderForTests(async () => Number(blockSec))
    const insertedAt = new Date(Number(blockSec + 2n * 3600n) * 1000)
    const ledgerTime = await resolveBlockTime(47320443n, insertedAt)
    const cost = getActionCost('CAW', ratio, sampleAt, BigInt(Math.floor(ledgerTime.getTime() / 1000)))
    // CawActions._getCost at the block: capped at 382 CAW. The insert time
    // (25h after the sample) would have given the 5000 CAW baseline.
    expect(cost.spend).to.equal(382n)
    expect(getActionCost('CAW', ratio, sampleAt, BigInt(Math.floor(insertedAt.getTime() / 1000))).spend).to.equal(5000n)
  })

  it('poll deadline and vote check depend only on block times', () => {
    const posted = new Date(1_790_000_000_000)
    const endsAt = pollEndsAt(posted, 3600)!
    expect(endsAt.getTime()).to.equal(1_790_003_600_000)
    expect(isVoteTooLate(endsAt, new Date(1_790_003_600_000))).to.equal(false)
    expect(isVoteTooLate(endsAt, new Date(1_790_003_600_001))).to.equal(true)
    expect(pollEndsAt(posted, null)).to.equal(null)
    expect(isVoteTooLate(null, new Date(8.64e15))).to.equal(false)
  })
})
