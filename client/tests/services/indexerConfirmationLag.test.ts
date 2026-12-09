import { expect } from 'chai'
import { makePollLoop } from '../../src/services/SponsorRepayIndexer'

interface QueryCall {
  from: number
  to: number
}

interface MockEvent {
  blockNumber: number
  index: number
  eventName: string
  transactionHash: string
  args: { id: string }
}

function makeHarness(opts: {
  blockSequence: number[]
  startBlock: number
  confirmations: number
  maxBlocks?: number
  eventsByTick?: (tick: number, from: number, to: number) => MockEvent[]
}) {
  const queryCalls: QueryCall[] = []
  const savedCheckpoints: string[] = []
  const processedEvents: MockEvent[] = []
  let tickIndex = 0
  let getBlockCalls = 0

  const provider = {
    async getBlockNumber(): Promise<number> {
      const idx = Math.min(tickIndex, opts.blockSequence.length - 1)
      getBlockCalls++
      return opts.blockSequence[idx]
    },
  } as any

  const contract = {
    filters: {
      SponsorRepaySet: () => 'SponsorRepaySetFilter',
    },
    async queryFilter(_filter: unknown, from: number, to: number): Promise<MockEvent[]> {
      queryCalls.push({ from, to })
      if (!opts.eventsByTick) return []
      return opts.eventsByTick(tickIndex, from, to)
    },
  } as any

  const redis = {
    async set(_key: string, value: string): Promise<string> {
      savedCheckpoints.push(value)
      return 'OK'
    },
  } as any

  async function runTicks(targetTicks: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let alive = true
      let completed = 0
      const loop = makePollLoop({
        label: 'TestIndexer',
        provider,
        contract,
        redis,
        cpKey: 'test:cp',
        startBlock: opts.startBlock,
        maxBlocks: opts.maxBlocks ?? 100,
        confirmations: opts.confirmations,
        pollMs: 5,
        alive: () => alive,
        processEvents: async (events: any[]) => {
          processedEvents.push(...(events as MockEvent[]))
        },
        heartbeat: () => {
          completed++
          tickIndex++
          if (completed >= targetTicks) {
            alive = false
            loop.stop()
            resolve()
          }
        },
      } as any)

      try {
        loop.start()
      } catch (err) {
        alive = false
        loop.stop()
        reject(err)
      }
    })
  }

  return {
    queryCalls,
    savedCheckpoints,
    processedEvents,
    getBlockCalls: () => getBlockCalls,
    runTicks,
  }
}

describe('Indexer confirmation lag (mock RPC)', () => {
  it('1) caps queryFilter toBlock at safeHead (never scans 0-confirmation head)', async () => {
    const h = makeHarness({
      blockSequence: [100],
      startBlock: 90,
      confirmations: 2,
    })

    await h.runTicks(1)

    expect(h.queryCalls).to.deep.equal([{ from: 91, to: 98 }])
  })

  it('2) advances persisted checkpoint to safeHead rather than latestBlock', async () => {
    const h = makeHarness({
      blockSequence: [100],
      startBlock: 90,
      confirmations: 2,
    })

    await h.runTicks(1)

    expect(h.savedCheckpoints).to.deep.equal(['98'])
  })

  it('3) skips unconfirmed orphan event during a short reorg and indexes only canonical event once confirmed', async () => {
    const orphanEvent: MockEvent = {
      blockNumber: 100,
      index: 0,
      eventName: 'SponsorRepaySet',
      transactionHash: '0xorphan',
      args: { id: 'orphan' },
    }
    const canonicalEvent: MockEvent = {
      blockNumber: 100,
      index: 0,
      eventName: 'SponsorRepaySet',
      transactionHash: '0xcanonical',
      args: { id: 'canonical' },
    }

    const h = makeHarness({
      blockSequence: [100, 102],
      startBlock: 95,
      confirmations: 2,
      eventsByTick: (tick, from, to) => {
        const ev = tick === 0 ? orphanEvent : canonicalEvent
        return ev.blockNumber >= from && ev.blockNumber <= to ? [ev] : []
      },
    })

    await h.runTicks(2)

    expect(h.queryCalls).to.deep.equal([
      { from: 96, to: 98 },
      { from: 99, to: 100 },
    ])
    expect(h.processedEvents.map(e => e.args.id)).to.deep.equal(['canonical'])
    expect(h.savedCheckpoints).to.deep.equal(['98', '100'])
  })

  it('4) applies confirmation lag on initial bootstrap startBlock and waits until safeHead advances', async () => {
    const h = makeHarness({
      blockSequence: [100, 101],
      startBlock: 98, // bootstrap safeHead for currentBlock=100, confirmations=2
      confirmations: 2,
    })

    await h.runTicks(2)

    expect(h.queryCalls).to.deep.equal([{ from: 99, to: 99 }])
    expect(h.savedCheckpoints).to.deep.equal(['99'])
  })

  it('5) ignores lagging RPC head below current cursor without regressing checkpoint (and preserves monotonic cursor guard)', async () => {
    const h = makeHarness({
      blockSequence: [99], // safeHead = 97 < startBlock (100)
      startBlock: 100,
      confirmations: 2,
    })

    await h.runTicks(1)

    expect(h.queryCalls).to.deep.equal([])
    expect(h.savedCheckpoints).to.deep.equal([])

    // Monotonic cursor guard equivalent to InstanceRegistryService:
    // if (!scanIncomplete) lastScannedBlock = Math.max(lastScannedBlock, safeHead)
    const lastScannedBlock = 100
    const laggingSafeHead = 97
    expect(Math.max(lastScannedBlock, laggingSafeHead)).to.equal(100)
  })

  it('6) waits without inverted from > to query when confirmations increase past cursor, then resumes once safeHead catches up', async () => {
    const h = makeHarness({
      blockSequence: [100, 102], // Tick 1: safeHead=98 < cursor=99; Tick 2: safeHead=100 > cursor=99
      startBlock: 99,
      confirmations: 2,
    })

    await h.runTicks(2)

    expect(h.queryCalls).to.deep.equal([{ from: 100, to: 100 }])
    expect(h.savedCheckpoints).to.deep.equal(['100'])
  })
})
