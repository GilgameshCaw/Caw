import assert from 'node:assert/strict'
import { prisma } from '../../../src/prismaClient'
import {
  recordPayoutQueued,
  advanceCheckpointIfClean,
  createCheckpointHoldObserver,
  SKIPPED_PAYOUT_KEY_PREFIX,
} from '../../../src/services/MarketplaceIndexerService/payoutCheckpoint'

const dbName = (process.env.DATABASE_URL || '').split('?')[0].split('/').pop() || ''
const describeDb = dbName.startsWith('caw_test_') ? describe : describe.skip

interface PayoutRow {
  seller: string
  amount: bigint | string
  status: 'pending' | 'withdrawn'
  queuedTxHash: string
  withdrawnTxHash?: string
}

function createInMemoryPayoutStore(opts?: {
  failOnceTxHash?: string
  alwaysFailError?: Error
  failChainData?: boolean
}) {
  const rows = new Map<string, PayoutRow>()
  const chainData = new Map<string, any>()
  const keyOf = (queuedTxHash: string, seller: string) => `${queuedTxHash}:${seller}`
  let failRemaining = opts?.failOnceTxHash ? 1 : 0

  const repo = {
    upsert: async ({ where, create }: any) => {
      if (opts?.alwaysFailError) {
        throw opts.alwaysFailError
      }
      const { queuedTxHash, seller } = where.queuedTxHash_seller
      if (opts?.failOnceTxHash === queuedTxHash && failRemaining > 0) {
        failRemaining--
        throw new Error('transient DB connection error')
      }
      const k = keyOf(queuedTxHash, seller)
      if (!rows.has(k)) {
        rows.set(k, {
          seller: create.seller,
          amount: create.amount,
          status: create.status,
          queuedTxHash: create.queuedTxHash,
        })
      }
      return rows.get(k)
    },
    markWithdrawn: (seller: string, withdrawnTxHash: string) => {
      let count = 0
      for (const row of rows.values()) {
        if (row.seller === seller && row.status === 'pending') {
          row.status = 'withdrawn'
          row.withdrawnTxHash = withdrawnTxHash
          count++
        }
      }
      return count
    },
  }

  const chainDataRepo = {
    upsert: async ({ where, create, update }: any) => {
      if (opts?.failChainData) {
        throw new Error('ChainData write failed')
      }
      chainData.set(where.key, chainData.has(where.key) ? update.value : create.value)
      return { key: where.key, value: chainData.get(where.key) }
    },
  }

  return {
    repo,
    chainDataRepo,
    rows,
    chainData,
    get: (queuedTxHash: string, seller: string) => rows.get(keyOf(queuedTxHash, seller)),
  }
}

