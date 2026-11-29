const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const source = stripTypeScriptTypes(readFileSync(require('node:path').join(process.env.CAW_TEST_ROOT ?? require('node:path').resolve(__dirname, '../../..'), 'client/src/runServices.ts'), 'utf8'))
  .replace(/^import (\{[^}]+\}|\w+) from '([^']+)';?$/gm, (_, names, id) =>
    'const ' + names + ' = require(' + JSON.stringify(id) + ');')
  .replace(/^export \{RunServicesConfig\};$/gm, '')
  .replace('export default function runServices', 'function runServices')
const flush = () => new Promise(resolve => setImmediate(resolve))

for (const fails of [false, true]) {
  test(`SIGINT drains all services then closes Prisma (${fails ? 'one stop rejects' : 'normal stop'})`, async () => {
    const calls = []
    let signal
    let release
    let finishDisconnect
    const held = new Promise(resolve => { release = resolve })
    const disconnect = new Promise(resolve => { finishDisconnect = resolve })
    const service = (name, stop) => ({
      name, validateConfig: () => [],
      start: () => ({ started: Promise.resolve(), stop }),
    })
    const fakeProcess = {
      on(name, handler) { assert.equal(name, 'SIGINT'); signal = handler },
      exit(code) { calls.push('exit:' + code) },
    }
    const run = vm.runInNewContext(source + '\nrunServices', {
      require(id) {
        if (id === 'node:process') return fakeProcess
        if (id === './Service') return {}
        if (id === 'zod') return { z: new Proxy({}, { get: () => () => ({}) }) }
        if (id === './tools/delay') return () => new Promise(() => {})
        if (id === './prismaClient') return {
          async shutdownPrisma() {
            calls.push('prisma-start')
            await disconnect
            calls.push('prisma-end')
          },
        }
        if (id === './services/ActionProcessor') return {
          actionProcessorService: service('action', async () => {
            calls.push('action-stop')
            await held
            calls.push('action-done')
          }),
        }
        if (id === './services/DepositWatcher') return {
          depositWatcherService: service('deposit', async () => {
            calls.push('deposit-stop')
            if (fails) throw new Error('mock stop failure')
          }),
        }
        if (id.startsWith('./services/')) return new Proxy({}, { get: () => ({ name: id }) })
        assert.fail('unexpected import: ' + id)
      },
      console: { log() {}, warn() {}, error() {} },
      setTimeout(_callback, ms) { assert.equal(ms, 10_000); return { unref() {} } },
    })
    run([{ service: 'action' }, { service: 'deposit' }])
    await flush()
    const stopped = Promise.allSettled([signal()])
    await flush()
    const duringService = [...calls]
    release()
    await flush()
    const duringDisconnect = [...calls]
    finishDisconnect()
    assert.equal((await stopped)[0].status, 'fulfilled')
    assert.deepEqual(duringService, ['action-stop', 'deposit-stop'])
    assert.deepEqual(duringDisconnect, [...duringService, 'action-done', 'prisma-start'])
    assert.deepEqual(calls, [...duringDisconnect, 'prisma-end', fails ? 'exit:1' : 'exit:0'])
  })
}
