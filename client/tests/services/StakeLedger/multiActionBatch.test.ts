import { expect } from 'chai'
import { prisma } from '../../../src/prismaClient'
import {
  PRECISION,
  ownershipFromBalance,
} from '../../../src/services/StakeLedger/contractMath'
import type { PrismaTransactionClient, RawAction } from '../../../src/services/ActionProcessor/types'

// Set NETWORK_ID / CLIENT_ID before loading StakeLedger (top-level IIFE reads it).
process.env.NETWORK_ID = process.env.NETWORK_ID || '1'
process.env.CLIENT_ID = process.env.CLIENT_ID || '1'

const {
  ensureBooted,
  recordAction,
  _peekState,
  _resetForTests,
  _setActionsContractForTests,
} = require('../../../src/services/StakeLedger/index') as typeof import('../../../src/services/StakeLedger/index')

interface InMemoryDb {
  stakeLedgerState: {
    networkId: number
    totalCaw: string
    multiplier: string
    lastBlock: bigint
    lastLogIndex: number
  } | null
  ownershipCurrent: Map<number, string>
  ownershipSnapshots: Array<{
    tokenId: number
    blockNumber: bigint
    logIndex: number
    actionIndex: number | null
    ownership: string
    multiplier: string
    balance: string
    delta: string
    reason: string
    actionType: string
    counterpartyTokenId: number | null
  }>
  multiplierSnapshots: Array<{
    blockNumber: bigint
    logIndex: number
    actionIndex: number
    multiplierBefore: string
    multiplierAfter: string
    communalAmount: string
    actionType: string
  }>
}

function createInMemoryDb(initialBalances: Record<number, bigint>): InMemoryDb {
  let totalCaw = 0n
  const ownershipCurrent = new Map<number, string>()
  for (const [idStr, bal] of Object.entries(initialBalances)) {
    ownershipCurrent.set(Number(idStr), bal.toString()) // at multiplier = PRECISION, ownership == balance
    totalCaw += bal
  }
  return {
    stakeLedgerState: {
      networkId: 1,
      totalCaw: totalCaw.toString(),
      multiplier: PRECISION.toString(),
      lastBlock: 99n,
      lastLogIndex: 0,
    },
    ownershipCurrent,
    ownershipSnapshots: [],
    multiplierSnapshots: [],
  }
}

function createMockTx(db: InMemoryDb): PrismaTransactionClient {
  return {
    rewardMultiplierSnapshot: {
      createMany: async ({ data }: { data: any[] }) => {
        for (const row of data) db.multiplierSnapshots.push(row)
        return { count: data.length }
      },
    },
    cawOwnershipSnapshot: {
      createMany: async ({ data }: { data: any[] }) => {
        for (const row of data) db.ownershipSnapshots.push(row)
        return { count: data.length }
      },
    },
    cawOwnershipCurrent: {
      upsert: async ({ where, create, update }: any) => {
        db.ownershipCurrent.set(where.tokenId, update?.ownership ?? create.ownership)
        return { tokenId: where.tokenId, ownership: db.ownershipCurrent.get(where.tokenId) }
      },
    },
    user: {
      updateMany: async () => ({ count: 0 }),
    },
    stakeLedgerState: {
      upsert: async ({ create, update }: any) => {
        db.stakeLedgerState = {
          networkId: create.networkId,
          totalCaw: update?.totalCaw ?? create.totalCaw,
          multiplier: update?.multiplier ?? create.multiplier,
          lastBlock: BigInt(update?.lastBlock ?? create.lastBlock),
          lastLogIndex: update?.lastLogIndex ?? create.lastLogIndex,
        }
        return db.stakeLedgerState
      },
    },
  } as unknown as PrismaTransactionClient
}

function makeLikeAction(senderId: number, receiverId: number, cawonce: number, overrides: Partial<RawAction> = {}): RawAction {
  return {
    actionType: 1, // LIKE (fixed cost, communal + receiver distribution)
    senderId: BigInt(senderId),
    receiverId: BigInt(receiverId),
    receiverCawonce: 1n,
    clientId: 1n,
    cawonce: BigInt(cawonce),
    recipients: [],
    amounts: [],
    text: '',
    ...overrides,
  } as unknown as RawAction
}

