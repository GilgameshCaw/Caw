import { expect } from 'chai'
import Module from 'node:module'
import express from 'express'
import request from 'supertest'
import { isValidPokeTokenId, parsePokeTokenId, MAX_POKE_TOKEN_ID } from '../src/api/util/indexerPoke'
import { StaleTokenError } from '../src/services/UserService'
import type { PokeMessageHandlerDeps } from '../src/services/NftTransferWatcher'

const silentLogger = {
  log: () => {},
  debug: () => {},
  warn: () => {},
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('indexerPoke throttling and /api/users/ensure hardening', () => {
  let origLoad: any = null
  let createPokeMessageHandler!: (deps?: PokeMessageHandlerDeps) => (message: string) => void
  let app!: express.Express
  const loadedPaths: string[] = []

  before(() => {
    class MockRedis {
      on() { return this }
      get() { return Promise.resolve(null) }
      set() { return Promise.resolve('OK') }
      publish() { return Promise.resolve(1) }
      subscribe() {}
      disconnect() {}
      quit() { return Promise.resolve('OK') }
    }

    const mockPrisma = {
      prisma: {
        user: {
          findUnique: async () => null,
        },
      },
    }

    const mod = Module as any
    origLoad = mod._load
    mod._load = function patchedLoad(reqPath: string, parent: any, isMain: boolean) {
      if (reqPath === 'ioredis') return MockRedis
      if (reqPath.endsWith('/prismaClient') || reqPath === '../../prismaClient') return mockPrisma
      if (reqPath === '../util/indexerPoke') {
        return {
          isValidPokeTokenId,
          parsePokeTokenId,
          MAX_POKE_TOKEN_ID,
          pokeIndexTokenId: () => {},
        }
      }
      return origLoad.call(this, reqPath, parent, isMain)
    }

    const watcherPath = require.resolve('../src/services/NftTransferWatcher')
    const usersRoutePath = require.resolve('../src/api/routes/users')
    loadedPaths.push(watcherPath, usersRoutePath)
    delete require.cache[watcherPath]
    delete require.cache[usersRoutePath]

    createPokeMessageHandler = require(watcherPath).createPokeMessageHandler
    const usersRouter = require(usersRoutePath).default

    app = express()
    app.use(express.json())
    app.use('/api/users', usersRouter)
  })

  after(() => {
    if (origLoad) {
      ;(Module as any)._load = origLoad
      origLoad = null
    }
    for (const p of loadedPaths) {
      delete require.cache[p]
    }
  })

  describe('1. isValidPokeTokenId and parsePokeTokenId boundary checks', () => {
    it('accepts valid INT4 positive integers (1, 42, 0x7FFFFFFF)', () => {
      expect(isValidPokeTokenId(1)).to.equal(true)
      expect(isValidPokeTokenId(42)).to.equal(true)
      expect(isValidPokeTokenId(MAX_POKE_TOKEN_ID)).to.equal(true)
      expect(MAX_POKE_TOKEN_ID).to.equal(0x7FFFFFFF)
    })

    it('rejects 0, negative, float, NaN, Infinity, and INT4 overflow (0x80000000)', () => {
      expect(isValidPokeTokenId(0)).to.equal(false)
      expect(isValidPokeTokenId(-1)).to.equal(false)
      expect(isValidPokeTokenId(1.5)).to.equal(false)
      expect(isValidPokeTokenId(Number.NaN)).to.equal(false)
      expect(isValidPokeTokenId(Number.POSITIVE_INFINITY)).to.equal(false)
      expect(isValidPokeTokenId(0x80000000)).to.equal(false)
    })

    it('parsePokeTokenId parses valid numbers/digit strings and rejects coercion traps', () => {
      expect(parsePokeTokenId(1)).to.equal(1)
      expect(parsePokeTokenId('42')).to.equal(42)
      expect(parsePokeTokenId(' 2147483647 ')).to.equal(2147483647)

      for (const bad of [0, -1, 1.5, 2147483648, '', '1.5', '1e2', true, [1], {}, null, undefined]) {
        expect(parsePokeTokenId(bad), `raw=${String(bad)}`).to.equal(null)
      }
    })
  })

  describe('2. concurrency cap (RPC amplification DoS prevention)', () => {
    it('caps concurrent findOrCreateUser calls at maxConcurrent and resumes after completion', async () => {
      let inFlight = 0
      let maxObserved = 0
      const calls: number[] = []
      const resolvers: Array<() => void> = []

      const handle = createPokeMessageHandler({
        maxConcurrent: 5,
        logger: silentLogger,
        findOrCreateUser: (tokenId) => {
          calls.push(tokenId)
          inFlight += 1
          maxObserved = Math.max(maxObserved, inFlight)
          return new Promise<void>((resolve) => {
            resolvers.push(() => {
              inFlight -= 1
              resolve()
            })
          })
        },
      })

      for (let i = 1; i <= 20; i++) {
        handle(String(i))
      }

      expect(calls.length).to.equal(5)
      expect(maxObserved).to.equal(5)

      resolvers.shift()!()
      await flushMicrotasks()

      handle('21')
      expect(calls.length).to.equal(6)
      expect(calls[5]).to.equal(21)

      while (resolvers.length > 0) resolvers.shift()!()
      await flushMicrotasks()
    })
  })

  describe('3. in-flight deduplication for identical tokenId', () => {
    it('invokes findOrCreateUser only once for 3 rapid pokes of the same tokenId', async () => {
      let calls = 0
      let resolveReq!: () => void

      const handle = createPokeMessageHandler({
        maxConcurrent: 5,
        logger: silentLogger,
        findOrCreateUser: () => {
          calls += 1
          return new Promise<void>((resolve) => {
            resolveReq = resolve
          })
        },
      })

      handle('777')
      handle('777')
      handle('777')

      expect(calls).to.equal(1)
      resolveReq()
      await flushMicrotasks()
    })
  })

  describe('4. StaleTokenError negative cache (cooldown + recovery)', () => {
    it('skips retries during default staleCooldownMs (5_000ms) and allows retry after expiry', async () => {
      let currentNow = 1_000_000
      let calls = 0

      const handle = createPokeMessageHandler({
        now: () => currentNow,
        logger: silentLogger,
        findOrCreateUser: async (tokenId) => {
          calls += 1
          throw new StaleTokenError(tokenId)
        },
      })

      handle('999')
      await flushMicrotasks()
      expect(calls).to.equal(1)

      currentNow += 4_999
      handle('999')
      await flushMicrotasks()
      expect(calls).to.equal(1)

      currentNow += 1
      handle('999')
      await flushMicrotasks()
      expect(calls).to.equal(2)
    })
  })

  describe('5. transient errors are not negatively cached', () => {
    it('allows immediate retry after a non-StaleTokenError failure', async () => {
      let calls = 0

      const handle = createPokeMessageHandler({
        staleCooldownMs: 15_000,
        logger: silentLogger,
        findOrCreateUser: async () => {
          calls += 1
          throw new Error('RPC timeout')
        },
      })

      handle('555')
      await flushMicrotasks()
      expect(calls).to.equal(1)

      handle('555')
      await flushMicrotasks()
      expect(calls).to.equal(2)
    })
  })

  describe('6. negative cache eviction cap (maxStaleCacheEntries)', () => {
    it('evicts the oldest stale entry once maxStaleCacheEntries is exceeded', async () => {
      let currentNow = 2_000_000
      const called: number[] = []

      const handle = createPokeMessageHandler({
        staleCooldownMs: 60_000,
        maxStaleCacheEntries: 3,
        now: () => currentNow,
        logger: silentLogger,
        findOrCreateUser: async (tokenId) => {
          called.push(tokenId)
          throw new StaleTokenError(tokenId)
        },
      })

      for (const id of [101, 102, 103]) {
        handle(String(id))
        await flushMicrotasks()
      }
      handle('104')
      await flushMicrotasks()
      expect(called).to.deep.equal([101, 102, 103, 104])

      for (const id of [102, 103, 104]) {
        handle(String(id))
        await flushMicrotasks()
      }
      expect(called).to.deep.equal([101, 102, 103, 104])

      handle('101')
      await flushMicrotasks()
      expect(called).to.deep.equal([101, 102, 103, 104, 101])
    })
  })

  describe('7. POST /api/users/ensure and GET /api/users/by-token/:tokenId validation and rate limiting', () => {
    it('returns 400 for invalid tokenId values including coercion traps and INT4 overflow', async () => {
      for (const bad of [0, -5, 1.5, 2147483648, 'abc', true, [1]]) {
        const res = await request(app)
          .post('/api/users/ensure')
          .send({ tokenId: bad })
        expect(res.status, `ensure tokenId=${JSON.stringify(bad)}`).to.equal(400)
      }

      for (const badParam of ['0', '-5', '1.5', '2147483648', 'abc']) {
        const res = await request(app).get(`/api/users/by-token/${badParam}`)
        expect(res.status, `by-token/${badParam}`).to.equal(400)
      }
    })

    it('returns 429 once per-IP rate limit (60/min) is exceeded', async () => {
      let got429 = false
      for (let i = 1; i <= 61; i++) {
        const res = await request(app)
          .post('/api/users/ensure')
          .send({ tokenId: i })
        if (res.status === 429) {
          got429 = true
          break
        }
      }
      expect(got429).to.equal(true)
    })
  })

  describe('8. Redis subscriber strict string parsing and sliding-window rate cap', () => {
    it('rejects non-decimal or out-of-range Redis messages ("0x10", "1e2", "1.5", "", "2147483648")', async () => {
      let calls = 0
      const handle = createPokeMessageHandler({
        logger: silentLogger,
        findOrCreateUser: async () => {
          calls += 1
        },
      })

      for (const bad of ['0x10', '1e2', '1.5', '', '2147483648', '-1', '0']) {
        handle(bad)
      }
      await flushMicrotasks()
      expect(calls).to.equal(0)
    })

    it('enforces maxPokesPerMinute sliding window and resumes after rateWindowMs elapses', async () => {
      let currentNow = 3_000_000
      const calls: number[] = []

      const handle = createPokeMessageHandler({
        maxConcurrent: 5,
        maxPokesPerMinute: 3,
        rateWindowMs: 60_000,
        now: () => currentNow,
        logger: silentLogger,
        findOrCreateUser: async (tokenId) => {
          calls.push(tokenId)
        },
      })

      for (let i = 1; i <= 5; i++) {
        handle(String(i))
        await flushMicrotasks()
      }
      expect(calls).to.deep.equal([1, 2, 3])

      // Advance clock by 60_000ms -> window expires and new pokes are accepted again
      currentNow += 60_000
      handle('6')
      await flushMicrotasks()
      expect(calls).to.deep.equal([1, 2, 3, 6])
    })

    it('applies concurrency cap and per-minute rate cap independently', async () => {
      // Case A: concurrency cap hits first (maxConcurrent=2, maxPokesPerMinute=10)
      const callsA: number[] = []
      const resolversA: Array<() => void> = []
      const handleA = createPokeMessageHandler({
        maxConcurrent: 2,
        maxPokesPerMinute: 10,
        logger: silentLogger,
        findOrCreateUser: (tokenId) => {
          callsA.push(tokenId)
          return new Promise<void>((resolve) => resolversA.push(resolve))
        },
      })

      for (const id of [1, 2, 3, 4]) handleA(String(id))
      expect(callsA).to.deep.equal([1, 2])

      while (resolversA.length > 0) resolversA.shift()!()
      await flushMicrotasks()

      for (const id of [3, 4]) handleA(String(id))
      expect(callsA).to.deep.equal([1, 2, 3, 4])
      while (resolversA.length > 0) resolversA.shift()!()
      await flushMicrotasks()

      // Case B: per-minute rate cap hits first (maxConcurrent=5, maxPokesPerMinute=2)
      const callsB: number[] = []
      const handleB = createPokeMessageHandler({
        maxConcurrent: 5,
        maxPokesPerMinute: 2,
        logger: silentLogger,
        findOrCreateUser: async (tokenId) => {
          callsB.push(tokenId)
        },
      })

      for (const id of [10, 11, 12]) {
        handleB(String(id))
        await flushMicrotasks()
      }
      expect(callsB).to.deep.equal([10, 11])
    })

    it('does not consume rate-window budget on rejected pokes (invalid, stale-cached, in-flight dup)', async () => {
      let currentNow = 4_000_000
      const calls: number[] = []
      let resolveSecond!: () => void

      const handle = createPokeMessageHandler({
        maxConcurrent: 2,
        maxPokesPerMinute: 2,
        staleCooldownMs: 15_000,
        rateWindowMs: 60_000,
        now: () => currentNow,
        logger: silentLogger,
        findOrCreateUser: (tokenId) => {
          calls.push(tokenId)
          if (tokenId === 501) {
            return Promise.reject(new StaleTokenError(tokenId))
          }
          return new Promise<void>((resolve) => {
            resolveSecond = resolve
          })
        },
      })

      // 1/2 budget: StaleTokenError on 501
      handle('501')
      await flushMicrotasks()
      expect(calls).to.deep.equal([501])

      // Rejected pokes must NOT consume the remaining 1/2 slot
      handle('0x10')
      handle('501')
      handle('501')
      await flushMicrotasks()
      expect(calls).to.deep.equal([501])

      // 2/2 budget: valid 502 is accepted, and in-flight dup 502 is rejected without error
      handle('502')
      handle('502')
      expect(calls).to.deep.equal([501, 502])

      resolveSecond()
      await flushMicrotasks()
    })
  })
})
