const assert = require('node:assert/strict')
const fs = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const source = stripTypeScriptTypes(fs.readFileSync(require('node:path').join(process.env.CAW_TEST_ROOT ?? require('node:path').resolve(__dirname, '../../..'), 'client/src/services/ScheduledPostProcessor/index.ts'), 'utf8'))
  .replace(/^import (\{[^}]+\}|\w+) from '([^']+)'$/gm, (_, binding, id) =>
    'const ' + binding.replace(/ as /g, ': ') + ' = require(' + JSON.stringify(id) + ')')
  .replace('export const scheduledPostProcessorService', 'const scheduledPostProcessorService')
const flush = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function setup(holds = new Map()) {
  const calls = []
  const timers = new Map()
  const delays = []
  let nextPost = 0
  let disconnected = false
  const prisma = {
    scheduledCaw: {
      async findMany() {
        const id = ++nextPost
        calls.push('query:' + id)
        return [{
          id, userId: id,
          signedAction: { data: { senderId: id, cawonce: id, amounts: [] }, signature: 'mock-only' },
        }]
      },
      async updateMany() { return { count: 1 } },
      async update({ where: { id }, data }) {
        calls.push((disconnected ? 'write-after-disconnect:' : '') + data.status + ':' + id)
      },
    },
    user: { async findUnique() { return { id: 1 } } },
    caw: { async findUnique() { return null }, async upsert() { return { id: 42 } } },
    async $transaction(run) { return run(prisma) },
    txQueue: {
      async create({ data: { senderId } }) {
        calls.push('queue-start:' + senderId)
        await holds.get(senderId)
        calls.push('queue-end:' + senderId)
        return { id: senderId }
      },
    },
    async $disconnect() { disconnected = true; calls.push('disconnect') },
  }
  const deps = {
    '../../prismaClient': { prisma },
    '../../utils/scheduledPostLogger': {
      scheduledPostLogger: {
        log() {}, warn() {}, error(message) { calls.push('error:' + message) },
        close() { calls.push('close-log') },
      },
    },
    '../../tools/hashtags': { async processHashtagsForCaw() {} },
    '../CountManager': { countManager: { async onCawCreated() {} } },
    smltxt: {},
  }
  const service = vm.runInNewContext(source + '\nscheduledPostProcessorService', {
    require(id) {
      assert.ok(Object.hasOwn(deps, id), 'unexpected import: ' + id)
      return deps[id]
    },
    console: { log() {} },
    setInterval(callback, delay) {
      const id = Symbol()
      timers.set(id, callback)
      delays.push(delay)
      return id
    },
    clearInterval(id) { timers.delete(id) },
  }).start({}, { declareLoop() {}, heartbeat() { calls.push('heartbeat') } })
  return { service, calls, timers, delays, tick: timers.values().next().value }
}

test('shutdown waits for an active scheduled post and ignores old timer callbacks', async () => {
  const hold = deferred()
  const h = setup(new Map([[1, hold.promise]]))
  await h.service.started
  await flush()
  assert.deepEqual(h.calls, ['query:1', 'queue-start:1'])
  const stopped = h.service.stop()
  await flush()
  const during = [...h.calls]
  hold.resolve()
  await stopped
  await flush()
  await h.tick()
  await flush()
  assert.deepEqual(during, ['query:1', 'queue-start:1'])
  assert.deepEqual(h.calls, ['query:1', 'queue-start:1', 'queue-end:1', 'published:1', 'close-log', 'disconnect'])
  assert.equal(h.timers.size, 0)
})

test('shutdown waits for every active tick and closes the resources once', async () => {
  const first = deferred()
  const second = deferred()
  const h = setup(new Map([[1, first.promise], [2, second.promise]]))
  await flush()
  h.tick()
  await flush()
  assert.ok(h.calls.includes('queue-start:2'))
  const stopped = Promise.all([h.service.stop(), h.service.stop()])
  first.resolve()
  await flush()
  const afterFirst = [...h.calls]
  second.resolve()
  await stopped
  await flush()
  assert.equal(afterFirst.includes('disconnect'), false)
  assert.equal(afterFirst.includes('published:1'), true)
  assert.equal(h.calls.includes('published:2'), true)
  assert.deepEqual(h.calls.slice(-2), ['close-log', 'disconnect'])
  assert.equal(h.calls.filter(call => call === 'disconnect').length, 1)
})

test('normal operation still starts immediately and polls every minute', async () => {
  const h = setup()
  await h.service.started
  await flush()
  assert.deepEqual(h.calls, ['query:1', 'queue-start:1', 'queue-end:1', 'published:1', 'heartbeat'])
  assert.deepEqual(h.delays, [60_000])
  await h.tick()
  await flush()
  assert.deepEqual(h.calls.slice(-5), ['query:2', 'queue-start:2', 'queue-end:2', 'published:2', 'heartbeat'])
  await h.service.stop()
})
