const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const source = stripTypeScriptTypes(readFileSync(require('node:path').join(process.env.CAW_TEST_ROOT ?? require('node:path').resolve(__dirname, '../../..'), 'client/src/services/StakeLedger/dailyReconciler.ts'), 'utf8'))
  .replace(/^import (\{[^}]+\}) from '([^']+)'$/gm, (_, bindings, id) =>
    'const ' + bindings + ' = require(' + JSON.stringify(id) + ')')
  .replace('export async function runDailyReconciliation', 'async function runDailyReconciliation')

function setup({ firstFailures = 0, noExistingRow = false } = {}) {
  const reads = []
  const snapshots = []
  const updates = []
  const warnings = []
  const prisma = {
    cawOwnershipSnapshot: { async findMany() { return [{ tokenId: 1 }, { tokenId: 2 }] } },
    cawOwnershipCurrent: {
      async findUnique({ where: { tokenId } }) {
        reads.push(tokenId)
        if (tokenId === 1 && firstFailures > 0) {
          firstFailures--
          throw new Error('mock database read failure')
        }
        return noExistingRow && tokenId === 1 ? null : { ownership: '100' }
      },
    },
    stakeLedgerState: { async findFirst() { return { multiplier: '1000000000000000000' } } },
    async $transaction(run) {
      return run({
        cawOwnershipSnapshot: { async create({ data }) { snapshots.push(data) } },
        cawOwnershipCurrent: { async upsert({ where, update }) { updates.push([where.tokenId, update.ownership]) } },
      })
    },
  }
  const dependencies = {
    '../../prismaClient': { prisma },
    './cawProfileLedger': { getCawProfileLedger: () => ({ async cawOwnership() { return 100n } }) },
  }
  const run = vm.runInNewContext(source + '\nrunDailyReconciliation', {
    require(id) {
      assert.ok(Object.hasOwn(dependencies, id), 'unexpected import: ' + id)
      return dependencies[id]
    },
    console: { log() {}, warn(...args) { warnings.push(args) }, error() {} },
  })
  return { run, reads, snapshots, updates, warnings }
}

test('one DB read failure recovers for the same user and then checks the next user', async () => {
  const h = setup({ firstFailures: 1 })
  const result = await h.run()
  assert.deepEqual(h.reads, [1, 1, 2])
  assert.equal(result.checked, 2)
  assert.equal(result.matched, 2)
  assert.equal(result.depositsDiscovered, 0)
  assert.deepEqual(h.snapshots, [])
  assert.deepEqual(h.updates, [])
})

test('two DB read failures skip that user without recording a deposit and check the next user', async () => {
  const h = setup({ firstFailures: 2 })
  const result = await h.run()
  assert.deepEqual(h.reads, [1, 1, 2])
  assert.equal(result.checked, 2)
  assert.equal(result.matched, 1)
  assert.equal(result.depositsDiscovered, 0)
  assert.deepEqual(h.snapshots, [])
  assert.deepEqual(h.updates, [])
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0][0], /tokenId=1/)
})

test('a successful DB read with no row preserves existing deposit handling', async () => {
  const h = setup({ noExistingRow: true })
  const result = await h.run()
  assert.deepEqual(h.reads, [1, 2])
  assert.equal(result.matched, 1)
  assert.equal(result.depositsDiscovered, 1)
  assert.equal(h.snapshots.length, 1)
  assert.equal(h.snapshots[0].reason, 'DEPOSIT')
  assert.deepEqual(h.updates, [[1, '100']])
})