describe('MarketplaceIndexer payoutCheckpoint', () => {
  const SELLER_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const SELLER_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  it('1. advances checkpoint after saveCheckpoint(toBlock) succeeds when all PayoutQueued and PayoutWithdrawn succeed', async () => {
    const store = createInMemoryPayoutStore()
    const savedBlocks: number[] = []

    const r1 = await recordPayoutQueued(
      { seller: SELLER_A, amount: 100n, queuedTxHash: '0xtx1', blockNumber: 1010 },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.deepEqual(r1, { ok: true, parkedInDeadLetter: false })

    const cp = await advanceCheckpointIfClean({
      lastBlock: 1000,
      fromBlock: 1001,
      toBlock: 1050,
      payoutQueuedFailed: false,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })

    assert.deepEqual(savedBlocks, [1050])
    assert.deepEqual(cp, { advanced: true, nextLastBlock: 1050 })
  })

  it('2. transient/unknown DB errors hold checkpoint unconditionally across 5 consecutive retries (never skipped)', async () => {
    const store = createInMemoryPayoutStore({ alwaysFailError: new Error('connection timeout') })
    const savedBlocks: number[] = []

    for (let attempt = 1; attempt <= 5; attempt++) {
      const rec = await recordPayoutQueued(
        { seller: SELLER_A, amount: 100n, queuedTxHash: '0xtx_transient', blockNumber: 1010 },
        { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
      )
      assert.equal(rec.ok, false)
      assert.equal(rec.parkedInDeadLetter, false)

      const cp = await advanceCheckpointIfClean({
        lastBlock: 1000,
        fromBlock: 1001,
        toBlock: 1050,
        payoutQueuedFailed: true,
        payoutWithdrawnFailed: false,
        saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
        warn: () => {},
      })
      assert.deepEqual(cp, { advanced: false, nextLastBlock: 1000 })
    }

    assert.deepEqual(savedBlocks, [])
    assert.equal(store.chainData.size, 0)
  })

  it('3. PayoutWithdrawn failures hold checkpoint unconditionally across repeated retries', async () => {
    const savedBlocks: number[] = []
    for (let attempt = 1; attempt <= 5; attempt++) {
      const cp = await advanceCheckpointIfClean({
        lastBlock: 3000,
        fromBlock: 3001,
        toBlock: 3050,
        payoutQueuedFailed: false,
        payoutWithdrawnFailed: true,
        saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
        warn: () => {},
      })
      assert.deepEqual(cp, { advanced: false, nextLastBlock: 3000 })
    }
    assert.deepEqual(savedBlocks, [])
  })

  it('4. permanent int8 overflow (> INT8_MAX) parks record in ChainData dead letter deterministically and allows checkpoint to advance', async () => {
    const overflowAmount = 10_000_000_000_000_000_000n

    const store = createInMemoryPayoutStore()
    const errors: string[] = []
    const savedBlocks: number[] = []

    const rec = await recordPayoutQueued(
      { seller: SELLER_A, amount: overflowAmount, queuedTxHash: '0xtx_overflow', blockNumber: 1020 },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: (m) => errors.push(m) },
    )
    assert.deepEqual(rec, { ok: true, parkedInDeadLetter: true })
    assert.equal(errors.length, 1)
    assert.equal(store.rows.size, 0)

    const key = `${SKIPPED_PAYOUT_KEY_PREFIX}0xtx_overflow:${SELLER_A}`
    const parked = store.chainData.get(key)
    assert.equal(parked.queuedTxHash, '0xtx_overflow')
    assert.equal(parked.seller, SELLER_A)
    assert.equal(parked.amount, '10000000000000000000')
    assert.equal(parked.blockNumber, 1020)

    const cp = await advanceCheckpointIfClean({
      lastBlock: 1000,
      fromBlock: 1001,
      toBlock: 1050,
      payoutQueuedFailed: !rec.ok,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })
    assert.deepEqual(savedBlocks, [1050])
    assert.deepEqual(cp, { advanced: true, nextLastBlock: 1050 })
  })

  it('4b. does NOT misclassify P2020/22003 as int8 overflow when amount <= INT8_MAX (holds checkpoint)', async () => {
    const p2020Err: any = new Error('Value out of range for the type')
    p2020Err.code = 'P2020'
    p2020Err.meta = { code: '22003' }

    const store = createInMemoryPayoutStore({ alwaysFailError: p2020Err })
    const savedBlocks: number[] = []

    const rec = await recordPayoutQueued(
      { seller: SELLER_A, amount: 1_000_000_000_000_000_000n, queuedTxHash: '0xtx_other_p2020', blockNumber: 1022 },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.equal(rec.ok, false)
    assert.equal(rec.parkedInDeadLetter, false)
    assert.equal(store.chainData.size, 0)

    const cp = await advanceCheckpointIfClean({
      lastBlock: 1000,
      fromBlock: 1001,
      toBlock: 1050,
      payoutQueuedFailed: !rec.ok,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })
    assert.deepEqual(savedBlocks, [])
    assert.deepEqual(cp, { advanced: false, nextLastBlock: 1000 })
  })

  it('4d. Decimal string amount (e.g. "10000000000000000000") bypasses int8 dead-letter check and passes straight to upsert', async () => {
    const store = createInMemoryPayoutStore()
    const savedBlocks: number[] = []

    const rec = await recordPayoutQueued(
      { seller: SELLER_A, amount: '10000000000000000000', queuedTxHash: '0xtx_decimal_10eth', blockNumber: 1030 },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.deepEqual(rec, { ok: true, parkedInDeadLetter: false })
    assert.equal(store.chainData.size, 0)
    assert.equal(store.get('0xtx_decimal_10eth', SELLER_A)?.amount, '10000000000000000000')

    const cp = await advanceCheckpointIfClean({
      lastBlock: 1000,
      fromBlock: 1001,
      toBlock: 1050,
      payoutQueuedFailed: !rec.ok,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })
    assert.deepEqual(savedBlocks, [1050])
    assert.deepEqual(cp, { advanced: true, nextLastBlock: 1050 })
  })

  it('4c. holdObserver tracks consecutive holds and elapsed seconds per fromBlock even as toBlock grows near chain head, without ever skipping', async () => {
    const observer = createCheckpointHoldObserver()
    const warnings: string[] = []
    const savedBlocks: number[] = []
    let fakeNow = 1_700_000_000_000

    for (let i = 0; i < 4; i++) {
      const cp = await advanceCheckpointIfClean({
        lastBlock: 5000,
        fromBlock: 5001,
        toBlock: 5010 + i * 5, // toBlock grows each tick near head
        payoutQueuedFailed: true,
        payoutWithdrawnFailed: false,
        saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
        holdObserver: observer,
        nowMs: () => fakeNow,
        warn: (m) => warnings.push(m),
      })
      assert.deepEqual(cp, { advanced: false, nextLastBlock: 5000 })
      fakeNow += 60_000
    }

    assert.deepEqual(savedBlocks, [])
    assert.equal(observer.count, 4)
    assert.equal(observer.fromBlock, 5001)
    assert.match(warnings[0], /consecutiveHolds=1, heldFor=0s/)
    assert.match(warnings[3], /consecutiveHolds=4, heldFor=180s/)

    // Advancing checkpoint resets observer
    const cpOk = await advanceCheckpointIfClean({
      lastBlock: 5000,
      fromBlock: 5001,
      toBlock: 5030,
      payoutQueuedFailed: false,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      holdObserver: observer,
      nowMs: () => fakeNow,
      warn: (m) => warnings.push(m),
    })
    assert.deepEqual(cpOk, { advanced: true, nextLastBlock: 5030 })
    assert.equal(observer.count, 0)
    assert.equal(observer.fromBlock, null)
    assert.equal(observer.firstHeldAtMs, null)
  })

  it('5. holds checkpoint if parking permanent overflow into ChainData itself fails', async () => {
    const overflowErr: any = new Error('numeric value out of range')
    overflowErr.code = 'P2020'
    const store = createInMemoryPayoutStore({ alwaysFailError: overflowErr, failChainData: true })
    const savedBlocks: number[] = []

    const rec = await recordPayoutQueued(
      { seller: SELLER_A, amount: 10_000_000_000_000_000_000n, queuedTxHash: '0xtx_overflow2', blockNumber: 1025 },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.equal(rec.ok, false)
    assert.equal(rec.parkedInDeadLetter, false)

    const cp = await advanceCheckpointIfClean({
      lastBlock: 1000,
      fromBlock: 1001,
      toBlock: 1050,
      payoutQueuedFailed: !rec.ok,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })
    assert.deepEqual(savedBlocks, [])
    assert.deepEqual(cp, { advanced: false, nextLastBlock: 1000 })
  })

  it('6. next-tick retry is idempotent: already-recorded pending/withdrawn rows are untouched, failed row is created, and checkpoint advances', async () => {
    const store = createInMemoryPayoutStore({ failOnceTxHash: '0xtx2' })
    const savedBlocks: number[] = []

    const t1r1 = await recordPayoutQueued(
      { seller: SELLER_A, amount: 100n, queuedTxHash: '0xtx1' },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    const t1r2 = await recordPayoutQueued(
      { seller: SELLER_B, amount: 200n, queuedTxHash: '0xtx2' },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.equal(t1r1.ok, true)
    assert.equal(t1r2.ok, false)

    store.repo.markWithdrawn(SELLER_A, '0xwithdraw1')
    assert.equal(store.get('0xtx1', SELLER_A)?.status, 'withdrawn')

    const t2r1 = await recordPayoutQueued(
      { seller: SELLER_A, amount: 100n, queuedTxHash: '0xtx1' },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    const t2r2 = await recordPayoutQueued(
      { seller: SELLER_B, amount: 200n, queuedTxHash: '0xtx2' },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.equal(t2r1.ok, true)
    assert.equal(t2r2.ok, true)
    assert.equal(store.rows.size, 2)
    assert.equal(store.get('0xtx1', SELLER_A)?.status, 'withdrawn')
    assert.equal(store.get('0xtx2', SELLER_B)?.status, 'pending')

    const cp = await advanceCheckpointIfClean({
      lastBlock: 1000,
      fromBlock: 1001,
      toBlock: 1050,
      payoutQueuedFailed: false,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })
    assert.deepEqual(savedBlocks, [1050])
    assert.deepEqual(cp, { advanced: true, nextLastBlock: 1050 })
  })

  it('7. same-window PayoutQueued failure + PayoutWithdrawn for same seller converges to withdrawn on retry', async () => {
    const store = createInMemoryPayoutStore({ failOnceTxHash: '0xq1' })
    const savedBlocks: number[] = []

    const t1Queued = await recordPayoutQueued(
      { seller: SELLER_A, amount: 500n, queuedTxHash: '0xq1' },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.equal(t1Queued.ok, false)
    assert.equal(store.repo.markWithdrawn(SELLER_A, '0xw1'), 0)

    const cp1 = await advanceCheckpointIfClean({
      lastBlock: 2000,
      fromBlock: 2001,
      toBlock: 2050,
      payoutQueuedFailed: true,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })
    assert.equal(cp1.advanced, false)
    assert.equal(cp1.nextLastBlock, 2000)

    const t2Queued = await recordPayoutQueued(
      { seller: SELLER_A, amount: 500n, queuedTxHash: '0xq1' },
      { marketplacePayout: store.repo, chainData: store.chainDataRepo, log: () => {}, error: () => {} },
    )
    assert.equal(t2Queued.ok, true)
    assert.equal(store.repo.markWithdrawn(SELLER_A, '0xw1'), 1)
    assert.equal(store.get('0xq1', SELLER_A)?.status, 'withdrawn')

    const cp2 = await advanceCheckpointIfClean({
      lastBlock: cp1.nextLastBlock,
      fromBlock: 2001,
      toBlock: 2050,
      payoutQueuedFailed: false,
      payoutWithdrawnFailed: false,
      saveCheckpoint: async (bn) => { savedBlocks.push(bn) },
      warn: () => {},
    })
    assert.deepEqual(savedBlocks, [2050])
    assert.deepEqual(cp2, { advanced: true, nextLastBlock: 2050 })
  })

  it('8. propagates error when saveCheckpoint(toBlock) fails so caller lastBlock does not advance', async () => {
    let lastBlock = 4000

    await assert.rejects(async () => {
      const cp = await advanceCheckpointIfClean({
        lastBlock,
        fromBlock: 4001,
        toBlock: 4050,
        payoutQueuedFailed: false,
        payoutWithdrawnFailed: false,
        saveCheckpoint: async () => {
          throw new Error('DB checkpoint write failed')
        },
        warn: () => {},
      })
      lastBlock = cp.nextLastBlock
    }, /DB checkpoint write failed/)

    assert.equal(lastBlock, 4000)
  })
})

describeDb('MarketplaceIndexer payoutCheckpoint (real PostgreSQL integration)', function () {
  this.timeout(15_000)

  const TEST_SELLER = '0x0000000000000000000000000000000000098001'
  const TEST_CP_KEY = 'marketplace_indexer_last_block_test_98001'
  const TEST_OVERFLOW_TX = '0xpg_tx_overflow_10eth'
  const TEST_DEAD_LETTER_KEY = `${SKIPPED_PAYOUT_KEY_PREFIX}${TEST_OVERFLOW_TX}:${TEST_SELLER}`

  const cleanup = async () => {
    await prisma.marketplacePayout.deleteMany({ where: { seller: TEST_SELLER } })
    await prisma.chainData.deleteMany({
      where: { key: { in: [TEST_CP_KEY, TEST_DEAD_LETTER_KEY] } },
    })
  }

  const saveTestCheckpoint = async (blockNumber: number) => {
    await prisma.chainData.upsert({
      where: { key: TEST_CP_KEY },
      update: { value: { block: blockNumber } },
      create: { key: TEST_CP_KEY, value: { block: blockNumber } },
    })
  }

  beforeEach(async () => {
    await cleanup()
  })

  after(async () => {
    await cleanup()
  })

  it('a) normal 1 ETH PayoutQueued upsert + idempotent re-upsert + chainData checkpoint persist cleanly', async () => {
    const oneEth = 1_000_000_000_000_000_000n

    const r1 = await recordPayoutQueued(
      { seller: TEST_SELLER, amount: oneEth, queuedTxHash: '0xpg_tx_1eth', blockNumber: 1010 },
      { log: () => {}, error: () => {} },
    )
    assert.deepEqual(r1, { ok: true, parkedInDeadLetter: false })

    const r2 = await recordPayoutQueued(
      { seller: TEST_SELLER, amount: oneEth, queuedTxHash: '0xpg_tx_1eth', blockNumber: 1010 },
      { log: () => {}, error: () => {} },
    )
    assert.deepEqual(r2, { ok: true, parkedInDeadLetter: false })

    const rows = await prisma.marketplacePayout.findMany({ where: { seller: TEST_SELLER } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].amount, oneEth)
    assert.equal(rows[0].status, 'pending')

    const cp = await advanceCheckpointIfClean({
      lastBlock: 1000,
      fromBlock: 1001,
      toBlock: 1050,
      payoutQueuedFailed: false,
      payoutWithdrawnFailed: false,
      saveCheckpoint: saveTestCheckpoint,
      warn: () => {},
    })
    assert.deepEqual(cp, { advanced: true, nextLastBlock: 1050 })

    const cd = await prisma.chainData.findUnique({ where: { key: TEST_CP_KEY } })
    assert.deepEqual(cd?.value, { block: 1050 })
  })

  it('b) 10 ETH real PostgreSQL int8 overflow is detected, parked in ChainData dead letter, and checkpoint advances cleanly', async () => {
    const tenEthOverflow = 10_000_000_000_000_000_000n

    const rec = await recordPayoutQueued(
      { seller: TEST_SELLER, amount: tenEthOverflow, queuedTxHash: TEST_OVERFLOW_TX, blockNumber: 2025 },
      { log: () => {}, error: () => {} },
    )
    assert.deepEqual(rec, { ok: true, parkedInDeadLetter: true })

    const deadLetter = await prisma.chainData.findUnique({ where: { key: TEST_DEAD_LETTER_KEY } })
    assert.ok(deadLetter)
    const val = deadLetter.value as any
    assert.equal(val.queuedTxHash, TEST_OVERFLOW_TX)
    assert.equal(val.seller, TEST_SELLER)
    assert.equal(val.amount, tenEthOverflow.toString())
    assert.equal(val.blockNumber, 2025)

    const cp = await advanceCheckpointIfClean({
      lastBlock: 2000,
      fromBlock: 2001,
      toBlock: 2050,
      payoutQueuedFailed: !rec.ok,
      payoutWithdrawnFailed: false,
      saveCheckpoint: saveTestCheckpoint,
      warn: () => {},
    })
    assert.deepEqual(cp, { advanced: true, nextLastBlock: 2050 })

    const cd = await prisma.chainData.findUnique({ where: { key: TEST_CP_KEY } })
    assert.deepEqual(cd?.value, { block: 2050 })
  })
})
