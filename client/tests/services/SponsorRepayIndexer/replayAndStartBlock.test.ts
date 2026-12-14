import { expect } from 'chai'
import { ethers } from 'ethers'
import {
  handleSponsorRepayRegistered,
  resolveStartBlock,
  makePollLoop,
} from '../../../src/services/SponsorRepayIndexer/index'

interface MockRow {
  tokenId: number
  sponsorTokenId: number
  originalRepayAmount: string
  currentRepayAmount: string
  sponsoredDepositAmount: string | null
  registeredAt: Date
  forgivenAt: Date | null
  lastSweepAmount: string | null
  lastSweepAt: Date | null
  txHashSet: string | null
  txHashRegistered: string | null
}

function createInMemorySponsorRepayDb(initialRows: MockRow[] = []) {
  const rows = new Map<number, MockRow>()
  for (const r of initialRows) rows.set(r.tokenId, { ...r })

  let createCalls = 0
  let updateCalls = 0
  let upsertCalls = 0

  const db = {
    sponsorRepay: {
      findUnique: async ({ where }: { where: { tokenId: number } }) => {
        const row = rows.get(where.tokenId)
        return row ? { ...row } : null
      },
      create: async ({ data }: { data: any }) => {
        createCalls++
        const row: MockRow = {
          tokenId: data.tokenId,
          sponsorTokenId: data.sponsorTokenId,
          originalRepayAmount: data.originalRepayAmount,
          currentRepayAmount: data.currentRepayAmount,
          sponsoredDepositAmount: data.sponsoredDepositAmount ?? null,
          registeredAt: data.registeredAt ?? new Date(),
          forgivenAt: data.forgivenAt ?? null,
          lastSweepAmount: data.lastSweepAmount ?? null,
          lastSweepAt: data.lastSweepAt ?? null,
          txHashSet: data.txHashSet ?? null,
          txHashRegistered: data.txHashRegistered ?? null,
        }
        rows.set(row.tokenId, row)
        return { ...row }
      },
      update: async ({ where, data }: { where: { tokenId: number }; data: any }) => {
        updateCalls++
        const prev = rows.get(where.tokenId)
        if (!prev) throw new Error(`Row not found: ${where.tokenId}`)
        const next: MockRow = { ...prev, ...data }
        rows.set(where.tokenId, next)
        return { ...next }
      },
      upsert: async ({ where, create, update }: { where: { tokenId: number }; create: any; update: any }) => {
        upsertCalls++
        const prev = rows.get(where.tokenId)
        if (!prev) return db.sponsorRepay.create({ data: create })
        return db.sponsorRepay.update({ where, data: update })
      },
    },
  }

  return {
    db: db as any,
    getRow: (tokenId: number) => rows.get(tokenId),
    getCreateCalls: () => createCalls,
    getUpdateCalls: () => updateCalls,
    getUpsertCalls: () => upsertCalls,
  }
}

function makeRegisteredArgs(tokenId: number, sponsorTokenId: number, repayAmount: bigint): ethers.Result {
  return [BigInt(tokenId), BigInt(sponsorTokenId), repayAmount] as unknown as ethers.Result
}

