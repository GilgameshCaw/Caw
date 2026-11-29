const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const source = stripTypeScriptTypes(readFileSync(require('node:path').join(process.env.CAW_TEST_ROOT ?? require('node:path').resolve(__dirname, '../../..'), 'client/src/services/StakeLedger/service.ts'), 'utf8'))
  .replace(/^import (\{[^}]+\}) from '([^']+)'$/gm, (_, bindings, id) =>
    'const ' + bindings + ' = require(' + JSON.stringify(id) + ')')
  .replace('export const stakeLedgerReconcilerService', 'const stakeLedgerReconcilerService')
const flush = () => new Promise(resolve => setImmediate(resolve))

function setup({ skipFirstRun = false } = {}) {
  const timers = new Map()
  const delays = []
  const calls = []
  let resolve
  let reject
  const reconciliation = new Promise((done, fail) => { resolve = done; reject = fail })
  const field = { int: () => field, positive: () => field, optional: () => field, default: () => field }
  const deps = {
    zod: { z: { object: () => ({ parse: cfg => cfg }), number: () => field, boolean: () => field } },
    './dailyReconciler': {
      runDailyReconciliation() {
        calls.push('reconcile')
        return reconciliation
      },
    },
  }
  const service = vm.runInNewContext(source + '\nstakeLedgerReconcilerService', {
    require(id) {
      assert.ok(Object.hasOwn(deps, id), 'unexpected import: ' + id)
      return deps[id]
    },
    setTimeout(callback, delay) {
      const id = Symbol()
      timers.set(id, callback)
      delays.push(delay)
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    console: { error() { calls.push('error') } },
  }).start({ intervalMs: 86_400_000, skipFirstRun }, {
    declareLoop() {},
    heartbeat() { calls.push('heartbeat') },
  })
  return {
    service, calls, timers, delays, resolve, reject,
    fire() {
      const [id, callback] = timers.entries().next().value
      timers.delete(id)
      callback()
      return callback
    },
  }
}

for (const fails of [false, true]) {
  test(`stop waits for a reconciliation that ${fails ? 'rejects' : 'finishes'} and emits no heartbeat or timer`, async () => {
    const h = setup()
    await h.service.started
    const staleCallback = h.fire()
    let stopFinished = false
    const stopped = h.service.stop().then(() => { stopFinished = true })
    await flush()
    const finishedTooEarly = stopFinished
    if (fails) h.reject(new Error('mock DB fault'))
    else h.resolve()
    await stopped
    await flush()
    staleCallback()
    assert.equal(finishedTooEarly, false)
    assert.deepEqual(h.calls, fails ? ['heartbeat', 'reconcile', 'error'] : ['heartbeat', 'reconcile'])
    assert.equal(h.timers.size, 0)
    assert.deepEqual(h.delays, [30_000])
  })
}

test('stop before the first tick cancels it', async () => {
  const h = setup({ skipFirstRun: true })
  await h.service.started
  const callback = h.timers.values().next().value
  await h.service.stop()
  callback()
  assert.deepEqual(h.calls, ['heartbeat'])
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.delays, [86_400_000])
})

test('ordinary completion emits a heartbeat and schedules the next daily tick', async () => {
  const h = setup()
  await h.service.started
  h.fire()
  h.resolve()
  await flush()
  assert.deepEqual(h.calls, ['heartbeat', 'reconcile', 'heartbeat'])
  assert.deepEqual(h.delays, [30_000, 86_400_000])
  assert.equal(h.timers.size, 1)
  await h.service.stop()
})
