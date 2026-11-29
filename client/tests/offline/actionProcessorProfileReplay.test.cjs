const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { stripTypeScriptTypes } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const serviceDir = path.join(process.env.CAW_TEST_ROOT ?? path.resolve(__dirname, '../../..'), 'client/src/services/ActionProcessor')

function load(file, dependencies, globals = {}) {
  const exports = {}
  const names = []
  const source = stripTypeScriptTypes(fs.readFileSync(path.join(serviceDir, file), 'utf8'))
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

async function setup(events, { transient, stale } = {}) {
  const rows = new Map()
  const posts = new Map()
  const effects = []
  const ledgerWrites = []
  const lookups = new Map()
  const timers = new Map()
  let registry = {}
  let now = 0
  let onMessage
  class Clock extends Date { static now() { return now } }
  class StaleTokenError extends Error {}
  class CawNotFoundError extends Error {}

  const userService = {
    StaleTokenError,
    async findOrCreateUser(senderId) {
      const count = (lookups.get(senderId) ?? 0) + 1
      lookups.set(senderId, count)
      if (senderId === stale) throw new StaleTokenError('mock stale token')
      if (senderId === transient && count === 1) throw new Error('mock temporary lookup failure')
      return senderId
    },
  }
  const actionHandlers = {
    CawNotFoundError,
    async handleCawAction(_tx, _row, rawAction, authorId) {
      effects.push(authorId)
      posts.set(`${authorId}:${rawAction.cawonce}`, { status: 'SUCCESS' })
    },
  }
  const actionType = () => 'CAW'
  const prisma = {
    async $connect() {},
    async $disconnect() {},
    async $transaction(callback) { return callback(prisma) },
    rawEvent: {
      async findMany({ where }) { return events.filter(raw => raw.id > where.id.gt) },
      async findUnique({ where }) { return events.find(raw => raw.id === where.id) },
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
  const checks = load('domainObjectChecks.ts', {
    '../UserService': userService, './actionHandlers': actionHandlers,
  })
  const creation = load('actionCreation.ts', {
    '../../abi/getActionType': actionType, './domainObjectChecks': checks,
  })
  const domain = load('domainProcessor.ts', {
    '../UserService': userService, './actionHandlers': actionHandlers,
    '../../abi/getActionType': actionType, '../../utils/networkId': { getNetworkId: () => 1 },
  })
  const field = { optional: () => field, default: () => field }
  const { actionProcessorService } = load('index.ts', {
    '@prisma/client': {}, '../../prismaClient': { prisma }, '../../Service': {},
    ioredis: class {
      async subscribe() {}
      on(_event, callback) { onMessage = callback }
      disconnect() {}
    },
    zod: { z: { object: () => ({ parse: value => value }), string: () => field } },
    './actionCreation': creation, './domainProcessor': domain,
    '../UserService': userService, './actionHandlers': actionHandlers,
    '../../abi/addresses': { CAW_ACTIONS_ADDRESS: 'mock-contract' },
    '../../utils/trace': { span: (_name, _attrs, callback) => callback() },
    '../../abi/getActionType': actionType,
    '../StakeLedger': {
      async verifyMultiplier() {},
      async recordAction(_tx, item) { ledgerWrites.push([item.blockNumber, item.actionIndex]) },
    },
  }, {
    Date: Clock,
    console: { log() {}, warn() {}, error() {} },
    setInterval(callback, ms) { timers.set(ms, callback); return ms },
    clearInterval(ms) { timers.delete(ms) },
    setTimeout() { return 1 },
    clearTimeout() {},
  })
  const service = actionProcessorService.start({}, { declareLoop() {}, heartbeat() {} })
  await service.started
  const settle = () => new Promise(resolve => setImmediate(resolve))
  return {
    rows, effects, ledgerWrites, lookups, service, registry: () => registry,
    requeue(id) { registry[id] = { attempts: 1, nextRetryAt: now, firstFailedAt: now } },
    async retry() { now += 60_000; timers.get(60_000)(); await settle() },
    async publish(id) { onMessage('raws', String(id)); await settle() },
  }
}

test('a partial-batch lookup failure is queued while later events progress, then replays once', async t => {
  const h = await setup([event(1, post(11), post(12)), event(2, post(21))], { transient: 12 })
  t.after(() => h.service.stop())
  assert.deepEqual(h.effects, [21], 'later event progresses without partial writes from the failed event')
  assert.deepEqual(Object.keys(h.registry()), ['1'])
  await h.retry()
  assert.deepEqual(h.effects, [21, 11, 12])
  assert.equal(h.rows.size, 3)
  assert.deepEqual(Object.keys(h.registry()), [])
  assert.deepEqual(h.ledgerWrites, [[2n, 0], [1n, 0], [1n, 1]])
  h.requeue(1)
  await h.retry()
  await h.publish(2)
  assert.deepEqual(h.effects, [21, 11, 12], 'retry timer and duplicate delivery do not repeat effects')
  assert.equal(h.rows.size, 3)
  assert.equal(h.ledgerWrites.length, 3)
  assert.deepEqual(Object.keys(h.registry()), [])
})

test('live events continue while a temporary profile lookup failure waits for retry', async t => {
  const events = []
  const h = await setup(events, { transient: 11 })
  t.after(() => h.service.stop())
  events.push(event(1, post(11)), event(2, post(21)))
  await h.publish(1)
  await h.publish(2)
  assert.deepEqual(h.effects, [21])
  assert.deepEqual(Object.keys(h.registry()), ['1'])
  await h.retry()
  assert.deepEqual(h.effects, [21, 11])
  assert.equal(h.rows.size, 2)
  assert.deepEqual(Object.keys(h.registry()), [])
})

test('a stale profile skips only its action and preserves the original action indices', async t => {
  const h = await setup([event(1, post(11), post(12)), event(2, post(21))], { stale: 11 })
  t.after(() => h.service.stop())
  assert.deepEqual(h.effects, [12, 21])
  assert.deepEqual(h.ledgerWrites, [[1n, 1], [2n, 0]])
  assert.deepEqual(Object.keys(h.registry()), [])
})
