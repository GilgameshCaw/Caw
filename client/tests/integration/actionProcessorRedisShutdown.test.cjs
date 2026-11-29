// Set CAW_RUN_REDIS_SHUTDOWN_TESTS=1 to run against a disposable local redis-server.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const net = require('node:net')
const { join } = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')
const { test } = require('node:test')
const Redis = require('ioredis')
const { loadSource } = require('../offline/loadSource.cjs')

const enabled = process.env.CAW_RUN_REDIS_SHUTDOWN_TESTS === '1'
const retryMs = 500
const source = process.env.CAW_TEST_SOURCE ?? join(__dirname, '../../src/services/ActionProcessor/index.ts')

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function until(predicate, description) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return
    await sleep(10)
  }
  assert.fail(description)
}

async function redisServer(t) {
  const reservation = net.createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  let process
  let control
  const url = `redis://127.0.0.1:${port}`
  const stop = async () => {
    control?.disconnect()
    if (process && process.exitCode == null && process.signalCode == null) {
      const exited = once(process, 'exit')
      process.kill()
      await exited
    }
  }
  t.after(stop)
  const start = async () => {
    process = spawn('redis-server', [
      '--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no',
    ])
    let output = ''
    let startupError
    process.on('error', err => { startupError = err })
    process.stdout.on('data', chunk => { output += chunk })
    await until(() => {
      if (startupError) throw startupError
      return /ready to accept connections/i.test(output)
    }, 'disposable Redis did not start')
    control = new Redis(url)
    await control.ping()
  }
  await start()
  return {
    url, start, stop,
    async subscriptions() { return Number((await control.pubsub('NUMSUB', 'raws'))[1]) },
    publish(id) { return control.publish('raws', String(id)) },
    async hasSubscriber() { return (await control.client('LIST')).includes('name=action-processor-under-test ') },
  }
}

function processor(t, url, { databaseReady, processing } = {}) {
  let subscriber
  const reads = []
  const lifecycle = []
  const entered = deferred()
  const prisma = {
    async $connect() { await databaseReady },
    async $disconnect() { lifecycle.push('db-closed') },
    async $transaction(work) { return work(prisma) },
    action: { async findFirst() { return null } },
    rawEvent: {
      async findMany() { return [] },
      async findUnique({ where: { id } }) {
        reads.push(id)
        return { id, chainId: 84532, data: [{ senderId: id, actionType: 0 }], blockNumber: BigInt(id),
          logIndex: 0, transactionHash: 'test-' + id, topics: [], createdAt: new Date() }
      },
    },
  }
  const { actionProcessorService } = loadSource(source, {
    '@prisma/client': {},
    '../../prismaClient': { prisma },
    '../../Service': {},
    ioredis: class extends Redis {
      constructor(address) {
        super(address, { retryStrategy: () => retryMs, connectionName: 'action-processor-under-test' })
        subscriber = this
        this.on('error', () => {})
      }
    },
    zod: require('zod'),
    './actionCreation': {
      async createOrFindAction() { return { action: {}, shouldProcessDomain: true } },
      async ensureActionExists(_tx, _id, action) { return action },
    },
    './domainProcessor': {
      async resolveActionUsers() { return {} },
      async processDomainEffects() {
        lifecycle.push('processing')
        entered.resolve()
        await processing
        lifecycle.push('processed')
      },
    },
    '../UserService': { StaleTokenError: class extends Error {} },
    './actionHandlers': { CawNotFoundError: class extends Error {} },
    '../../abi/addresses': { CAW_ACTIONS_ADDRESS: 'test' },
    '../../utils/trace': { span: (_name, _attrs, work) => work() },
    '../../abi/getActionType': () => 'CAW',
    '../StakeLedger': { async recordAction() {}, async verifyMultiplier() {} },
  })
  const service = actionProcessorService.start({ redisUrl: url }, { declareLoop() {}, heartbeat() {} })
  t.after(() => subscriber.disconnect())
  return { service, subscriber, reads, lifecycle, entered: entered.promise }
}

test('stop settles a SUBSCRIBE queued without a socket and never reconnects after Redis comes back', { skip: !enabled, timeout: 10000 }, async t => {
  const server = await redisServer(t)
  const databaseReady = deferred()
  const { service, subscriber, lifecycle, reads } = processor(t, server.url, { databaseReady: databaseReady.promise })
  await until(() => subscriber.status === 'ready', 'subscriber did not connect')
  await server.stop()
  await until(() => subscriber.status === 'reconnecting', 'subscriber did not enter reconnect backoff')
  databaseReady.resolve()
  await until(() => subscriber.offlineQueue.toArray().some(item => item.command.name === 'subscribe'),
    'SUBSCRIBE was not queued during reconnect backoff')
  let readyEvents = 0
  subscriber.on('ready', () => { readyEvents++ })
  const stopped = service.stop()
  const settled = Promise.all([service.started, stopped]).then(() => 'settled')
  const beforeRecovery = await Promise.race([settled, sleep(retryMs).then(() => 'pending')])
  await server.start()
  // Wait past the client's original reconnect timer before inspecting Redis.
  await sleep(retryMs * 2)
  assert.equal(readyEvents, 0)
  assert.equal(await server.hasSubscriber(), false)
  assert.equal(await server.subscriptions(), 0)
  assert.equal(await server.publish(1), 0)
  const status = await Promise.race([
    settled,
    sleep(retryMs).then(() => 'pending'),
  ])
  assert.equal(status, 'settled', 'startup and stop must both settle after cancelling a queued SUBSCRIBE')
  assert.equal(beforeRecovery, 'settled', 'stop must complete while Redis is still down')
  assert.deepEqual(lifecycle, ['db-closed'])
  assert.deepEqual(reads, [])
})

test('connected stop releases the Redis subscriber and drains the active event only', { skip: !enabled, timeout: 10000 }, async t => {
  const server = await redisServer(t)
  const processing = deferred()
  const { service, subscriber, lifecycle, reads, entered } = processor(t, server.url, { processing: processing.promise })
  await service.started
  assert.equal(await server.subscriptions(), 1)
  assert.equal(await server.publish(1), 1)
  await entered
  const queued = once(subscriber, 'message')
  assert.equal(await server.publish(2), 1)
  await queued
  const stopped = service.stop()
  try {
    await until(async () => await server.subscriptions() === 0 && !await server.hasSubscriber(), 'subscriber did not leave Redis')
    assert.equal(await server.publish(3), 0)
    assert.deepEqual(lifecycle, ['processing'])
  } finally {
    processing.resolve()
    await stopped
  }
  assert.deepEqual(lifecycle, ['processing', 'processed', 'db-closed'])
  assert.deepEqual(reads, [1])
})
