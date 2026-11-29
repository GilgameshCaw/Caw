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

function setup({ failCheckpoint = false, failDeposit = false } = {}) {
  const attempts = []
  const ranges = []
  const snapshots = new Set()
  const memory = []
  const reported = []
  const timers = new Map()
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
    async get() { return checkpoint }
    async set(key, value) {
      assert.equal(key, 'deposit-watcher:11155111:mock-contract:last-block')
      attempts.push(value)
      if (failCheckpoint) {
        failCheckpoint = false
        throw new Error('mock Redis write failure')
      }
      checkpoint = value
      return 'OK'
    }
    async quit() {}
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
        if (failDeposit) {
          failDeposit = false
          throw new Error('mock deposit write failure')
        }
        const key = deposit.txHash + ':' + deposit.logIndex + ':DEPOSIT'
        if (snapshots.has(key)) return null
        snapshots.add(key)
        return { ...deposit, afterOwnership: 500n }
      },
      async applyDepositToMemory(token, amount) { memory.push([token, amount]) },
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
    declareLoop() {}, heartbeat() {},
  })
  return {
    service, attempts, snapshots, memory, ranges, reported,
    checkpoint: () => checkpoint,
    async pollAgain() {
      const [id, callback] = timers.entries().next().value
      timers.delete(id)
      await callback()
    },
  }
}

test('a failed Redis save retries at the same chain head without duplicate DB or memory writes', async t => {
  const h = setup({ failCheckpoint: true })
  t.after(() => h.service.stop())
  await h.service.started
  await flush()
  assert.equal(h.checkpoint(), '100')
  assert.deepEqual(h.attempts, ['101'])
  assert.equal(h.snapshots.size, 1)
  assert.deepEqual(h.memory, [[7, 500n]])
  await h.pollAgain()
  assert.equal(h.checkpoint(), '101')
  assert.deepEqual(h.attempts, ['101', '101'])
  assert.deepEqual(h.ranges, [[101, 101], [101, 101]])
  assert.deepEqual(h.reported, ['mock Redis write failure'])
  assert.equal(h.snapshots.size, 1)
  assert.deepEqual(h.memory, [[7, 500n]])
  await h.pollAgain()
  assert.equal(h.attempts.length, 2)
  assert.equal(h.ranges.length, 2)
})

test('a failed deposit write still holds the checkpoint until the deposit succeeds', async t => {
  const h = setup({ failDeposit: true })
  t.after(() => h.service.stop())
  await h.service.started
  await flush()
  assert.equal(h.checkpoint(), '100')
  assert.deepEqual(h.attempts, [])
  assert.equal(h.snapshots.size, 0)
  assert.deepEqual(h.memory, [])
  await h.pollAgain()
  assert.equal(h.checkpoint(), '101')
  assert.deepEqual(h.attempts, ['101'])
  assert.equal(h.snapshots.size, 1)
  assert.deepEqual(h.memory, [[7, 500n]])
})
