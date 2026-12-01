import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildServiceList } from '../src/steps/generate.js'

const cli = fileURLToPath(new URL('../bin/caw.js', import.meta.url))

for (const checkInterval of [45000, undefined]) {
  test(`doctor restores Validator with a ${checkInterval ?? 30000} ms check interval`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'caw-validator-repair-'))
    try {
      const clientDir = path.join(dir, 'client')
      mkdirSync(clientDir)
      const env = ['NETWORK=testnet', 'NETWORK_ID=1', 'VALIDATOR_ID=17']
      if (checkInterval !== undefined) env.push(`VALIDATOR_CHECK_INTERVAL=${checkInterval}`)
      writeFileSync(path.join(clientDir, '.env'), env.join('\n') + '\n')

      const existing = buildServiceList('validator', { network: 'testnet', networkId: 1, validatorId: 17 })
        .filter(entry => entry.service !== 'Validator')
      const configPath = path.join(clientDir, 'config.json')
      writeFileSync(configPath, JSON.stringify(existing))

      execFileSync(process.execPath, [cli, 'doctor', '--fix', '--dir', dir])
      const repaired = JSON.parse(readFileSync(configPath, 'utf8'))
      assert.deepEqual(repaired.slice(0, -1), JSON.parse(JSON.stringify(existing)))
      assert.equal(repaired.at(-1).service, 'Validator')
      assert.equal(repaired.at(-1).config.validatorId, 17)
      assert.equal(repaired.at(-1).config.checkInterval, checkInterval ?? 30000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
