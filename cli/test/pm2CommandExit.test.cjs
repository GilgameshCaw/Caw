const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')

const cli = join(__dirname, '../bin/caw.js')
const commands = [
  { args: ['status'], pm2: ['list'] },
  { args: ['logs', 'caw-server'], pm2: ['logs', 'caw-server', '--lines', '50'] },
  { args: ['restart', 'caw-server'], pm2: ['restart', 'caw-server'] },
  { args: ['stop'], pm2: ['stop', 'all'] },
]

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'caw-pm2-command-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return {
    installPm2() {
      writeFileSync(join(dir, 'pm2'), ['#!/bin/sh', 'printf "%s\\n" "$@"', 'exit "$CAW_TEST_PM2_STATUS"', ''].join('\n'), { mode: 0o755 })
    },
    run(args, status) {
      return spawnSync(process.execPath, [cli, ...args], {
        env: { ...process.env, PATH: dir, CAW_TEST_PM2_STATUS: String(status) },
        encoding: 'utf8',
        timeout: 10000,
      })
    },
  }
}

test('operational commands forward PM2 arguments and the exit status', { skip: process.platform === 'win32' }, t => {
  const pm2 = fixture(t)
  pm2.installPm2()
  for (const command of commands) {
    for (const status of [0, 7]) {
      const result = pm2.run(command.args, status)
      assert.ifError(result.error)
      assert.equal(result.status, status, command.args.join(' '))
      assert.deepEqual(result.stdout.trim().split('\n'), command.pm2)
    }
  }
})

test('operational commands fail when PM2 cannot be launched', { skip: process.platform === 'win32' }, t => {
  const pm2 = fixture(t)
  for (const { args } of commands) {
    const result = pm2.run(args, 0)
    assert.ifError(result.error)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, /Failed/)
  }
})
