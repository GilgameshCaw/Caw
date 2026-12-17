// Two ActionsProcessed batches in one block.
//
// RawEventsGatherer stores each action with logIndex = (event log index) +
// (position in batch). A 10-action batch whose event is log 2 uses 2..11;
// a second batch in the same block whose event is log 3 uses 3..12. The
// ledger's "already processed" check must not treat the second batch's
// actions as replays of the first.

import { expect } from 'chai'

process.env.CLIENT_ID = '1'

import {
  recordAction,
  _resetForTests,
  _injectStateForTests,
  _peekState,
  type RuntimeState,
} from '../../../src/services/StakeLedger/index'
import { PRECISION } from '../../../src/services/StakeLedger/contractMath'

const SENDER = 42
const VALIDATOR = 7
const BLOCK = 1000n
const TX_A = '0xaaaa'
const TX_B = '0xbbbb'

function makeState(overrides: Partial<RuntimeState> = {}): RuntimeState {
  return {
    multiplier: PRECISION,
    totalCaw: 10_000_000n * PRECISION,
    capRatio: 0n,
    capLastUpdatedAt: 0n,
    ownership: new Map([[SENDER, 1_000_000n * PRECISION]]),
    lastBlock: 0n,
    lastLogIndex: -1,
    halted: false,
    ...overrides,
  }
}

// Minimal Prisma tx fake: keeps CawOwnershipSnapshot rows so the
// per-action lookup sees what earlier calls wrote.
function makeTx() {
  const snapshots: any[] = []
  const tx: any = {
    cawOwnershipSnapshot: {
      findFirst: async ({ where }: any) => snapshots.find(r =>
        r.blockNumber === where.blockNumber &&
        r.txHash === where.txHash &&
        r.logIndex === where.logIndex &&
        r.actionIndex === where.actionIndex &&
        (where.reason?.not === undefined || r.reason !== where.reason.not),
      ) ?? null,
      createMany: async ({ data }: any) => { snapshots.push(...data); return { count: data.length } },
      create: async ({ data }: any) => { snapshots.push(data); return data },
    },
    rewardMultiplierSnapshot: { createMany: async ({ data }: any) => ({ count: data.length }) },
    cawOwnershipCurrent: { upsert: async () => ({}) },
    user: { updateMany: async () => ({ count: 0 }) },
    stakeLedgerState: { upsert: async () => ({}) },
  }
  return { tx, snapshots }
}

const caw = (cawonce: number) => ({ actionType: 0, senderId: SENDER, cawonce, text: 'hi', amounts: [] as string[] })

async function record(tx: any, txHash: string, logIndex: number, cawonce: number) {
  const commit = await recordAction(tx, {
    rawAction: caw(cawonce) as any,
    validatorId: VALIDATOR,
    blockNumber: BLOCK,
    blockTimestamp: new Date('2026-12-01T00:00:00Z'),
    txHash,
    logIndex,
    actionIndex: 0,
  })
  commit?.()
  return commit
}

describe('StakeLedger / two batches in one block', () => {
  beforeEach(() => _resetForTests())

  it('applies the second batch even when its logIndex values overlap the first', async () => {
    _injectStateForTests(makeState())
    const { tx } = makeTx()
    // Batch A: event log 2, actions at 2 and 3.
    expect(await record(tx, TX_A, 2, 1)).to.not.equal(null)
    expect(await record(tx, TX_A, 3, 2)).to.not.equal(null)
    const afterA = _peekState()!.ownership.get(SENDER)
    // Batch B: event log 3, first action at 3 (overlaps A's last).
    expect(await record(tx, TX_B, 3, 3)).to.not.equal(null)
    expect(_peekState()!.ownership.get(SENDER)).to.not.equal(afterA)
  })

  it('still skips a replay of an action already applied in the same tx', async () => {
    _injectStateForTests(makeState())
    const { tx } = makeTx()
    await record(tx, TX_A, 2, 1)
    await record(tx, TX_A, 3, 2)
    expect(await record(tx, TX_A, 2, 1)).to.equal(null)
  })

  it('skips a replay of an earlier tx in the cursor block', async () => {
    _injectStateForTests(makeState())
    const { tx } = makeTx()
    await record(tx, TX_A, 2, 1)
    await record(tx, TX_B, 3, 2)
    expect(await record(tx, TX_A, 2, 1)).to.equal(null)
  })

  it('after a restart (tx unknown) skips what is on disk and applies what is not', async () => {
    _injectStateForTests(makeState())
    const { tx } = makeTx()
    await record(tx, TX_A, 2, 1)
    await record(tx, TX_A, 3, 2)
    const s = _peekState()!
    _resetForTests()
    _injectStateForTests(makeState({
      ownership: new Map(s.ownership), multiplier: s.multiplier, totalCaw: s.totalCaw,
      lastBlock: s.lastBlock, lastLogIndex: s.lastLogIndex, lastTxHash: null,
    }))
    expect(await record(tx, TX_A, 3, 2)).to.equal(null)
    expect(await record(tx, TX_B, 3, 3)).to.not.equal(null)
  })

  it('earlier and later blocks keep the plain cursor rule', async () => {
    _injectStateForTests(makeState({ lastBlock: BLOCK, lastLogIndex: 5, lastTxHash: TX_A }))
    const { tx } = makeTx()
    const older = await recordAction(tx, {
      rawAction: caw(9) as any, validatorId: VALIDATOR, blockNumber: BLOCK - 1n,
      blockTimestamp: new Date(), txHash: TX_B, logIndex: 50, actionIndex: 0,
    })
    expect(older).to.equal(null)
    const newer = await recordAction(tx, {
      rawAction: caw(10) as any, validatorId: VALIDATOR, blockNumber: BLOCK + 1n,
      blockTimestamp: new Date(), txHash: TX_B, logIndex: 0, actionIndex: 0,
    })
    expect(newer).to.not.equal(null)
  })
})
