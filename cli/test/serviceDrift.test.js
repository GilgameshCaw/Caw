import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildServiceList } from '../src/steps/generate.js'
import { reportServiceDrift } from '../src/steps/serviceDrift.js'

const defaultRedisUrl = 'redis://127.0.0.1:6379'
const customRedisUrl = 'redis://test-user:fixture-secret@127.0.0.1:6379?db=3'

for (const redisUrl of [customRedisUrl, undefined]) {
  test(`doctor preserves the Redis URL when restoring ActionProcessor (${redisUrl ? 'custom' : 'default'})`, (t) => {
    const installDir = mkdtempSync(path.join(tmpdir(), 'caw-service-drift-'))
    try {
      const clientDir = path.join(installDir, 'client')
      mkdirSync(clientDir)
      const envLines = ['L1_CHAIN_ID=1', 'NETWORK_ID=1']
      if (redisUrl) envLines.push(`REDIS_URL="${redisUrl}"`)
      writeFileSync(path.join(clientDir, '.env'), envLines.join('\n') + '\n')

      const expected = buildServiceList('api-only', {
        network: 'mainnet', networkId: 1, apiPort: 4998, redisUrl,
      })
      const existing = expected.filter(entry => entry.service !== 'ActionProcessor')
      const configPath = path.join(clientDir, 'config.json')
      const initial = JSON.stringify(existing)
      writeFileSync(configPath, initial)

      const log = t.mock.method(console, 'log', () => {})
      const diagnostic = reportServiceDrift(installDir)
      assert.equal(diagnostic.nodeType, 'api-only')
      assert.deepEqual(diagnostic.missing.map(entry => entry.service), ['ActionProcessor'])
      assert.equal(readFileSync(configPath, 'utf8'), initial)

      assert.equal(reportServiceDrift(installDir, { fix: true }).fixed, true)
      const repaired = JSON.parse(readFileSync(configPath, 'utf8'))
      assert.deepEqual(repaired.slice(0, -1), existing)
      assert.equal(repaired.at(-1).config.redisUrl, redisUrl ?? defaultRedisUrl)
      assert.equal(reportServiceDrift(installDir, { fix: true }).fixed, false)
      assert.doesNotMatch(log.mock.calls.map(call => call.arguments.join(' ')).join('\n'), /fixture-secret/)
    } finally {
      rmSync(installDir, { recursive: true, force: true })
    }
  })
}
