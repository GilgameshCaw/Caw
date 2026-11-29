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

for (const [mode, faultCode] of [['backlog', 'P2034'], ['live', 'P2024']]) {
  test(`${mode}: one failed save recovers without repeating an earlier action`, async t => {
    const events = [event(1, post(11), post(12)), event(2, post(21))]
    const feed = mode === 'backlog' ? events : []
    const h = await setup(feed, { faultCode })
    t.after(() => h.service.stop())
    if (mode === 'live') {
      feed.push(...events)
      await h.publish(1)
      await h.publish(2)
    }
    assert.deepEqual(h.effects, [11, 12, 21])
    assert.equal(h.rows.size, 3)
    assert.deepEqual([...h.attempts], [[11, 1], [12, faultCode === 'P2024' ? 1 : 2], [21, 1]])
    assert.equal(h.poolTimeouts(), faultCode === 'P2024' ? 1 : 0)
    assert.deepEqual(h.ledgerWrites, [[1n, 0], [1n, 1], [2n, 0]])
    assert.deepEqual(Object.keys(h.registry()), [])
  })
}

test('a non-retryable error does not retry or hold up the next event', async t => {
  const h = await setup([event(1, post(12)), event(2, post(21))], { faultCode: 'P2003' })
  t.after(() => h.service.stop())
  assert.deepEqual(h.effects, [21])
  assert.equal(h.attempts.get(12), 1)
})

test('a persistent retryable error gets only one extra attempt', async t => {
  const h = await setup([event(1, post(12)), event(2, post(21))], { faultCode: 'P2034', persistent: true })
  t.after(() => h.service.stop())
  assert.deepEqual(h.effects, [21])
  assert.equal(h.attempts.get(12), 2)
})

const post = senderId => ({ senderId, cawonce: 1, actionType: 0, networkId: 1 })
const event = (id, ...data) => ({
  id, data, chainId: 84532, blockNumber: BigInt(id), logIndex: 0,
  transactionHash: 'mock-' + id, topics: [], createdAt: new Date(0),
})

async function setup(events, { faultCode, faultSender = 12, persistent = false } = {}) {
  const rows = new Map()
  const posts = new Map()
  const effects = []
  const ledgerWrites = []
  const attempts = new Map()
  let transactions = 0
  let poolTimeouts = 0
  const timers = new Map()
  let registry = {}
  let now = 0
  let onMessage
  class Clock extends Date { static now() { return now } }
  class StaleTokenError extends Error {}
  class CawNotFoundError extends Error {}

  const userService = {
    StaleTokenError,
    async findOrCreateUser(senderId) { return senderId },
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
    async $transaction(callback) {
      transactions++
      // Three transactions complete the first action. Fail acquisition for
      // the second action's initial Action-row transaction.
      if (faultCode === 'P2024' && transactions === 4) {
        poolTimeouts++
        throw Object.assign(new Error('mock connection pool timeout'), { code: faultCode })
      }
      return callback(prisma)
    },
    rawEvent: {
      async findMany({ where }) { return events.filter(raw => raw.id > where.id.gt) },
      async findUnique({ where }) { return events.find(raw => raw.id === where.id) },
    },
    action: {
      async findFirst({ where }) {
        return where ? rows.get(`${where.chainId}:${where.senderId}:${where.cawonce}`) : undefined
      },
      async create({ data }) {
        const count = (attempts.get(data.senderId) ?? 0) + 1
        attempts.set(data.senderId, count)
        if (faultCode && faultCode !== 'P2024' && data.senderId === faultSender && (persistent || count === 1)) {
          throw Object.assign(new Error('mock Action insert failure'), { code: faultCode })
        }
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
    rows, effects, ledgerWrites, attempts, service, registry: () => registry,
    poolTimeouts: () => poolTimeouts,
    requeue(id) { registry[id] = { attempts: 1, nextRetryAt: now, firstFailedAt: now } },
    async retry() { now += 60_000; timers.get(60_000)(); await settle() },
    async publish(id) { onMessage('raws', String(id)); await settle() },
  }
}
