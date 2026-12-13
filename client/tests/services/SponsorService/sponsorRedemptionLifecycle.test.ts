import { expect } from 'chai'
import Redis from 'ioredis'
import type { RedemptionBudget } from '../../../src/api/middleware/validateSponsorCode'

// Track top-level ioredis clients instantiated by imported modules so Mocha
// exits naturally without --exit.
const trackedRedisClients = new Set<Redis>()
const originalRedisConnect = Redis.prototype.connect
Redis.prototype.connect = function (this: Redis, ...args: any[]) {
  if (!trackedRedisClients.has(this)) {
    trackedRedisClients.add(this)
    this.on('error', () => {})
  }
  return originalRedisConnect.apply(this, args as [])
}

type ValidateSponsorCodeModule = typeof import('../../../src/api/middleware/validateSponsorCode')

interface MockCode {
  codeHash: string
  usesRemaining: number | null
}

interface MockRedemption {
  id: number
  codeHash: string
  recipient: string
  txHash: string | null
  status: string
  gasCostUsdCents: number
  netFeesUsdCents: number
  lzFeeUsdCents: number
  depositUsdCents: number
  totalUsdCents: number
}

interface MockHooks {
  failRedemptionCreate?: boolean
  failCodeUpdateMany?: boolean
}

function createTransactionalPrismaMock(initialCodes: MockCode[], hooks: MockHooks = {}) {
  let codes = new Map<string, MockCode>(
    initialCodes.map((c) => [c.codeHash, { ...c }]),
  )
  let redemptions = new Map<number, MockRedemption>()
  let nextId = 1

  const client: any = {
    sponsorCode: {
      findUnique: async ({ where }: any) => {
        const found = codes.get(where.codeHash)
        return found ? { usesRemaining: found.usesRemaining } : null
      },
      updateMany: async ({ where, data }: any) => {
        if (hooks.failCodeUpdateMany) {
          throw new Error('simulated sponsorCode.updateMany failure')
        }
        const found = codes.get(where.codeHash)
        if (!found) return { count: 0 }

        if (where.usesRemaining && typeof where.usesRemaining === 'object') {
          if ('gt' in where.usesRemaining) {
            if (found.usesRemaining == null || !(found.usesRemaining > where.usesRemaining.gt)) {
              return { count: 0 }
            }
          }
          if ('not' in where.usesRemaining) {
            if (found.usesRemaining === where.usesRemaining.not) {
              return { count: 0 }
            }
          }
        }

        if (data.usesRemaining?.decrement != null && found.usesRemaining != null) {
          found.usesRemaining -= data.usesRemaining.decrement
        }
        if (data.usesRemaining?.increment != null && found.usesRemaining != null) {
          found.usesRemaining += data.usesRemaining.increment
        }
        return { count: 1 }
      },
    },
    sponsorRedemption: {
      create: async ({ data }: any) => {
        if (hooks.failRedemptionCreate) {
          throw new Error('simulated sponsorRedemption.create failure')
        }
        const id = nextId++
        const row: MockRedemption = {
          id,
          codeHash: data.codeHash,
          recipient: data.recipient,
          txHash: data.txHash,
          status: data.status,
          gasCostUsdCents: data.gasCostUsdCents,
          netFeesUsdCents: data.netFeesUsdCents,
          lzFeeUsdCents: data.lzFeeUsdCents,
          depositUsdCents: data.depositUsdCents,
          totalUsdCents: data.totalUsdCents,
        }
        redemptions.set(id, row)
        return { id }
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0
        for (const row of redemptions.values()) {
          if (where.id !== undefined && row.id !== where.id) continue
          if (where.codeHash !== undefined && row.codeHash !== where.codeHash) continue
          if (where.status !== undefined && row.status !== where.status) continue
          Object.assign(row, data)
          count++
        }
        return { count }
      },
    },
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const codesSnapshot = new Map(
        Array.from(codes.entries()).map(([k, v]) => [k, { ...v }]),
      )
      const redemptionsSnapshot = new Map(
        Array.from(redemptions.entries()).map(([k, v]) => [k, { ...v }]),
      )
      const nextIdSnapshot = nextId
      try {
        return await fn(client)
      } catch (err) {
        codes = codesSnapshot
        redemptions = redemptionsSnapshot
        nextId = nextIdSnapshot
        throw err
      }
    },
  }

  return {
    client,
    getCode: (codeHash: string) => codes.get(codeHash) ?? null,
    getRedemption: (id: number) => redemptions.get(id) ?? null,
    redemptionCount: () => redemptions.size,
  }
}