describe('SponsorRepayIndexer replay idempotency & startup startBlock', () => {
  it('fills L2 registration fields on an L1-first SponsorRepaySet row (txHashRegistered=null)', async () => {
    const l1Row: MockRow = {
      tokenId: 42,
      sponsorTokenId: 7,
      originalRepayAmount: '0',
      currentRepayAmount: '0',
      sponsoredDepositAmount: '500000000000000000000',
      registeredAt: new Date('2026-12-01T00:00:00Z'), // @default(now()) from Prisma
      forgivenAt: null,
      lastSweepAmount: null,
      lastSweepAt: null,
      txHashSet: '0xl1_set_tx',
      txHashRegistered: null,
    }
    const store = createInMemorySponsorRepayDb([l1Row])

    await handleSponsorRepayRegistered(
      makeRegisteredArgs(42, 7, 1000n),
      '0xl2_reg_tx',
      store.db,
    )

    const row = store.getRow(42)!
    expect(row.originalRepayAmount).to.equal('1000')
    expect(row.currentRepayAmount).to.equal('1000')
    expect(row.txHashRegistered).to.equal('0xl2_reg_tx')
    expect(row.txHashSet).to.equal('0xl1_set_tx')
    expect(row.sponsoredDepositAmount).to.equal('500000000000000000000')
  })

  it('does not resurrect debt when SponsorRepayRegistered replays after Swept', async () => {
    const originalRegAt = new Date('2026-12-01T00:00:00Z')
    const sweptRow: MockRow = {
      tokenId: 42,
      sponsorTokenId: 7,
      originalRepayAmount: '1000',
      currentRepayAmount: '200', // partially swept down from 1000 -> 200
      sponsoredDepositAmount: '500',
      registeredAt: originalRegAt,
      forgivenAt: null,
      lastSweepAmount: '800',
      lastSweepAt: new Date('2026-12-02T00:00:00Z'),
      txHashSet: '0xl1_set_tx',
      txHashRegistered: '0xl2_reg_tx',
    }
    const store = createInMemorySponsorRepayDb([sweptRow])

    await handleSponsorRepayRegistered(
      makeRegisteredArgs(42, 7, 1000n),
      '0xl2_reg_tx',
      store.db,
    )

    const row = store.getRow(42)!
    expect(row.currentRepayAmount).to.equal('200')
    expect(row.registeredAt.getTime()).to.equal(originalRegAt.getTime())
    expect(store.getUpdateCalls()).to.equal(0)
  })

  it('does not resurrect debt when SponsorRepayRegistered replays after Forgiven', async () => {
    const originalRegAt = new Date('2026-12-01T00:00:00Z')
    const forgivenAt = new Date('2026-12-03T00:00:00Z')
    const forgivenRow: MockRow = {
      tokenId: 43,
      sponsorTokenId: 7,
      originalRepayAmount: '1000',
      currentRepayAmount: '0',
      sponsoredDepositAmount: '500',
      registeredAt: originalRegAt,
      forgivenAt,
      lastSweepAmount: null,
      lastSweepAt: null,
      txHashSet: '0xl1_set_tx',
      txHashRegistered: '0xl2_reg_tx',
    }
    const store = createInMemorySponsorRepayDb([forgivenRow])

    await handleSponsorRepayRegistered(
      makeRegisteredArgs(43, 7, 1000n),
      '0xl2_reg_tx',
      store.db,
    )

    const row = store.getRow(43)!
    expect(row.currentRepayAmount).to.equal('0')
    expect(row.forgivenAt?.getTime()).to.equal(forgivenAt.getTime())
    expect(store.getUpdateCalls()).to.equal(0)
  })

  it('returns null (not 0) from resolveStartBlock when no checkpoint/config exists and RPC fails', async () => {
    const startBlock = await resolveStartBlock({
      redis: { get: async () => null },
      cpKey: 'sponsor-repay-indexer:84532:0xabc:last-block',
      getBlockNumber: async () => {
        throw new Error('RPC unavailable at startup')
      },
    })

    expect(startBlock).to.equal(null)
  })

  it('prefers Redis checkpoint in resolveStartBlock without calling getBlockNumber', async () => {
    let rpcCalls = 0
    const startBlock = await resolveStartBlock({
      redis: { get: async () => '123456' },
      cpKey: 'sponsor-repay-indexer:84532:0xabc:last-block',
      configuredStartBlock: 999,
      getBlockNumber: async () => {
        rpcCalls++
        return 500_000
      },
    })

    expect(startBlock).to.equal(123456)
    expect(rpcCalls).to.equal(0)
  })

  it('anchors startBlock=null at current head without scanning from block 0, then scans current+1 on next poll', async () => {
    let currentHead = 50_000
    const queriedRanges: Array<[number, number]> = []
    const savedCheckpoints: number[] = []
    let heartbeats = 0
    let alive = true

    const loop = makePollLoop({
      label: 'SponsorRepayIndexer:Test',
      provider: {
        getBlockNumber: async () => currentHead,
      },
      contract: {
        filters: {
          SponsorRepayRegistered: () => ({}),
        } as any,
        queryFilter: async (_filter: any, from: any, to: any) => {
          queriedRanges.push([Number(from), Number(to)])
          return []
        },
      },
      redis: {
        set: async (_k: string, v: string) => {
          savedCheckpoints.push(Number(v))
          return 'OK' as any
        },
      },
      cpKey: 'test:cp',
      startBlock: null,
      maxBlocks: 10_000,
      pollMs: 60_000,
      heartbeat: () => { heartbeats++ },
      processEvents: async () => {},
      alive: () => alive,
    })

    try {
      // First successful poll after RPC recovery: anchors at 49_999 (current - 1)
      // without scanning from block 0, and scans [50_000, 50_000] immediately.
      await loop.pollOnce()
      expect(queriedRanges).to.deep.equal([[50_000, 50_000]])
      expect(savedCheckpoints).to.deep.equal([49_999, 50_000])
      expect(heartbeats).to.equal(1)

      // Next poll with head advanced to 50_005: scans [50_001, 50_005]
      currentHead = 50_005
      await loop.pollOnce()
      expect(queriedRanges).to.deep.equal([[50_000, 50_000], [50_001, 50_005]])
      expect(savedCheckpoints).to.deep.equal([49_999, 50_000, 50_005])
      expect(heartbeats).to.equal(2)
    } finally {
      alive = false
      loop.stop()
    }
  })

  it('retains initial anchor across consecutive Redis failures and processes all events in the outage window on recovery', async () => {
    const queriedRanges: Array<[number, number]> = []
    const savedCheckpoints: number[] = []
    const processedBlockNumbers: number[] = []
    let currentHead = 100
    let setCalls = 0
    let heartbeats = 0
    let alive = true

    const loop = makePollLoop({
      label: 'SponsorRepayIndexer:TestRedisFail',
      provider: {
        getBlockNumber: async () => currentHead,
      },
      contract: {
        filters: {
          SponsorRepayRegistered: () => ({}),
        } as any,
        queryFilter: async (_filter: any, from: any, to: any) => {
          queriedRanges.push([Number(from), Number(to)])
          return [
            { blockNumber: 100, index: 0 },
            { blockNumber: 103, index: 0 },
            { blockNumber: 105, index: 0 },
          ] as unknown as ethers.EventLog[]
        },
      },
      redis: {
        set: async (_k: string, v: string) => {
          setCalls++
          if (setCalls <= 2) {
            throw new Error('Redis connection lost')
          }
          savedCheckpoints.push(Number(v))
          return 'OK' as any
        },
      },
      cpKey: 'test:cp:redis-fail',
      startBlock: null,
      maxBlocks: 10_000,
      pollMs: 60_000,
      heartbeat: () => { heartbeats++ },
      processEvents: async (events) => {
        for (const ev of events) processedBlockNumbers.push(ev.blockNumber)
      },
      alive: () => alive,
    })

    try {
      // Tick 1 (block 100): redis.set throws -> lastBlock stays null, pendingAnchor=99 retained
      await loop.pollOnce()
      expect(setCalls).to.equal(1)
      expect(savedCheckpoints).to.deep.equal([])
      expect(queriedRanges).to.deep.equal([])

      // Tick 2 (block 102): redis.set throws again -> lastBlock still null, pendingAnchor still 99
      currentHead = 102
      await loop.pollOnce()
      expect(setCalls).to.equal(2)
      expect(savedCheckpoints).to.deep.equal([])
      expect(queriedRanges).to.deep.equal([])

      // Tick 3 (block 105): redis.set recovers -> anchors at 99 and immediately scans [100, 105]
      currentHead = 105
      await loop.pollOnce()
      expect(savedCheckpoints).to.deep.equal([99, 105])
      expect(queriedRanges).to.deep.equal([[100, 105]])
      expect(processedBlockNumbers).to.deep.equal([100, 103, 105])
      expect(heartbeats).to.equal(1)
    } finally {
      alive = false
      loop.stop()
    }
  })

  it('retries stale checkpoint write on next tick even when chain head does not advance', async () => {
    const queriedRanges: Array<[number, number]> = []
    const savedCheckpoints: number[] = []
    let setCalls = 0
    let heartbeats = 0
    let alive = true

    const loop = makePollLoop({
      label: 'SponsorRepayIndexer:TestStaleCheckpoint',
      provider: {
        getBlockNumber: async () => 205, // chain head stays idle at 205
      },
      contract: {
        filters: {
          SponsorRepayRegistered: () => ({}),
        } as any,
        queryFilter: async (_filter: any, from: any, to: any) => {
          queriedRanges.push([Number(from), Number(to)])
          return []
        },
      },
      redis: {
        set: async (_k: string, v: string) => {
          setCalls++
          if (setCalls === 1) {
            throw new Error('Redis write timeout')
          }
          savedCheckpoints.push(Number(v))
          return 'OK' as any
        },
      },
      cpKey: 'test:cp:stale-retry',
      startBlock: 200,
      maxBlocks: 10_000,
      pollMs: 60_000,
      heartbeat: () => { heartbeats++ },
      processEvents: async () => {},
      alive: () => alive,
    })

    try {
      // Tick 1: scans [201, 205], advances in-memory lastBlock=205, but saveCheckpoint throws
      await loop.pollOnce()
      expect(queriedRanges).to.deep.equal([[201, 205]])
      expect(savedCheckpoints).to.deep.equal([])
      expect(heartbeats).to.equal(0)

      // Tick 2: head is still 205 (idle) -> retries saveCheckpoint(205) and heartbeats
      await loop.pollOnce()
      expect(queriedRanges).to.deep.equal([[201, 205]])
      expect(savedCheckpoints).to.deep.equal([205])
      expect(heartbeats).to.equal(1)

      // Tick 3: head still 205, checkpoint already persisted -> no redundant redis.set
      await loop.pollOnce()
      expect(setCalls).to.equal(2)
      expect(heartbeats).to.equal(2)
    } finally {
      alive = false
      loop.stop()
    }
  })

  it('recovers from P2002 race on create by re-reading and updating the concurrent L1 SponsorRepaySet row', async () => {
    const store = createInMemorySponsorRepayDb([])
    const origCreate = store.db.sponsorRepay.create

    // Simulate L1 SponsorRepaySet inserting the row between findUnique and create
    store.db.sponsorRepay.create = async () => {
      await origCreate({
        data: {
          tokenId: 99,
          sponsorTokenId: 7,
          originalRepayAmount: '0',
          currentRepayAmount: '0',
          sponsoredDepositAmount: '500',
          registeredAt: new Date('2026-12-01T00:00:00Z'),
          txHashSet: '0xl1_race_tx',
          txHashRegistered: null,
        },
      })
      const p2002: any = new Error('Unique constraint failed on the fields: (`tokenId`)')
      p2002.code = 'P2002'
      throw p2002
    }

    await handleSponsorRepayRegistered(
      makeRegisteredArgs(99, 7, 1500n),
      '0xl2_race_tx',
      store.db,
    )

    const row = store.getRow(99)!
    expect(row.originalRepayAmount).to.equal('1500')
    expect(row.currentRepayAmount).to.equal('1500')
    expect(row.txHashRegistered).to.equal('0xl2_race_tx')
    expect(row.txHashSet).to.equal('0xl1_race_tx')
    expect(store.getUpdateCalls()).to.equal(1)
  })
})