describe('StakeLedger / multiActionBatch cursor & tip multiplier', () => {
  const savedPrisma: Record<string, any> = {}
  let lastOwnFindFirstWhere: any = null

  function attachPrismaMocks(db: InMemoryDb) {
    const p = prisma as any
    lastOwnFindFirstWhere = null
    savedPrisma.stakeLedgerState = p.stakeLedgerState
    savedPrisma.cawOwnershipCurrent = p.cawOwnershipCurrent
    savedPrisma.cawOwnershipSnapshot = p.cawOwnershipSnapshot
    savedPrisma.rewardMultiplierSnapshot = p.rewardMultiplierSnapshot
    savedPrisma.chainData = p.chainData

    p.stakeLedgerState = {
      findUnique: async () => db.stakeLedgerState,
    }
    p.cawOwnershipCurrent = {
      findMany: async () =>
        Array.from(db.ownershipCurrent.entries()).map(([tokenId, ownership]) => ({
          tokenId,
          ownership,
        })),
    }
    p.cawOwnershipSnapshot = {
      findFirst: async ({ where }: any) => {
        lastOwnFindFirstWhere = where
        const excludeNull = where?.actionIndex && where.actionIndex.not === null
        const matches = db.ownershipSnapshots
          .filter(
            (r) =>
              r.blockNumber === where.blockNumber &&
              r.logIndex === where.logIndex &&
              (!excludeNull || r.actionIndex !== null),
          )
          // Mirror PostgreSQL ORDER BY actionIndex DESC (NULLS FIRST)
          .sort((a, b) => {
            if (a.actionIndex === null && b.actionIndex === null) return 0
            if (a.actionIndex === null) return -1
            if (b.actionIndex === null) return 1
            return b.actionIndex - a.actionIndex
          })
        return matches[0] ? { actionIndex: matches[0].actionIndex } : null
      },
    }
    p.rewardMultiplierSnapshot = {
      findFirst: async ({ where }: any) => {
        const matches = db.multiplierSnapshots
          .filter((r) => r.blockNumber === where.blockNumber && r.logIndex === where.logIndex)
          .sort((a, b) => b.actionIndex - a.actionIndex)
        return matches[0] ? { actionIndex: matches[0].actionIndex } : null
      },
    }
    p.chainData = {
      findUnique: async () => null,
      upsert: async () => null,
    }
  }

  function restorePrismaMocks() {
    const p = prisma as any
    for (const [k, v] of Object.entries(savedPrisma)) {
      p[k] = v
    }
  }

  beforeEach(() => {
    _resetForTests()
    _setActionsContractForTests({ capState: async () => [0n, 0n] })
  })

  afterEach(() => {
    _resetForTests()
    _setActionsContractForTests(null)
    restorePrismaMocks()
  })

  it('applies all 3 actions (actionIndex 0, 1, 2) in the same (blockNumber, logIndex) batch', async () => {
    const startBal = 10_000n * PRECISION
    const db = createInMemoryDb({ 1: startBal, 2: startBal, 3: startBal })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    for (let i = 0; i < 3; i++) {
      const postCommit = await recordAction(tx, {
        rawAction: makeLikeAction(1, 2, i + 1),
        validatorId: 3,
        blockNumber: 100n,
        blockTimestamp: ts,
        txHash: '0xbatch',
        logIndex: 5,
        actionIndex: i,
      })
      expect(postCommit, `actionIndex=${i} should not be skipped`).to.not.equal(null)
      postCommit!()
    }

    const s = _peekState()!
    expect(s.lastBlock).to.equal(100n)
    expect(s.lastLogIndex).to.equal(5)
    expect(s.lastActionIndex).to.equal(2)
    expect(s.multiplier > PRECISION, 'multiplier should increase across 3 LIKE actions').to.equal(true)

    // All 3 actions should have written ownership snapshots with actionIndex 0, 1, 2
    const seenActionIndices = new Set(db.ownershipSnapshots.map((r) => r.actionIndex))
    expect([...seenActionIndices].sort()).to.deep.equal([0, 1, 2])
  })

  it('skips already-processed actionIndex (0, 1) in the same (blockNumber, logIndex) without double-counting', async () => {
    const startBal = 10_000n * PRECISION
    const db = createInMemoryDb({ 1: startBal, 2: startBal, 3: startBal })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    for (let i = 0; i < 2; i++) {
      const postCommit = await recordAction(tx, {
        rawAction: makeLikeAction(1, 2, i + 1),
        validatorId: 3,
        blockNumber: 100n,
        blockTimestamp: ts,
        txHash: '0xbatch',
        logIndex: 5,
        actionIndex: i,
      })
      expect(postCommit).to.not.equal(null)
      postCommit!()
    }

    const snapCountBefore = db.ownershipSnapshots.length
    const multBefore = _peekState()!.multiplier

    // Replaying actionIndex 0 and 1 must return null
    for (const dupIdx of [0, 1]) {
      const dup = await recordAction(tx, {
        rawAction: makeLikeAction(1, 2, dupIdx + 1),
        validatorId: 3,
        blockNumber: 100n,
        blockTimestamp: ts,
        txHash: '0xbatch',
        logIndex: 5,
        actionIndex: dupIdx,
      })
      expect(dup).to.equal(null)
    }

    expect(db.ownershipSnapshots.length).to.equal(snapCountBefore)
    expect(_peekState()!.multiplier).to.equal(multBefore)
  })

  it('restores lastActionIndex on warm restart after mid-batch crash and resumes from actionIndex=1', async () => {
    const startBal = 10_000n * PRECISION
    const db = createInMemoryDb({ 1: startBal, 2: startBal, 3: startBal })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    // Process actionIndex = 0, then simulate process crash
    const pc0 = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xbatch',
      logIndex: 5,
      actionIndex: 0,
    })
    expect(pc0).to.not.equal(null)
    pc0!()

    // Warm restart: wipe in-memory singleton and re-boot from persisted DB + snapshots
    _resetForTests()
    _setActionsContractForTests({ capState: async () => [0n, 0n] })
    const rebooted = await ensureBooted()
    expect(rebooted.lastBlock).to.equal(100n)
    expect(rebooted.lastLogIndex).to.equal(5)
    expect(rebooted.lastActionIndex).to.equal(0)

    // actionIndex = 0 must be skipped
    const replay0 = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xbatch',
      logIndex: 5,
      actionIndex: 0,
    })
    expect(replay0).to.equal(null)

    // actionIndex = 1 must be applied
    const pc1 = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 2),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xbatch',
      logIndex: 5,
      actionIndex: 1,
    })
    expect(pc1).to.not.equal(null)
    pc1!()
    expect(_peekState()!.lastActionIndex).to.equal(1)
  })

  it('applies actionIndex=0 in the next logIndex and the next blockNumber', async () => {
    const startBal = 10_000n * PRECISION
    const db = createInMemoryDb({ 1: startBal, 2: startBal, 3: startBal })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    const pc0 = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xbatch1',
      logIndex: 5,
      actionIndex: 0,
    })
    expect(pc0).to.not.equal(null)
    pc0!()

    // Next logIndex in same block
    const pcNextLog = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 2),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xbatch2',
      logIndex: 6,
      actionIndex: 0,
    })
    expect(pcNextLog).to.not.equal(null)
    pcNextLog!()
    expect(_peekState()!.lastLogIndex).to.equal(6)
    expect(_peekState()!.lastActionIndex).to.equal(0)

    // Next blockNumber
    const pcNextBlock = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 3),
      validatorId: 3,
      blockNumber: 101n,
      blockTimestamp: ts,
      txHash: '0xbatch3',
      logIndex: 0,
      actionIndex: 0,
    })
    expect(pcNextBlock).to.not.equal(null)
    pcNextBlock!()
    expect(_peekState()!.lastBlock).to.equal(101n)
    expect(_peekState()!.lastLogIndex).to.equal(0)
    expect(_peekState()!.lastActionIndex).to.equal(0)
  })

  it('computes ACTION_SPEND_TIP ownership using localMultiplier (post-Step-1) instead of stale s.multiplier', async () => {
    // Give sender plenty of CAW for LIKE + tip, while keeping totalCaw small enough
    // that Step 1 (LIKE communal distribution) visibly increases localMultiplier.
    const senderBal = 10_000_000n * PRECISION
    const receiverBal = 1_000_000n * PRECISION
    const db = createInMemoryDb({ 1: senderBal, 2: receiverBal, 3: 0n })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    const tipAmount = 100n // whole CAW (StakeLedger multiplies amounts[] by PRECISION)
    const validatorTip = 10n

    // LIKE action with recipient tip (amounts = [tipAmount, validatorTip], recipients = [2])
    const pc = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1, {
        recipients: [2n],
        amounts: [tipAmount, validatorTip],
      }),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xtip',
      logIndex: 1,
      actionIndex: 0,
    })
    expect(pc).to.not.equal(null)
    pc!()

    const tipTouch = db.ownershipSnapshots.find(
      (r) => r.tokenId === 1 && r.reason === 'ACTION_SPEND_TIP',
    )
    expect(tipTouch, 'expected an ACTION_SPEND_TIP snapshot row for sender').to.not.equal(undefined)

    const postMultiplier = BigInt(tipTouch!.multiplier)
    expect(postMultiplier > PRECISION, 'Step 1 should have increased localMultiplier above PRECISION').to.equal(true)

    const expectedOwnWithLocal = ownershipFromBalance(BigInt(tipTouch!.balance), postMultiplier)
    const staleOwnWithOld = ownershipFromBalance(BigInt(tipTouch!.balance), PRECISION)
    expect(expectedOwnWithLocal).to.not.equal(staleOwnWithOld)
    expect(BigInt(tipTouch!.ownership)).to.equal(expectedOwnWithLocal)
  })

  it('ignores deposit rows (actionIndex: null) on warm restart and restores lastActionIndex=-1', async () => {
    const startBal = 10_000n * PRECISION
    const db = createInMemoryDb({ 1: startBal })
    db.stakeLedgerState = {
      networkId: 1,
      totalCaw: startBal.toString(),
      multiplier: PRECISION.toString(),
      lastBlock: 200n,
      lastLogIndex: 3,
    }
    db.ownershipSnapshots.push({
      tokenId: 1,
      blockNumber: 200n,
      logIndex: 3,
      actionIndex: null,
      ownership: startBal.toString(),
      multiplier: PRECISION.toString(),
      balance: startBal.toString(),
      delta: startBal.toString(),
      reason: 'DEPOSIT',
      actionType: 'DEPOSIT',
      counterpartyTokenId: null,
    })
    attachPrismaMocks(db)

    const booted = await ensureBooted()
    expect(lastOwnFindFirstWhere).to.deep.equal({
      blockNumber: 200n,
      logIndex: 3,
      actionIndex: { not: null },
    })
    expect(booted.lastBlock).to.equal(200n)
    expect(booted.lastLogIndex).to.equal(3)
    expect(booted.lastActionIndex).to.equal(-1)
  })

  it('does not advance cursor when DB transaction rolls back (postCommit not called) and allows retry', async () => {
    const startBal = 10_000n * PRECISION
    const db = createInMemoryDb({ 1: startBal, 2: startBal, 3: startBal })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    const pcAttempt1 = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xrollback',
      logIndex: 5,
      actionIndex: 0,
    })
    expect(pcAttempt1).to.not.equal(null)
    // Simulate DB transaction rollback: do NOT invoke pcAttempt1()

    const stateAfterRollback = _peekState()!
    expect(stateAfterRollback.lastBlock).to.equal(99n)
    expect(stateAfterRollback.lastLogIndex).to.equal(0)
    expect(stateAfterRollback.lastActionIndex).to.equal(-1)

    // Retry the exact same (blockNumber, logIndex, actionIndex) — must succeed
    const pcAttempt2 = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xrollback',
      logIndex: 5,
      actionIndex: 0,
    })
    expect(pcAttempt2).to.not.equal(null)
    pcAttempt2!()

    const stateAfterCommit = _peekState()!
    expect(stateAfterCommit.lastBlock).to.equal(100n)
    expect(stateAfterCommit.lastLogIndex).to.equal(5)
    expect(stateAfterCommit.lastActionIndex).to.equal(0)
  })

  it('persists localMultiplier-based sender ownership in cawOwnershipCurrent when recipientPortion > 0 and validatorTipWei === 0', async () => {
    const senderBal = 10_000_000n * PRECISION
    const receiverBal = 1_000_000n * PRECISION
    const db = createInMemoryDb({ 1: senderBal, 2: receiverBal, 3: 0n })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    // recipientPortion = 100 CAW, validatorTipWei = 0 CAW
    // With validatorTipWei === 0, ACTION_SPEND_TIP is the LAST touch for senderId,
    // so its finalOwnership is what gets written to cawOwnershipCurrent.upsert!
    const pc = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1, {
        recipients: [2n],
        amounts: [100n, 0n],
      }),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xtip_zero_val',
      logIndex: 1,
      actionIndex: 0,
    })
    expect(pc).to.not.equal(null)
    pc!()

    const tipTouch = db.ownershipSnapshots.find(
      (r) => r.tokenId === 1 && r.reason === 'ACTION_SPEND_TIP',
    )
    expect(tipTouch).to.not.equal(undefined)

    const postMultiplier = BigInt(tipTouch!.multiplier)
    expect(postMultiplier > PRECISION).to.equal(true)

    const persistedSenderOwn = BigInt(db.ownershipCurrent.get(1)!)
    const expectedOwn = ownershipFromBalance(BigInt(tipTouch!.balance), postMultiplier)
    const staleOwn = ownershipFromBalance(BigInt(tipTouch!.balance), PRECISION)

    expect(expectedOwn).to.not.equal(staleOwn)
    expect(persistedSenderOwn).to.equal(expectedOwn)
    expect(persistedSenderOwn).to.equal(_peekState()!.ownership.get(1))
  })

  it('replaying a trailing zero-cost UNLIKE (actionIndex=1) after warm restart is a pure no-op', async () => {
    const startBal = 10_000n * PRECISION
    const db = createInMemoryDb({ 1: startBal, 2: startBal, 3: startBal })
    attachPrismaMocks(db)
    const tx = createMockTx(db)
    const ts = new Date('2026-12-09T00:00:00Z')

    // actionIndex = 0: cost-bearing LIKE (writes snapshots)
    const pc0 = await recordAction(tx, {
      rawAction: makeLikeAction(1, 2, 1),
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xunlike_batch',
      logIndex: 5,
      actionIndex: 0,
    })
    expect(pc0).to.not.equal(null)
    pc0!()

    // actionIndex = 1: zero-cost UNLIKE (actionType=2, amounts=[])
    const unlikeAction = makeLikeAction(1, 2, 2, { actionType: 2, amounts: [], recipients: [] })
    const pc1 = await recordAction(tx, {
      rawAction: unlikeAction,
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xunlike_batch',
      logIndex: 5,
      actionIndex: 1,
    })
    expect(pc1).to.not.equal(null)
    pc1!()

    // Warm restart: only actionIndex=0 produced snapshot rows, so lastActionIndex restores to 0
    _resetForTests()
    _setActionsContractForTests({ capState: async () => [0n, 0n] })
    const rebooted = await ensureBooted()
    expect(rebooted.lastBlock).to.equal(100n)
    expect(rebooted.lastLogIndex).to.equal(5)
    expect(rebooted.lastActionIndex).to.equal(0)

    const multBefore = rebooted.multiplier
    const totalCawBefore = rebooted.totalCaw
    const ownBefore = new Map(rebooted.ownership)

    // Instrument tx to assert zero snapshot/ownership writes during replay of actionIndex=1
    let ownSnapCalls = 0
    let multSnapCalls = 0
    let ownCurCalls = 0
    const spyTx = {
      ...tx,
      cawOwnershipSnapshot: {
        createMany: async (arg: any) => {
          ownSnapCalls++
          return (tx as any).cawOwnershipSnapshot.createMany(arg)
        },
      },
      rewardMultiplierSnapshot: {
        createMany: async (arg: any) => {
          multSnapCalls++
          return (tx as any).rewardMultiplierSnapshot.createMany(arg)
        },
      },
      cawOwnershipCurrent: {
        upsert: async (arg: any) => {
          ownCurCalls++
          return (tx as any).cawOwnershipCurrent.upsert(arg)
        },
      },
    } as unknown as PrismaTransactionClient

    const pcReplay1 = await recordAction(spyTx, {
      rawAction: unlikeAction,
      validatorId: 3,
      blockNumber: 100n,
      blockTimestamp: ts,
      txHash: '0xunlike_batch',
      logIndex: 5,
      actionIndex: 1,
    })
    expect(pcReplay1).to.not.equal(null)
    pcReplay1!()

    const after = _peekState()!
    expect(after.multiplier).to.equal(multBefore)
    expect(after.totalCaw).to.equal(totalCawBefore)
    expect([...after.ownership.entries()]).to.deep.equal([...ownBefore.entries()])
    expect(ownSnapCalls).to.equal(0)
    expect(multSnapCalls).to.equal(0)
    expect(ownCurCalls).to.equal(0)
  })
})