const SAMPLE_BUDGET: RedemptionBudget = {
  gasCostUsdCents: 12,
  netFeesUsdCents: 34,
  lzFeeUsdCents: 56,
  depositUsdCents: 100,
  totalUsdCents: 202,
}

describe('sponsor redemption lifecycle (atomic & idempotent)', () => {
  let _setPrismaForTest: ValidateSponsorCodeModule['_setPrismaForTest']
  let finalizeRedemption: ValidateSponsorCodeModule['finalizeRedemption']
  let refundRedemption: ValidateSponsorCodeModule['refundRedemption']
  let reserveRedemption: ValidateSponsorCodeModule['reserveRedemption']

  before(async () => {
    const mod = await import('../../../src/api/middleware/validateSponsorCode')
    _setPrismaForTest = mod._setPrismaForTest
    finalizeRedemption = mod.finalizeRedemption
    refundRedemption = mod.refundRedemption
    reserveRedemption = mod.reserveRedemption
  })

  after(() => {
    _setPrismaForTest(null)
    for (const client of trackedRedisClients) {
      client.disconnect()
    }
    trackedRedisClients.clear()
    Redis.prototype.connect = originalRedisConnect
  })

  describe('reserveRedemption', () => {
    it('decrements usesRemaining by 1 and creates a reserved row for a limited code', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-limited', usesRemaining: 3 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-limited', recipient: '0xabc' })
      expect(id).to.equal(1)
      expect(mock.getCode('hash-limited')?.usesRemaining).to.equal(2)
      expect(mock.getRedemption(1)).to.include({
        codeHash: 'hash-limited',
        recipient: '0xabc',
        status: 'reserved',
      })
    })

    it('leaves usesRemaining as null and creates a reserved row for an unlimited code', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-unlim', usesRemaining: null }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-unlim' })
      expect(id).to.equal(1)
      expect(mock.getCode('hash-unlim')?.usesRemaining).to.equal(null)
      expect(mock.getRedemption(1)?.status).to.equal('reserved')
    })

    it('returns null without creating a redemption row for an unknown codeHash', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-known', usesRemaining: 2 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-missing' })
      expect(id).to.equal(null)
      expect(mock.redemptionCount()).to.equal(0)
    })

    it('returns null without creating a row or going negative for an exhausted code', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-zero', usesRemaining: 0 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-zero' })
      expect(id).to.equal(null)
      expect(mock.getCode('hash-zero')?.usesRemaining).to.equal(0)
      expect(mock.redemptionCount()).to.equal(0)
    })

    it('rolls back usesRemaining when sponsorRedemption.create throws', async () => {
      const mock = createTransactionalPrismaMock(
        [{ codeHash: 'hash-rollback', usesRemaining: 2 }],
        { failRedemptionCreate: true },
      )
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-rollback' })
      expect(id).to.equal(null)
      expect(mock.getCode('hash-rollback')?.usesRemaining).to.equal(2)
      expect(mock.redemptionCount()).to.equal(0)
    })
  })

  describe('refundRedemption', () => {
    it('transitions reserved row to refunded and increments usesRemaining by 1 for a limited code', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-1', usesRemaining: 5 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-1' })
      expect(id).to.equal(1)
      expect(mock.getCode('hash-1')?.usesRemaining).to.equal(4)

      await refundRedemption({ redemptionId: 1, codeHash: 'hash-1' })
      expect(mock.getRedemption(1)?.status).to.equal('refunded')
      expect(mock.getCode('hash-1')?.usesRemaining).to.equal(5)
    })

    it('is idempotent: calling refundRedemption twice only increments usesRemaining once', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-idem', usesRemaining: 2 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-idem' })
      expect(id).to.equal(1)
      expect(mock.getCode('hash-idem')?.usesRemaining).to.equal(1)

      await refundRedemption({ redemptionId: 1, codeHash: 'hash-idem' })
      await refundRedemption({ redemptionId: 1, codeHash: 'hash-idem' })
      expect(mock.getRedemption(1)?.status).to.equal('refunded')
      expect(mock.getCode('hash-idem')?.usesRemaining).to.equal(2)
    })

    it('does not refund or increment usesRemaining for a finalized row', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-fin', usesRemaining: 3 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-fin' })
      expect(id).to.equal(1)
      await finalizeRedemption({
        redemptionId: 1,
        recipient: '0x1234',
        txHash: '0xdeadbeef',
        budget: SAMPLE_BUDGET,
      })
      expect(mock.getRedemption(1)?.status).to.equal('finalized')

      await refundRedemption({ redemptionId: 1, codeHash: 'hash-fin' })
      expect(mock.getRedemption(1)?.status).to.equal('finalized')
      expect(mock.getCode('hash-fin')?.usesRemaining).to.equal(2)
    })

    it('does not transition status or increment usesRemaining when codeHash mismatches', async () => {
      const mock = createTransactionalPrismaMock([
        { codeHash: 'hash-a', usesRemaining: 3 },
        { codeHash: 'hash-b', usesRemaining: 10 },
      ])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-a' })
      expect(id).to.equal(1)

      await refundRedemption({ redemptionId: 1, codeHash: 'hash-b' })
      expect(mock.getRedemption(1)?.status).to.equal('reserved')
      expect(mock.getCode('hash-a')?.usesRemaining).to.equal(2)
      expect(mock.getCode('hash-b')?.usesRemaining).to.equal(10)
    })

    it('transitions unlimited code redemption to refunded while leaving usesRemaining null', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-unlim', usesRemaining: null }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-unlim' })
      expect(id).to.equal(1)

      await refundRedemption({ redemptionId: 1, codeHash: 'hash-unlim' })
      expect(mock.getRedemption(1)?.status).to.equal('refunded')
      expect(mock.getCode('hash-unlim')?.usesRemaining).to.equal(null)
    })

    it('rolls back redemption status to reserved if sponsorCode.updateMany throws', async () => {
      const hooks: MockHooks = {}
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-err', usesRemaining: 4 }], hooks)
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-err' })
      expect(id).to.equal(1)
      expect(mock.getCode('hash-err')?.usesRemaining).to.equal(3)

      hooks.failCodeUpdateMany = true
      await refundRedemption({ redemptionId: 1, codeHash: 'hash-err' })
      expect(mock.getRedemption(1)?.status).to.equal('reserved')
      expect(mock.getCode('hash-err')?.usesRemaining).to.equal(3)
    })
  })

  describe('finalizeRedemption', () => {
    it('transitions a reserved row to finalized with recipient, txHash, and budget fields', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-ok', usesRemaining: 2 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-ok' })
      expect(id).to.equal(1)

      await finalizeRedemption({
        redemptionId: 1,
        recipient: '0x9999',
        txHash: '0xtx123',
        budget: SAMPLE_BUDGET,
      })

      expect(mock.getRedemption(1)).to.include({
        status: 'finalized',
        recipient: '0x9999',
        txHash: '0xtx123',
        gasCostUsdCents: 12,
        netFeesUsdCents: 34,
        lzFeeUsdCents: 56,
        depositUsdCents: 100,
        totalUsdCents: 202,
      })
    })

    it('does not overwrite an already refunded row', async () => {
      const mock = createTransactionalPrismaMock([{ codeHash: 'hash-ref', usesRemaining: 2 }])
      _setPrismaForTest(mock.client)

      const id = await reserveRedemption({ codeHash: 'hash-ref' })
      expect(id).to.equal(1)
      await refundRedemption({ redemptionId: 1, codeHash: 'hash-ref' })
      expect(mock.getRedemption(1)?.status).to.equal('refunded')

      await finalizeRedemption({
        redemptionId: 1,
        recipient: '0x9999',
        txHash: '0xtx999',
        budget: SAMPLE_BUDGET,
      })

      expect(mock.getRedemption(1)?.status).to.equal('refunded')
      expect(mock.getRedemption(1)?.txHash).to.equal(null)
    })
  })
})
