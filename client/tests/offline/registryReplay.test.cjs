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

async function setup(events, { dbFault } = {}) {
  const rows = new Map()
  const posts = new Map()
  const effects = []
  const timers = new Map()
  const existing = { attempts: 2, nextRetryAt: 600_000, lastError: 'A', firstFailedAt: 0 }
  let registry = { 9: existing }
  let failRead = dbFault === 'read'
  let failSave = dbFault === 'save'
  let eventFailed = false
  let saves = 0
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
      async findUnique() {
        if (failRead) {
          failRead = false
          throw new Error('mock registry read failure')
        }
        return { value: structuredClone(registry) }
      },
      async upsert({ update }) {
        saves++
        if (failSave) {
          failSave = false
          throw new Error('mock registry save failure')
        }
        registry = structuredClone(update.value)
      },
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
    '../../utils/trace': {
      async span(_name, attrs, callback) {
        if (attrs['raw_event.id'] === 1 && !eventFailed) {
          eventFailed = true
          throw new Error('mock transient event processing failure')
        }
        return callback()
      },
    },
    '../../abi/getActionType': actionType,
    '../StakeLedger': {
      async verifyMultiplier() {},
      async recordAction() {},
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
    rows, effects, service, existing, registry: () => registry, saves: () => saves,
    addEvents(rawEvents) { events.push(...rawEvents) },
    async retry(elapsed) { now += elapsed; timers.get(60_000)(); await settle() },
    async publish(id) { onMessage('raws', String(id)); await settle() },
  }
}

for (const fault of ['read', 'save', undefined]) {
  for (const mode of ['backlog', 'live']) {
    test(`${mode}: existing A and new B survive ${fault ?? 'normal persistence'}`, async t => {
      const events = [event(1, post(11)), event(2, post(21))]
      const h = await setup(mode === 'backlog' ? events : [], { dbFault: fault })
      t.after(() => h.service.stop())
      if (mode === 'live') {
        // Redis lookups read from the same mutable fixture array.
        h.addEvents(events)
        await h.publish(1)
        await h.publish(2)
      }
      assert.deepEqual(h.effects, [21], 'later event progresses during DB failure')
      assert.deepEqual(h.registry()[9], h.existing, 'A survives while B is waiting to be saved')
      if (fault === 'read') assert.equal(h.saves(), 0)
      await h.retry(1)
      assert.deepEqual(Object.keys(h.registry()), ['1', '9'])
      assert.deepEqual(h.registry()[9], h.existing)
      assert.equal(h.registry()[1].attempts, 1)
      assert.equal(h.registry()[1].nextRetryAt, 60_000)
      assert.equal(h.saves(), fault === 'save' ? 2 : 1)
      await h.retry(60_000)
      await h.retry(60_000)
      assert.deepEqual(h.effects, [21, 11], 'B is replayed exactly once')
      assert.equal(h.rows.size, 2)
      assert.deepEqual(h.registry(), { 9: h.existing })
    })
  }
}
