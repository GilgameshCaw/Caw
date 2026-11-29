const assert = require('node:assert/strict')
const fs = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const source = stripTypeScriptTypes(fs.readFileSync(require('node:path').join(process.env.CAW_TEST_ROOT ?? require('node:path').resolve(__dirname, '../../..'), 'client/src/services/DepositWatcher/index.ts'), 'utf8'))
  .replace(/^import '([^']+)'$/gm, (_, id) => 'require(' + JSON.stringify(id) + ')')
  .replace(/^import (\{[^}]+\}|\w+) from '([^']+)'$/gm, (_, names, id) =>
    'const ' + names + ' = require(' + JSON.stringify(id) + ')')
  .replace('export const depositWatcherService', 'const depositWatcherService')
const flush = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function setup({ holdDeposit, holdCheckpoint, holdStartup } = {}) {
  const attempts = []
  const ranges = []
  const snapshots = new Set()
  const memory = []
  const reported = []
  const timers = new Map()
  const order = []
  let closed = false
  let checkpoint = '100'
  const provider = {
    async getBlockNumber() { return 101 },
    async getBlock() { return { timestamp: 1000 } },
  }
  class Contract {
    filters = { Deposited: networkId => networkId }
    async queryFilter(network, from, to) {
      assert.equal(network, 1)
      ranges.push([from, to])
      return [{ args: [1, 7, 500n], transactionHash: 'mock-tx', index: 3, blockNumber: 101 }]
    }
  }
  class Redis {
    async get() {
      order.push('read-checkpoint')
      await holdStartup
      return checkpoint
    }
    async set(key, value) {
      assert.equal(key, 'deposit-watcher:11155111:mock-contract:last-block')
      attempts.push(value)
      order.push('save-start')
      await holdCheckpoint
      assert.equal(closed, false, 'Redis must remain open for the checkpoint')
      checkpoint = value
      order.push('save-end')
      return 'OK'
    }
    async quit() { closed = true; order.push('quit') }
  }
  const field = { optional: () => field, int: () => field, positive: () => field, default: () => field }
  const deps = {
    'dotenv/config': {},
    zod: { z: { object: () => ({ parse: cfg => cfg }), string: () => field, number: () => field } },
    ethers: { ethers: { Contract } },
    ioredis: Redis,
    '../../Service': {},
    '../../utils/rpcProvider': {
      getL1HttpRpcUrl: () => 'mock-rpc', getL1HttpRpcUrls: () => ['mock-rpc'],
      async makeVerifiedJsonRpcProvider() {},
      makeResilientHttpProvider: () => ({
        get: () => provider, reportError: err => reported.push(err.message),
      }),
      redactRpcUrl: value => value,
    },
    '../../prismaClient': { prisma: { async $connect() {}, async $transaction(run) { return run({}) } } },
    '../../abi/addresses': { CAW_NAMES_ADDRESS: 'mock-contract' },
    '../StakeLedger': {
      async recordDeposit(_tx, deposit) {
        order.push('deposit-start')
        await holdDeposit
        const key = deposit.txHash + ':' + deposit.logIndex + ':DEPOSIT'
        if (snapshots.has(key)) return null
        snapshots.add(key)
        order.push('deposit-end')
        return { ...deposit, afterOwnership: 500n }
      },
      async applyDepositToMemory(token, amount) { memory.push([token, amount]); order.push('memory') },
    },
    '../../utils/networkId': { getNetworkId: () => 1 },
  }
  const service = vm.runInNewContext(source + '\ndepositWatcherService', {
    require(id) {
      assert.ok(Object.hasOwn(deps, id), 'unexpected import: ' + id)
      return deps[id]
    },
    setTimeout(callback) {
      const id = Symbol()
      timers.set(id, callback)
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    console: { log() {}, warn() {}, error() {} },
  }).start({ chainId: 11155111, pollIntervalMs: 60_000, maxBlocksPerPoll: 10_000 }, {
    declareLoop() {}, heartbeat() { order.push('heartbeat') },
  })
  return {
    service, attempts, snapshots, memory, ranges, reported, order, timers,
    checkpoint: () => checkpoint,
    async pollAgain() {
      const [id, callback] = timers.entries().next().value
      timers.delete(id)
      await callback()
    },
  }
}

test('shutdown waits for a deposit, memory update, and checkpoint before closing Redis', async () => {
  const deposit = deferred()
  const save = deferred()
  const h = setup({ holdDeposit: deposit.promise, holdCheckpoint: save.promise })
  await h.service.started
  await flush()
  assert.deepEqual(h.order, ['read-checkpoint', 'deposit-start'])
  const stopped = h.service.stop()
  await flush()
  const earlyOrder = [...h.order]
  deposit.resolve()
  await flush()
  const duringSave = [...h.order]
  save.resolve()
  await stopped
  await flush()
  assert.deepEqual(earlyOrder, ['read-checkpoint', 'deposit-start'])
  assert.deepEqual(duringSave, ['read-checkpoint', 'deposit-start', 'deposit-end', 'memory', 'save-start'])
  assert.deepEqual(h.order, [...duringSave, 'save-end', 'quit'])
  assert.equal(h.checkpoint(), '101')
  assert.equal(h.snapshots.size, 1)
  assert.deepEqual(h.memory, [[7, 500n]])
  assert.deepEqual(h.ranges, [[101, 101]])
  assert.equal(h.timers.size, 0)
})

test('shutdown during startup waits for the checkpoint read and skips polling', async () => {
  const startup = deferred()
  const h = setup({ holdStartup: startup.promise })
  await flush()
  const stopped = h.service.stop()
  await flush()
  const earlyOrder = [...h.order]
  startup.resolve()
  await h.service.started
  await stopped
  assert.deepEqual(earlyOrder, ['read-checkpoint'])
  assert.deepEqual(h.order, ['read-checkpoint', 'quit'])
  assert.deepEqual(h.ranges, [])
  assert.equal(h.timers.size, 0)
})

test('normal polling schedules another tick, which shutdown cancels', async () => {
  const h = setup()
  await h.service.started
  await flush()
  assert.equal(h.checkpoint(), '101')
  assert.equal(h.order.at(-1), 'heartbeat')
  assert.equal(h.timers.size, 1)
  const callback = h.timers.values().next().value
  await h.service.stop()
  await callback()
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.ranges, [[101, 101]])
})
