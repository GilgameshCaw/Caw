const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { stripTypeScriptTypes } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const serviceDir = process.env.CAW_TEST_SERVICE_DIR ?? path.join(__dirname, '../../src/services/ActionProcessor')

function load(file, dependencies, globals = {}) {
  const exports = {}
  const names = []
  const source = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'))
    .replace(/^import (\{[\s\S]*?\}|\w+) from '([^']+)'$/gm, (_, binding, id) => {
      const target = 'require(' + JSON.stringify(id) + ')'
      return 'const ' + binding.replace(/ as /g, ': ') + ' = ' + target
    })
    .replace(/^export ((?:async )?function|const) (\w+)/gm, (_, kind, name) => {
      names.push(name)
      return kind + ' ' + name
    })
  vm.runInNewContext(source + '\nObject.assign(exports, {' + names.join(', ') + '})', {
    exports,
    require(id) {
      assert.ok(Object.hasOwn(dependencies, id), 'unexpected import: ' + id)
      return dependencies[id]
    },
    ...globals,
  }, { filename: file })
  return exports
}

const post = senderId => ({ senderId, cawonce: 1, actionType: 0, networkId: 1 })
const event = (id, ...data) => ({
  id, data, chainId: 84532, blockNumber: BigInt(id), logIndex: 0,
  transactionHash: 'mock-' + id, topics: [], createdAt: new Date(0),
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

async function setup(events, { connect, subscribe, verify, holdSender, registrySeed = {} } = {}) {
  const rows = new Map()
  const posts = new Map()
  const effects = []
  const ledgerWrites = []
  const lookups = new Map()
  const timers = new Map()
  const timeouts = new Map()
  const lifecycle = []
  const reads = []
  const entered = deferred()
  const release = deferred()
  let registry = registrySeed
  let now = 0
  let onMessage
  let subscriberClosed = false
  let subscriberCloseCount = 0
  class Clock extends Date { static now() { return now } }
  class StaleTokenError extends Error {}
  class CawNotFoundError extends Error {}

  const userService = {
    StaleTokenError,
    async findOrCreateUser(senderId) {
      const count = (lookups.get(senderId) ?? 0) + 1
      lookups.set(senderId, count)
      return senderId
    },
  }
  const actionHandlers = {
    CawNotFoundError,
    async handleCawAction(_tx, _row, rawAction, authorId) {
      lifecycle.push('event-start:' + authorId)
      if (authorId === holdSender) {
        entered.resolve()
        await release.promise
      }
      effects.push(authorId)
      lifecycle.push('event-end:' + authorId)
      posts.set(`${authorId}:${rawAction.cawonce}`, { status: 'SUCCESS' })
    },
  }
  const actionType = () => 'CAW'
  const prisma = {
    async $connect() { await connect },
    async $disconnect() { lifecycle.push('disconnect') },
    async $transaction(callback) { return callback(prisma) },
    rawEvent: {
      async findMany({ where }) { return events.filter(raw => raw.id > where.id.gt) },
      async findUnique({ where }) { reads.push(where.id); return events.find(raw => raw.id === where.id) },
    },
    action: {
      async findFirst({ where }) {
        return where ? rows.get(`${where.chainId}:${where.senderId}:${where.cawonce}`) : undefined
      },
      async create({ data }) {
        const key = `${data.chainId}:${data.senderId}:${data.cawonce}`
        assert.ok(!rows.has(key), 'duplicate action insert')
        rows.set(key, data)
        return data
      },
    },
    caw: {
      async findFirst({ where }) { return posts.get(`${where.userId}:${where.cawonce}`) },
    },
    chainData: {
      async findUnique() { return { value: structuredClone(registry) } },
      async upsert({ update }) { registry = structuredClone(update.value) },
    },
  }
  const checks = load(path.join(serviceDir, 'domainObjectChecks.ts'), {
    '../UserService': userService, './actionHandlers': actionHandlers,
  })
  const creation = load(path.join(serviceDir, 'actionCreation.ts'), {
    '../../abi/getActionType': actionType, './domainObjectChecks': checks,
  })
  const domain = load(path.join(serviceDir, 'domainProcessor.ts'), {
    '../UserService': userService, './actionHandlers': actionHandlers,
    '../../abi/getActionType': actionType, '../../utils/networkId': { getNetworkId: () => 1 },
  })
  const field = { optional: () => field, default: () => field }
  const { actionProcessorService } = load(process.env.CAW_TEST_SOURCE ?? path.join(serviceDir, 'index.ts'), {
    '@prisma/client': {}, '../../prismaClient': { prisma }, '../../Service': {},
    ioredis: class {
      async subscribe() { lifecycle.push('subscribe'); await subscribe }
      on(_event, callback) { onMessage = callback }
      disconnect() { subscriberClosed = true; subscriberCloseCount++ }
    },
    zod: { z: { object: () => ({ parse: value => value }), string: () => field } },
    './actionCreation': creation, './domainProcessor': domain,
    '../UserService': userService, './actionHandlers': actionHandlers,
    '../../abi/addresses': { CAW_ACTIONS_ADDRESS: 'mock-contract' },
    '../../utils/trace': { span: (_name, _attrs, callback) => callback() },
    '../../abi/getActionType': actionType,
    '../StakeLedger': {
      async verifyMultiplier() { await verify },
      async recordAction(_tx, item) { ledgerWrites.push([item.blockNumber, item.actionIndex]) },
    },
  }, {
    Date: Clock,
    console: { log() {}, warn() {}, error() {} },
    setInterval(callback, ms) { timers.set(ms, callback); return ms },
    clearInterval(ms) { timers.delete(ms) },
    setTimeout(callback, ms) { timeouts.set(ms, callback); return ms },
    clearTimeout(ms) { timeouts.delete(ms) },
  })
  const service = actionProcessorService.start({}, { declareLoop() {}, heartbeat() {} })

  return {
    rows, effects, service, lifecycle, reads, timers, timeouts, entered, release,
    get subscriberClosed() { return subscriberClosed },
    get subscriberCloseCount() { return subscriberCloseCount },
    requeue(id) { registry[id] = { attempts: 1, nextRetryAt: now, firstFailedAt: now } },
    async retry() { now += 60_000; timers.get(60_000)(); await settle() },
    emit(id) { onMessage?.('raws', String(id)) },
  }
}

test('stop during DB connect waits and skips subscription', { timeout: 2000 }, async () => {
  const connection = deferred()
  const h = await setup([], { connect: connection.promise })
  const stopped = h.service.stop()
  await settle()
  const duringConnect = [...h.lifecycle]
  connection.resolve()
  await h.service.started
  await stopped
  assert.deepEqual(duringConnect, [])
  assert.deepEqual(h.lifecycle, ['disconnect'])
  assert.equal(h.subscriberCloseCount, 1)
  assert.equal(h.timers.size, 0)
})

test('stop during subscription waits and never enables live work', { timeout: 2000 }, async () => {
  const subscription = deferred()
  const h = await setup([], { subscribe: subscription.promise })
  await settle()
  assert.deepEqual(h.lifecycle, ['subscribe'])
  const stopped = h.service.stop()
  await settle()
  const duringSubscription = [...h.lifecycle]
  subscription.resolve()
  await h.service.started
  await stopped
  assert.deepEqual(duringSubscription, ['subscribe'])
  assert.deepEqual(h.lifecycle, ['subscribe', 'disconnect'])
  assert.equal(h.subscriberCloseCount, 1)
  assert.equal(h.timers.size, 0)
})

test('shutdown treats a cancelled subscribe command as a normal stop', { timeout: 2000 }, async () => {
  const subscription = deferred()
  const h = await setup([], { subscribe: subscription.promise })
  await settle()
  assert.deepEqual(h.lifecycle, ['subscribe'])
  const stopped = h.service.stop()
  subscription.reject(new Error('Connection is closed.'))
  await stopped
  await h.service.started
  assert.equal(h.subscriberCloseCount, 1)
  assert.deepEqual(h.lifecycle, ['subscribe', 'disconnect'])
})

for (const mode of ['backlog', 'live', 'retry']) {
  test(`${mode}: stop waits for the active event and skips the next one`, { timeout: 2000 }, async () => {
    const events = [event(1, post(11)), event(2, post(21))]
    const feed = mode === 'backlog' ? events : []
    const registrySeed = mode === 'retry' ? {
      1: { attempts: 1, nextRetryAt: 0, lastError: 'test', firstFailedAt: 0 },
      2: { attempts: 1, nextRetryAt: 0, lastError: 'test', firstFailedAt: 0 },
    } : {}
    const h = await setup(feed, { holdSender: 11, registrySeed })
    if (mode !== 'backlog') {
      await h.service.started
      feed.push(...events)
      if (mode === 'live') h.emit(1)
      else await h.retry()
    }
    await h.entered.promise
    if (mode === 'live') h.emit(2)
    const stopped = h.service.stop()
    await settle()
    const beforeRelease = [...h.lifecycle]
    const subscriberClosedBeforeRelease = h.subscriberClosed
    h.emit(3)
    h.release.resolve()
    await h.service.started
    await stopped
    h.emit(4)
    await settle()
    const expected = mode === 'backlog' ? [] : ['subscribe']
    assert.deepEqual(beforeRelease, [...expected, 'event-start:11'])
    assert.deepEqual(h.lifecycle, [...expected, 'event-start:11', 'event-end:11', 'disconnect'])
    assert.deepEqual(h.effects, [11])
    assert.equal(h.reads.includes(2), false)
    assert.equal(h.reads.includes(3), false)
    assert.equal(h.reads.includes(4), false)
    if (mode === 'live') assert.equal(subscriberClosedBeforeRelease, true)
    assert.equal(h.timers.size, 0)
    assert.equal(h.timeouts.size, 0)
  })
}

test('stop cancels a pending verification timer and disconnects only once', { timeout: 2000 }, async () => {
  const events = []
  const h = await setup(events)
  await h.service.started
  events.push(event(1, post(11)))
  h.emit(1)
  await settle()
  assert.equal(h.timeouts.has(750), true)
  await Promise.all([h.service.stop(), h.service.stop()])
  assert.equal(h.timeouts.size, 0)
  assert.equal(h.lifecycle.filter(item => item === 'disconnect').length, 1)
  assert.equal(h.subscriberCloseCount, 1)
})

test('stop waits for verification that has already started', { timeout: 2000 }, async () => {
  const verification = deferred()
  const events = []
  const h = await setup(events, { verify: verification.promise })
  await h.service.started
  events.push(event(1, post(11)))
  h.emit(1)
  await settle()
  const run = h.timeouts.get(750)
  h.timeouts.delete(750)
  run()
  const stopped = h.service.stop()
  await settle()
  const early = h.lifecycle.includes('disconnect')
  verification.resolve()
  await stopped
  assert.equal(early, false)
  assert.equal(h.lifecycle.at(-1), 'disconnect')
})
