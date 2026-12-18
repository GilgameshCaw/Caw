import { expect } from 'chai'
import {
  readBlockCheckpoint,
  saveBlockCheckpoint,
  type CheckpointDb,
  type CheckpointRedis,
} from '../../src/utils/blockCheckpoint'

// In-memory stand-ins for ioredis and prisma.chainData.
function fakeRedis(): CheckpointRedis & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k)! : null },
    async set(k, v) { store.set(k, v); return 'OK' },
  }
}

function fakeDb(): CheckpointDb & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>()
  return {
    rows,
    chainData: {
      async findUnique({ where }) { return rows.has(where.key) ? { value: rows.get(where.key) } : null },
      async upsert({ where, update, create }) {
        rows.set(where.key, rows.has(where.key) ? update.value : create.value)
        return {}
      },
    },
  }
}

const KEY = 'deposit-watcher:11155111:0xabc:last-block'

describe('block-poll watcher checkpoint', () => {
  it('resumes from the saved block after the Redis copy is lost', async () => {
    const redis = fakeRedis()
    const db = fakeDb()
    await saveBlockCheckpoint(redis, db, KEY, 100)

    // Redis restarted without persistence / key evicted / install moved to another db number.
    redis.store.clear()

    // Before: the watchers only asked Redis, found nothing and started at the head.
    expect(await redis.get(KEY)).to.equal(null)
    expect(await readBlockCheckpoint(redis, db, KEY)).to.deep.equal({ block: 100, source: 'db' })
  })

  it('still resumes from a Redis-only checkpoint written before the upgrade', async () => {
    const redis = fakeRedis()
    const db = fakeDb()
    await redis.set(KEY, '250')
    expect(await readBlockCheckpoint(redis, db, KEY)).to.deep.equal({ block: 250, source: 'redis' })
  })

  it('prefers this install\'s DB copy over a Redis key another install overwrote', async () => {
    const redis = fakeRedis()
    const db = fakeDb()
    await saveBlockCheckpoint(redis, db, KEY, 300)
    await redis.set(KEY, '900') // a second install on db 0 wrote the shared key
    expect(await readBlockCheckpoint(redis, db, KEY)).to.deep.equal({ block: 300, source: 'db' })
  })

  it('returns null on a first start, so the configured startBlock / head path still applies', async () => {
    expect(await readBlockCheckpoint(fakeRedis(), fakeDb(), KEY)).to.equal(null)
  })

  it('ignores a value that is not a block number', async () => {
    const redis = fakeRedis()
    const db = fakeDb()
    db.rows.set(KEY, 'garbage')
    await redis.set(KEY, '42')
    expect(await readBlockCheckpoint(redis, db, KEY)).to.deep.equal({ block: 42, source: 'redis' })
  })
})
