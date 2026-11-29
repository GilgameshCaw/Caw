const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { it } = require('node:test')
const assert = require('node:assert/strict')
const { loadSource } = require('./loadSource.cjs')

const databaseUrl = process.env.CAW_POSTGRES_TEST_URL

it('rolls back queue and post updates when PostgreSQL rejects scheduled cleanup', {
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
  const source = process.env.CAW_TEST_SOURCE ?? join(__dirname, '../../src/utils/txQueueFailure.ts')
  const { markTxQueueFailed } = loadSource(source, {
    '../services/CountManager': {},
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
    await db.$executeRawUnsafe(`CREATE TABLE ${caw} ("userId" int, cawonce int, status "${schema}"."CawStatus", reason text, "updatedAt" timestamp)`)
    await db.$executeRawUnsafe(`CREATE TABLE ${scheduled} ("userId" int, cawonce int, status text,
      "updatedAt" timestamp, CONSTRAINT reject_cleanup CHECK (status <> 'failed'))`)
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
  } finally {
    try {
      await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
    } finally {
      await db.$disconnect()
    }
  }
})

