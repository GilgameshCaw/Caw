const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { it } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const assert = require('node:assert/strict')
const { loadSource } = require('./loadSource.cjs')

const databaseUrl = process.env.CAW_POSTGRES_TEST_URL

const postgresOnly = {
  skip: !databaseUrl && 'CAW_POSTGRES_TEST_URL must point to a disposable local database',
}
const source = process.env.CAW_TEST_SOURCE ?? join(__dirname, '../../src/utils/txQueueFailure.ts')

function loadFailureHandler(notificationService = {}) {
  return loadSource(source, {
    '../services/CountManager': {},
    './decompressActionText': {},
    '../services/NotificationService': notificationService,
    './sanitizeFailureReason': { sanitizeFailureReason: reason => reason },
  }).markTxQueueFailed
}

async function withQueueSchema(run) {
  const url = new URL(databaseUrl)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  const schema = 'caw_txqueue_test_' + randomUUID().replaceAll('-', '')
  url.searchParams.set('schema', schema)
  url.searchParams.set('application_name', schema)
  url.searchParams.set('connection_limit', '4')

  const { PrismaClient } = require('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: url.toString() })
  const table = name => '"' + schema + '"."' + name + '"'
  const queue = table('TxQueue')
  const caw = table('Caw')
  const scheduled = table('ScheduledCaw')
  try {
    await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"')
    await db.$executeRawUnsafe(`CREATE TABLE ${queue} (id int PRIMARY KEY, payload jsonb, "signedTx" text, status text,
      "createdAt" timestamp, "updatedAt" timestamp, "senderId" int, reason text, "batchId" int,
      "pendingDepositTxHash" text, cawonce int, "clientVersion" text, "clientOrigin" text,
      "pendingQuickSignTxHash" text, "implicitTip" text, "signerKind" text)`)
    await db.$executeRawUnsafe(`CREATE TYPE "${schema}"."CawStatus" AS ENUM ('PENDING', 'FAILED')`)
    await db.$executeRawUnsafe(`CREATE TABLE ${caw} ("userId" int, cawonce int, status "${schema}"."CawStatus", reason text, "updatedAt" timestamp)`)
    await db.$executeRawUnsafe(`CREATE TABLE ${scheduled} ("userId" int, cawonce int, status text, "updatedAt" timestamp)`)

    await run({ db, schema, table, queue, caw, scheduled })
  } finally {
    try {
      await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
    } finally {
      await db.$disconnect()
    }
  }
}

it('rolls back queue and post updates when PostgreSQL rejects scheduled cleanup', postgresOnly, async () => {
  await withQueueSchema(async ({ db, queue, caw, scheduled }) => {
    const markTxQueueFailed = loadFailureHandler()
    await db.$executeRawUnsafe(`ALTER TABLE ${scheduled} ADD CONSTRAINT reject_cleanup CHECK (status <> 'failed')`)
    await db.$executeRawUnsafe(`INSERT INTO ${queue} (id, payload, "signedTx", status, "createdAt", "updatedAt", "senderId", "signerKind") VALUES (1, '{}'::jsonb, '', 'submitted', now(), now(), 2, 'owner')`)
    await db.$executeRawUnsafe(`INSERT INTO ${caw} ("userId", cawonce, status) VALUES (2, 3, 'PENDING')`)
    await db.$executeRawUnsafe(`INSERT INTO ${scheduled} ("userId", cawonce, status) VALUES (2, 3, 'published')`)
    const statuses = async () => (await db.$queryRawUnsafe(
      `SELECT (SELECT status FROM ${queue}) AS queue, (SELECT status::text FROM ${caw}) AS caw,
        (SELECT status FROM ${scheduled}) AS scheduled`
    ))[0]
    const fail = () => markTxQueueFailed(db, 1, 'Cawonce already used', 2, { actionType: 0, cawonce: 3 })
    const failure = await fail().then(() => undefined, error => error)
    assert.deepEqual(await statuses(), { queue: 'submitted', caw: 'PENDING', scheduled: 'published' })
    assert.match(String(failure), /reject_cleanup/)
    await db.$executeRawUnsafe(`ALTER TABLE ${scheduled} DROP CONSTRAINT reject_cleanup`)
    await fail()
    assert.deepEqual(await statuses(), { queue: 'failed', caw: 'FAILED', scheduled: 'failed' })
  })
})

it('commits both failures and creates one notification for a concurrently failed batch', postgresOnly, async () => {
  await withQueueSchema(async ({ db, schema, table, queue, caw, scheduled }) => {
    const notifications = table('Notification')
    const groups = table('NotificationGroup')
    await db.$executeRawUnsafe(`CREATE TYPE "${schema}"."NotificationType" AS ENUM ('ACTION_FAILED')`)
    await db.$executeRawUnsafe(`CREATE TABLE ${notifications}
      (id serial PRIMARY KEY, "userId" int, type "${schema}"."NotificationType", "groupKey" text)`)
    await db.$executeRawUnsafe(`CREATE TABLE ${groups}
      ("userId" int, "groupKey" text, count int, PRIMARY KEY ("userId", "groupKey"))`)
    await db.$executeRawUnsafe(`INSERT INTO ${queue}
      (id, payload, "signedTx", status, "createdAt", "updatedAt", "senderId", "signerKind", "batchId")
      VALUES (1, '{}'::jsonb, 'first', 'submitted', now(), now(), 2, 'owner', 7),
             (2, '{}'::jsonb, 'second', 'submitted', now(), now(), 2, 'owner', 7)`)
    await db.$executeRawUnsafe(`INSERT INTO ${caw} ("userId", cawonce, status) VALUES (2, 3, 'PENDING'), (2, 4, 'PENDING')`)
    await db.$executeRawUnsafe(`INSERT INTO ${scheduled} ("userId", cawonce, status) VALUES (2, 3, 'published'), (2, 4, 'published')`)

    const markTxQueueFailed = loadFailureHandler({
      async createNotificationWithGroup(client, { userId, groupKey }) {
        await client.$executeRawUnsafe(`INSERT INTO ${notifications} ("userId", type, "groupKey") VALUES ($1, 'ACTION_FAILED', $2)`, userId, groupKey)
        await client.$executeRawUnsafe(`INSERT INTO ${groups} AS current ("userId", "groupKey", count)
          VALUES ($1, $2, 1) ON CONFLICT ("userId", "groupKey") DO UPDATE SET count = current.count + 1`, userId, groupKey)
      },
    })
    const statuses = async () => (await db.$queryRawUnsafe(
      `SELECT (SELECT array_agg(status ORDER BY id) FROM ${queue}) AS queue,
        (SELECT array_agg(status::text ORDER BY cawonce) FROM ${caw}) AS posts,
        (SELECT array_agg(status ORDER BY cawonce) FROM ${scheduled}) AS scheduled`
    ))[0]
    const failed = {
      queue: ['failed', 'failed'], posts: ['FAILED', 'FAILED'], scheduled: ['failed', 'failed'],
    }

    // Allow both deduplication reads, but hold notification writes until both
    // callers are waiting on either the table or the batch advisory lock.
    const locked = Promise.withResolvers()
    const unlock = Promise.withResolvers()
    const lock = db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`LOCK TABLE ${notifications} IN SHARE MODE`)
      locked.resolve()
      await unlock.promise
    }, { timeout: 10_000 })
    lock.catch(locked.reject)
    let results
    try {
      await locked.promise
      results = Promise.allSettled([3, 4].map((cawonce, index) =>
        markTxQueueFailed(db, index + 1, 'Permanent fixture failure', 2, { actionType: 0, cawonce })
      ))
      const deadline = Date.now() + 3_000
      let waiting = 0
      do {
        const [row] = await db.$queryRaw`
          SELECT count(DISTINCT locks.pid)::int AS waiting
          FROM pg_locks locks JOIN pg_stat_activity activity USING (pid)
          WHERE NOT locks.granted AND activity.application_name = ${schema}
            AND (locks.relation = to_regclass(${notifications}) OR locks.locktype = 'advisory')
        `
        waiting = row.waiting
        if (waiting === 2) break
        await delay(25)
      } while (Date.now() < deadline)
      assert.equal(waiting, 2)
      assert.deepEqual(await statuses(), failed)
    } finally {
      unlock.resolve()
      await lock
      if (results) assert.deepEqual((await results).map(result => result.status), ['fulfilled', 'fulfilled'])
    }

    assert.deepEqual(await statuses(), failed)
    const [counts] = await db.$queryRawUnsafe(
      `SELECT (SELECT count(*)::int FROM ${notifications}) AS notifications,
        (SELECT count(*)::int FROM ${groups}) AS groups, (SELECT count FROM ${groups}) AS "groupCount"`
    )
    assert.deepEqual(counts, { notifications: 1, groups: 1, groupCount: 1 })
  })
})
