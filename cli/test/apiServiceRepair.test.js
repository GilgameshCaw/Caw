import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildServiceList } from '../src/steps/generate.js'

const cli = fileURLToPath(new URL('../bin/caw.js', import.meta.url))
const scenarios = [
  ['custom port and public domain', ['PORT=4998', 'HOST_DOMAIN=https://node.example.test'], {
    port: 4998,
    allowedOrigins: ['https://node.example.test', 'http://localhost:5274'],
    shortUrlDomain: 'https://node.example.test',
  }],
  ['short URL domain fallback', ['SHORTURL_DOMAIN=http://short.example.test'], {
    port: 4000,
    allowedOrigins: ['https://short.example.test', 'http://localhost:5274'],
    shortUrlDomain: 'https://short.example.test',
  }],
  ['default port and origins', [], {
    port: 4000,
    allowedOrigins: ['http://localhost:5274', 'http://localhost:5174'],
  }],
]

for (const [label, env, expected] of scenarios) {
  test(`doctor restores Api with the same ${label} as regen-config`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'caw-api-repair-'))
    try {
      const client = path.join(dir, 'client')
      mkdirSync(client)
      writeFileSync(path.join(client, '.env'), ['NETWORK=testnet', 'NETWORK_ID=1', ...env].join('\n') + '\n')
      const configPath = path.join(client, 'config.json')
      const existing = buildServiceList('api-only', { network: 'testnet', networkId: 1 })
        .filter(entry => entry.service !== 'Api')
      const initial = JSON.stringify(existing)
      const repair = (...args) => {
        writeFileSync(configPath, initial)
        execFileSync(process.execPath, [cli, ...args, '--dir', dir])
        const repaired = JSON.parse(readFileSync(configPath, 'utf8'))
        assert.deepEqual(repaired.slice(0, -1), JSON.parse(initial))
        assert.equal(repaired.at(-1).service, 'Api')
        return repaired.at(-1).config
      }

      const regenerated = repair('regen-config', '--node-type', 'api-only')
      assert.deepEqual(regenerated, expected)
      assert.deepEqual(repair('doctor', '--fix'), regenerated)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
