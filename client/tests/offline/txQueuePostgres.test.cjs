const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { it } = require('node:test')
const assert = require('node:assert/strict')
const { loadSource } = require('./loadSource.cjs')

const databaseUrl = process.env.CAW_POSTGRES_TEST_URL

it('rolls back cleanup and decrements the post count only once across concurrent retries', {
  skip: !databaseUrl && 'CAW_POSTGRES_TEST_URL must point to a disposable local database',
}, async () => {
  const url = new URL(databaseUrl)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  const schema = 'caw_txqueue_test_' + randomUUID().replaceAll('-', '')
  url.searchParams.set('schema', schema)

  const { PrismaClient } = require('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: url.toString() })
  const table = name => '"' + schema + '"."' + name + '"'
  const queue = table('TxQueue')
  const caw = table('Caw')
  const scheduled = table('ScheduledCaw')
  const users = table('User')
  const source = process.env.CAW_TEST_SOURCE ?? join(__dirname, '../../src/utils/txQueueFailure.ts')
  const { markTxQueueFailed } = loadSource(source, {
    '../services/CountManager': loadSource(join(__dirname, '../../src/services/CountManager.ts'), {}),
    './decompressActionText': {},
    '../services/NotificationService': {},
    './sanitizeFailureReason': { sanitizeFailureReason: reason => reason },
  })

  try {
    await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"')
    await db.$executeRawUnsafe(`CREATE TABLE ${queue} (id int PRIMARY KEY, payload jsonb, "signedTx" text, status text,
      "createdAt" timestamp, "updatedAt" timestamp, "senderId" int, reason text, "batchId" int,
      "pendingDepositTxHash" text, cawonce int, "clientVersion" text, "clientOrigin" text,
      "pendingQuickSignTxHash" text, "implicitTip" text, "signerKind" text)`)
    await db.$executeRawUnsafe(`CREATE TYPE "${schema}"."CawStatus" AS ENUM ('PENDING', 'FAILED')`)
    await db.$executeRawUnsafe(`CREATE TYPE "${schema}"."ActionType" AS ENUM ('CAW', 'RECAW')`)
    await db.$executeRawUnsafe(`CREATE TABLE ${caw} (id int PRIMARY KEY, "userId" int, cawonce int,
      status "${schema}"."CawStatus", action "${schema}"."ActionType", "originalCawId" int,
      reason text, "updatedAt" timestamp)`)
    await db.$executeRawUnsafe(`CREATE TABLE ${scheduled} ("userId" int, cawonce int, status text,
      "updatedAt" timestamp, CONSTRAINT reject_cleanup CHECK (status <> 'failed'))`)
    await db.$executeRawUnsafe(`CREATE TABLE ${users} ("tokenId" int PRIMARY KEY, "cawCount" int,
      CONSTRAINT reject_decrement CHECK ("cawCount" >= 3))`)
    await db.$executeRawUnsafe(`INSERT INTO ${queue} (id, payload, "signedTx", status,
      "createdAt", "updatedAt", "senderId", "signerKind")
      SELECT id, '{}'::jsonb, '', 'submitted', now(), now(), 2, 'owner' FROM generate_series(1, 2) AS id`)
    await db.$executeRawUnsafe(`INSERT INTO ${caw} (id, "userId", cawonce, status, action) VALUES (1, 2, 3, 'PENDING', 'CAW')`)
    await db.$executeRawUnsafe(`INSERT INTO ${scheduled} ("userId", cawonce, status) VALUES (2, 3, 'published')`)
    await db.$executeRawUnsafe(`INSERT INTO ${users} ("tokenId", "cawCount") VALUES (2, 3)`)
    const snapshot = async () => (await db.$queryRawUnsafe(
      `SELECT (SELECT array_agg(status ORDER BY id) FROM ${queue}) AS queues,
        (SELECT status::text FROM ${caw}) AS caw, (SELECT status FROM ${scheduled}) AS scheduled,
        (SELECT "cawCount" FROM ${users}) AS "cawCount"`
    ))[0]
    const fail = id => markTxQueueFailed(db, id, 'Cawonce already used', 2, { actionType: 0, cawonce: 3 })
    const initial = { queues: ['submitted', 'submitted'], caw: 'PENDING', scheduled: 'published', cawCount: 3 }

    await assert.rejects(fail(1), /reject_cleanup/)
    assert.deepEqual(await snapshot(), initial)
    await db.$executeRawUnsafe(`ALTER TABLE ${scheduled} DROP CONSTRAINT reject_cleanup`)

    await assert.rejects(fail(1), /reject_decrement/)
    assert.deepEqual(await snapshot(), initial)
    await db.$executeRawUnsafe(`ALTER TABLE ${users} DROP CONSTRAINT reject_decrement`)

    await Promise.all([fail(1), fail(2)])
    assert.deepEqual(await snapshot(), {
      queues: ['failed', 'failed'], caw: 'FAILED', scheduled: 'failed', cawCount: 2,
    })
  } finally {
    try {
      await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
    } finally {
      await db.$disconnect()
    }
  }
})
