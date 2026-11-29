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

function setup() {
  const calls = []
  const handlers = new Map()
  const timeouts = []
  let release
  const held = new Promise(resolve => { release = resolve })
  const fakeProcess = {
    on(name, handler) { handlers.set(name, handler) },
    exit(code) { calls.push('exit:' + code) },
  }
  const run = vm.runInNewContext(source + '\nrunServices', {
    require(id) {
      if (id === 'node:process') return fakeProcess
      if (id === './Service') return {}
      if (id === './prismaClient') return { async shutdownPrisma() {} }
      if (id === 'zod') return { z: new Proxy({}, { get: () => () => ({}) }) }
      if (id === './tools/delay') return () => new Promise(() => {})
      if (id === './services/ActionProcessor') return {
        actionProcessorService: {
          name: 'action', validateConfig: () => [],
          start: () => ({
            started: Promise.resolve(),
            async stop() { calls.push('stop'); await held; calls.push('stopped') },
          }),
        },
      }
      if (id.startsWith('./services/')) return new Proxy({}, { get: () => ({ name: id }) })
      assert.fail('unexpected import: ' + id)
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout(_callback, ms) { timeouts.push(ms); return { unref() {} } },
  })
  run([{ service: 'action' }])
  return { calls, handlers, timeouts, release }
}

for (const name of ['SIGTERM', 'SIGINT']) {
  test(name + ' waits for service cleanup before exiting', async () => {
    const h = setup()
    await flush()
    assert.ok(h.handlers.has(name), 'missing shutdown handler')
    const shutdown = h.handlers.get(name)()
    await flush()
    assert.deepEqual(h.calls, ['stop'])
    assert.deepEqual(h.timeouts, [10_000])
    h.release()
    await shutdown
    assert.deepEqual(h.calls, ['stop', 'stopped', 'exit:0'])
  })
}

test('a second signal forces exit without starting duplicate cleanup', async () => {
  const h = setup()
  await flush()
  assert.ok(h.handlers.has('SIGTERM'))
  const shutdown = h.handlers.get('SIGTERM')()
  await h.handlers.get('SIGINT')()
  assert.deepEqual(h.calls, ['stop', 'exit:1'])
  assert.deepEqual(h.timeouts, [10_000])
  h.release()
  await shutdown
  assert.equal(h.calls.filter(call => call === 'stop').length, 1)
})
