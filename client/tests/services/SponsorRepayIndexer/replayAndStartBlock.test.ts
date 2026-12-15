import { expect } from 'chai'
import { ethers } from 'ethers'
import {
  handleSponsorRepayRegistered,
  resolveStartBlock,
  resolveStartBlockDetailed,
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

  describe('ChainData fallback checkpoint persistence', () => {
    function createInMemoryChainData(opts?: { failUpsert?: boolean }) {
      const store = new Map<string, any>()
      let upsertCalls = 0
      let deleteCalls = 0
      const chainData = {
        findUnique: async ({ where }: any) => {
          return store.has(where.key) ? { value: store.get(where.key) } : null
        },
        upsert: async ({ where, create, update }: any) => {
          upsertCalls++
          if (opts?.failUpsert) throw new Error('PostgreSQL connection refused')
          const val = store.has(where.key) ? update.value : create.value
          store.set(where.key, val)
          return { key: where.key, value: val }
        },
        deleteMany: async ({ where }: any) => {
          deleteCalls++
          const existed = store.delete(where.key)
          return { count: existed ? 1 : 0 }
        },
      }
      return {
        chainData: chainData as any,
        get: (key: string) => store.get(key),
        getUpsertCalls: () => upsertCalls,
        getDeleteCalls: () => deleteCalls,
      }
    }

    it('1. persists initial pendingAnchor to ChainData when Redis fails, and recovers full window after simulated restart', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:cd-anchor'
      let alive1 = true

      // Process 1: Redis SET fails on initial null-anchor tick (head=100) -> saves 99 in ChainData
      const loop1 = makePollLoop({
        label: 'SponsorRepayIndexer:CD1',
        provider: { getBlockNumber: async () => 100 },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: {
          set: async () => { throw new Error('Redis down') },
        },
        cpKey,
        startBlock: null,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive1,
        chainData: cd.chainData,
      })

      try {
        await loop1.pollOnce()
        expect(cd.get(cpKey)).to.deep.equal({ block: 99 })
      } finally {
        alive1 = false
        loop1.stop()
      }

      // Process 2 (after SIGKILL/restart): Redis is empty/recovered, head is now 105
      const recoveredStart = await resolveStartBlock({
        redis: { get: async () => null },
        cpKey,
        getBlockNumber: async () => 105,
        chainData: cd.chainData,
      })
      expect(recoveredStart).to.equal(99)

      const queriedRanges: Array<[number, number]> = []
      const savedRedis: number[] = []
      let alive2 = true
      const loop2 = makePollLoop({
        label: 'SponsorRepayIndexer:CD2',
        provider: { getBlockNumber: async () => 105 },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async (_f: any, from: any, to: any) => {
            queriedRanges.push([Number(from), Number(to)])
            return []
          },
        },
        redis: {
          set: async (_k: string, v: string) => {
            savedRedis.push(Number(v))
            return 'OK' as any
          },
        },
        cpKey,
        startBlock: recoveredStart,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive2,
        chainData: cd.chainData,
      })

      try {
        await loop2.pollOnce()
        expect(queriedRanges).to.deep.equal([[100, 105]])
        expect(savedRedis).to.deep.equal([105])
      } finally {
        alive2 = false
        loop2.stop()
      }
    })

    it('2. resolves Math.max(redis, ChainData) on restart when ChainData is ahead of stale Redis key', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:cd-max'
      let alive = true

      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:CDMax',
        provider: { getBlockNumber: async () => 105 },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: {
          set: async () => { throw new Error('Redis down') },
        },
        cpKey,
        startBlock: 100,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive,
        chainData: cd.chainData,
      })

      try {
        await loop.pollOnce()
        expect(cd.get(cpKey)).to.deep.equal({ block: 105 })
      } finally {
        alive = false
        loop.stop()
      }

      const resolved = await resolveStartBlock({
        redis: { get: async () => '100' },
        cpKey,
        getBlockNumber: async () => 200,
        chainData: cd.chainData,
      })
      expect(resolved).to.equal(105)
    })

    it('3. cleans up ChainData backup once on Redis recovery and avoids redundant ChainData writes/deletes afterward', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:cd-cleanup'
      let redisFail = true
      let head = 205
      let alive = true

      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:CDCleanup',
        provider: { getBlockNumber: async () => head },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: {
          set: async () => {
            if (redisFail) throw new Error('Redis down')
            return 'OK' as any
          },
        },
        cpKey,
        startBlock: 200,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive,
        chainData: cd.chainData,
      })

      try {
        // Tick 1: Redis fails -> ChainData stores 205
        await loop.pollOnce()
        expect(cd.get(cpKey)).to.deep.equal({ block: 205 })
        expect(cd.getUpsertCalls()).to.equal(1)
        expect(cd.getDeleteCalls()).to.equal(0)

        // Tick 2: Redis recovers (idle head=205) -> Redis persisted, ChainData cleaned once
        redisFail = false
        await loop.pollOnce()
        expect(cd.get(cpKey)).to.equal(undefined)
        expect(cd.getDeleteCalls()).to.equal(1)

        // Tick 3: Normal advance to 210 -> no redundant ChainData writes or deletes
        head = 210
        await loop.pollOnce()
        expect(cd.getUpsertCalls()).to.equal(1)
        expect(cd.getDeleteCalls()).to.equal(1)
      } finally {
        alive = false
        loop.stop()
      }
    })

    it('4. keeps lastBlock null when both Redis SET and ChainData upsert fail', async () => {
      const cd = createInMemoryChainData({ failUpsert: true })
      const cpKey = 'test:cp:cd-both-fail'
      const queriedRanges: Array<[number, number]> = []
      let heartbeats = 0
      let alive = true

      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:CDBothFail',
        provider: { getBlockNumber: async () => 300 },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async (_f: any, from: any, to: any) => {
            queriedRanges.push([Number(from), Number(to)])
            return []
          },
        },
        redis: {
          set: async () => { throw new Error('Redis down') },
        },
        cpKey,
        startBlock: null,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => { heartbeats++ },
        processEvents: async () => {},
        alive: () => alive,
        chainData: cd.chainData,
      })

      try {
        await loop.pollOnce()
        expect(cd.getUpsertCalls()).to.equal(1)
        expect(queriedRanges).to.deep.equal([])
        expect(heartbeats).to.equal(0)
      } finally {
        alive = false
        loop.stop()
      }
    })

    it('5. does not delete newer ChainData backup when Redis succeeds with a smaller block, and deletes once Redis reaches >= backup', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:cd-guard'
      // Pre-populate ChainData with a newer block (200)
      await cd.chainData.upsert({
        where: { key: cpKey },
        create: { key: cpKey, value: { block: 200 } },
        update: { value: { block: 200 } },
      })

      let head = 150
      let alive = true
      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:CDGuard',
        provider: { getBlockNumber: async () => head },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: {
          set: async () => 'OK' as any,
        },
        cpKey,
        startBlock: 100,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive,
        chainData: cd.chainData,
      })

      try {
        // Tick 1: Redis succeeds with block 150 (< 200) -> ChainData must NOT be deleted
        await loop.pollOnce()
        expect(cd.get(cpKey)).to.deep.equal({ block: 200 })
        expect(cd.getDeleteCalls()).to.equal(0)

        // Tick 2: Redis succeeds with block 200 (>= 200) -> ChainData IS deleted
        head = 200
        await loop.pollOnce()
        expect(cd.get(cpKey)).to.equal(undefined)
        expect(cd.getDeleteCalls()).to.equal(1)
      } finally {
        alive = false
        loop.stop()
      }
    })

    it('6. safely ignores invalid/corrupted ChainData and Redis checkpoint values in resolveStartBlock', async () => {
      const cpKey = 'test:cp:cd-invalid'
      const badChainDataValues: any[] = [
        null,
        { block: -1 },
        { block: 12.5 },
        { block: '100' },
        [],
      ]
      const badRedisValues = ['-5', 'not-a-number', '12.5']

      for (const badCd of badChainDataValues) {
        const cd = createInMemoryChainData()
        await cd.chainData.upsert({
          where: { key: cpKey },
          create: { key: cpKey, value: badCd },
          update: { value: badCd },
        })
        const resolved = await resolveStartBlock({
          redis: { get: async () => null },
          cpKey,
          configuredStartBlock: 777,
          getBlockNumber: async () => 999,
          chainData: cd.chainData,
        })
        expect(resolved).to.equal(777)
      }

      for (const badRedis of badRedisValues) {
        const resolved = await resolveStartBlock({
          redis: { get: async () => badRedis },
          cpKey,
          configuredStartBlock: 888,
          getBlockNumber: async () => 999,
        })
        expect(resolved).to.equal(888)
      }
    })

    it('7. fails closed (rejects) when both Redis and ChainData reads throw, without falling back to RPC head', async () => {
      let rpcCalls = 0
      const failingChainData = {
        findUnique: async () => { throw new Error('PostgreSQL down') },
        upsert: async () => { throw new Error('PostgreSQL down') },
        deleteMany: async () => { throw new Error('PostgreSQL down') },
      } as any

      let err: any = null
      try {
        await resolveStartBlock({
          redis: { get: async () => { throw new Error('Redis down') } },
          cpKey: 'test:cp:f01-both-err',
          configuredStartBlock: 500,
          getBlockNumber: async () => {
            rpcCalls++
            return 999
          },
          chainData: failingChainData,
        })
      } catch (e) {
        err = e
      }

      expect(err).to.be.an('error')
      expect(rpcCalls).to.equal(0)
    })

    it('8. fails closed (rejects) on single-store error + other-store absent', async () => {
      const cd = createInMemoryChainData()
      let rpcCalls = 0

      // Redis error + ChainData absent
      let err1: any = null
      try {
        await resolveStartBlock({
          redis: { get: async () => { throw new Error('Redis timeout') } },
          cpKey: 'test:cp:f01-redis-err-cd-absent',
          configuredStartBlock: 500,
          getBlockNumber: async () => {
            rpcCalls++
            return 999
          },
          chainData: cd.chainData,
        })
      } catch (e) {
        err1 = e
      }
      expect(err1).to.be.an('error')

      // Redis absent + ChainData error
      const failingChainData = {
        findUnique: async () => { throw new Error('PG timeout') },
        upsert: async () => { throw new Error('PG timeout') },
        deleteMany: async () => { throw new Error('PG timeout') },
      } as any
      let err2: any = null
      try {
        await resolveStartBlock({
          redis: { get: async () => null },
          cpKey: 'test:cp:f01-redis-absent-cd-err',
          configuredStartBlock: 500,
          getBlockNumber: async () => {
            rpcCalls++
            return 999
          },
          chainData: failingChainData,
        })
      } catch (e) {
        err2 = e
      }
      expect(err2).to.be.an('error')
      expect(rpcCalls).to.equal(0)
    })

    it('9. fails closed (rejects) on corrupted Redis or ChainData when configuredStartBlock is unset', async () => {
      let rpcCalls = 0

      // Corrupted Redis without configuredStartBlock
      let errRedis: any = null
      try {
        await resolveStartBlock({
          redis: { get: async () => 'corrupt-value' },
          cpKey: 'test:cp:f01-corrupt-redis',
          getBlockNumber: async () => {
            rpcCalls++
            return 999
          },
        })
      } catch (e) {
        errRedis = e
      }
      expect(errRedis).to.be.an('error')

      // Corrupted ChainData without configuredStartBlock
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:f01-corrupt-cd'
      await cd.chainData.upsert({
        where: { key: cpKey },
        create: { key: cpKey, value: { block: -42 } },
        update: { value: { block: -42 } },
      })
      let errCd: any = null
      try {
        await resolveStartBlock({
          redis: { get: async () => null },
          cpKey,
          getBlockNumber: async () => {
            rpcCalls++
            return 999
          },
          chainData: cd.chainData,
        })
      } catch (e) {
        errCd = e
      }
      expect(errCd).to.be.an('error')
      expect(rpcCalls).to.equal(0)
    })

    it('10. recovers from valid ChainData (315) when Redis read throws, reporting redisPersistedBlock=null', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:f01-recover-cd'
      await cd.chainData.upsert({
        where: { key: cpKey },
        create: { key: cpKey, value: { block: 315 } },
        update: { value: { block: 315 } },
      })

      const detailed = await resolveStartBlockDetailed({
        redis: { get: async () => { throw new Error('Redis still restarting') } },
        cpKey,
        getBlockNumber: async () => 999,
        chainData: cd.chainData,
      })

      expect(detailed).to.deep.equal({ startBlock: 315, redisPersistedBlock: null })
    })

    it('11. promotes ChainData=108 to Redis and clears backup on first idle tick when Redis was missing', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:f02-redis-missing'
      await cd.chainData.upsert({
        where: { key: cpKey },
        create: { key: cpKey, value: { block: 108 } },
        update: { value: { block: 108 } },
      })

      const resolution = await resolveStartBlockDetailed({
        redis: { get: async () => null },
        cpKey,
        getBlockNumber: async () => 108,
        chainData: cd.chainData,
      })
      expect(resolution).to.deep.equal({ startBlock: 108, redisPersistedBlock: null })

      const savedRedis: number[] = []
      let alive = true
      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:F02Missing',
        provider: { getBlockNumber: async () => 108 },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: {
          set: async (_k: string, v: string) => {
            savedRedis.push(Number(v))
            return 'OK' as any
          },
        },
        cpKey,
        startBlock: resolution.startBlock,
        initialPersistedBlock: resolution.redisPersistedBlock,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive,
        chainData: cd.chainData,
      })

      try {
        // Tick 1 (idle head=108): promotes 108 to Redis and deletes ChainData backup
        await loop.pollOnce()
        expect(savedRedis).to.deep.equal([108])
        expect(cd.get(cpKey)).to.equal(undefined)
        expect(cd.getDeleteCalls()).to.equal(1)

        // Tick 2 (idle head=108): no redundant Redis SET
        await loop.pollOnce()
        expect(savedRedis).to.deep.equal([108])
        expect(cd.getDeleteCalls()).to.equal(1)
      } finally {
        alive = false
        loop.stop()
      }
    })

    it('12. promotes ChainData=108 to Redis and clears backup on first idle tick when Redis lagged at 100', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:f02-redis-lag'
      await cd.chainData.upsert({
        where: { key: cpKey },
        create: { key: cpKey, value: { block: 108 } },
        update: { value: { block: 108 } },
      })

      const resolution = await resolveStartBlockDetailed({
        redis: { get: async () => '100' },
        cpKey,
        getBlockNumber: async () => 108,
        chainData: cd.chainData,
      })
      expect(resolution).to.deep.equal({ startBlock: 108, redisPersistedBlock: 100 })

      const savedRedis: number[] = []
      let alive = true
      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:F02Lag',
        provider: { getBlockNumber: async () => 108 },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: {
          set: async (_k: string, v: string) => {
            savedRedis.push(Number(v))
            return 'OK' as any
          },
        },
        cpKey,
        startBlock: resolution.startBlock,
        initialPersistedBlock: resolution.redisPersistedBlock,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive,
        chainData: cd.chainData,
      })

      try {
        // Tick 1 (idle head=108): promotes 108 to Redis and deletes ChainData backup
        await loop.pollOnce()
        expect(savedRedis).to.deep.equal([108])
        expect(cd.get(cpKey)).to.equal(undefined)
        expect(cd.getDeleteCalls()).to.equal(1)

        // Tick 2 (idle head=108): no redundant Redis SET
        await loop.pollOnce()
        expect(savedRedis).to.deep.equal([108])
        expect(cd.getDeleteCalls()).to.equal(1)
      } finally {
        alive = false
        loop.stop()
      }
    })

    it('13. preserves newer backup (315) when conditional deleteIfAtMost runs with savedBlock=314 after concurrent update', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:f03-atomic-delete'
      await cd.chainData.upsert({
        where: { key: cpKey },
        create: { key: cpKey, value: { block: 314 } },
        update: { value: { block: 314 } },
      })

      let deleteIfAtMostCalls = 0
      const atomicStore = {
        ...cd.chainData,
        deleteIfAtMost: async (key: string, savedBlock: number) => {
          deleteIfAtMostCalls++
          // Simulate concurrent writer advancing ChainData to 315 right before atomic DELETE executes
          if (deleteIfAtMostCalls === 1) {
            await cd.chainData.upsert({
              where: { key },
              create: { key, value: { block: 315 } },
              update: { value: { block: 315 } },
            })
          }
          const cur = cd.get(key)?.block
          if (typeof cur === 'number' && cur > savedBlock) {
            return false
          }
          await cd.chainData.deleteMany({ where: { key } })
          return true
        },
      }

      let head = 314
      let alive = true
      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:F03AtomicDelete',
        provider: { getBlockNumber: async () => head },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: { set: async () => 'OK' as any },
        cpKey,
        startBlock: 310,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive,
        chainData: atomicStore,
      })

      try {
        // Tick 1: Redis saves 314, concurrent writer advances ChainData to 315 -> must NOT delete 315
        await loop.pollOnce()
        expect(deleteIfAtMostCalls).to.equal(1)
        expect(cd.get(cpKey)).to.deep.equal({ block: 315 })

        // Tick 2: head advances to 315 -> Redis saves 315 -> deleteIfAtMost(315) deletes it
        head = 315
        await loop.pollOnce()
        expect(deleteIfAtMostCalls).to.equal(2)
        expect(cd.get(cpKey)).to.equal(undefined)
      } finally {
        alive = false
        loop.stop()
      }
    })

    it('14. prevents stale saveBackupCheckpoint(314) from regressing existing ChainData backup (315)', async () => {
      const cd = createInMemoryChainData()
      const cpKey = 'test:cp:f04-monotonic-save'
      // Existing newer backup written by another instance
      await cd.chainData.upsert({
        where: { key: cpKey },
        create: { key: cpKey, value: { block: 315 } },
        update: { value: { block: 315 } },
      })

      let head = 314
      let alive = true
      const loop = makePollLoop({
        label: 'SponsorRepayIndexer:F04Monotonic',
        provider: { getBlockNumber: async () => head },
        contract: {
          filters: { SponsorRepayRegistered: () => ({}) } as any,
          queryFilter: async () => [],
        },
        redis: {
          set: async () => { throw new Error('Redis down') },
        },
        cpKey,
        startBlock: 310,
        maxBlocks: 10_000,
        pollMs: 60_000,
        heartbeat: () => {},
        processEvents: async () => {},
        alive: () => alive,
        chainData: cd.chainData,
      })

      try {
        // Tick 1: Redis fails at block 314 -> fallback saveBackupCheckpoint(314) must NOT regress 315
        await loop.pollOnce()
        expect(cd.get(cpKey)).to.deep.equal({ block: 315 })

        // Tick 2: head advances to 316 -> fallback saveBackupCheckpoint(316) DOES advance to 316
        head = 316
        await loop.pollOnce()
        expect(cd.get(cpKey)).to.deep.equal({ block: 316 })
      } finally {
        alive = false
        loop.stop()
      }
    })
  })
})
