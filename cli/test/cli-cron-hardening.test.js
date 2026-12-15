import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  PM2_APP_NAME_RE,
  extractSafePm2AppName,
  detectAppName,
  assertSafeUsername,
} from '../src/steps/update.js'
import { buildStakeLedgerCronWrapper } from '../src/steps/install.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

test('extractSafePm2AppName accepts safe names and rejects shell injection payloads', () => {
  assert.equal(
    extractSafePm2AppName('module.exports = { apps: [{ "name": "caw-server-test1.caw.social" }] }'),
    'caw-server-test1.caw.social',
  )
  assert.equal(
    extractSafePm2AppName('{ "name": "caw-server-prod_01" }'),
    'caw-server-prod_01',
  )
  assert.equal(PM2_APP_NAME_RE.test('caw-server-test1.caw.social'), true)

  // Injection payloads & malformed inputs must return null
  const poisoned = [
    '{ "name": "caw-server-foo; id" }',
    '{ "name": "caw-server-$(id)" }',
    '{ "name": "caw-server-`id`" }',
    '{ "name": "caw-server-foo bar" }',
    '{ "name": "caw-server-foo\nid" }',
    '{ "name": "other-app" }',
  ]
  for (const content of poisoned) {
    assert.equal(extractSafePm2AppName(content), null, `expected null for: ${content}`)
  }
  assert.equal(extractSafePm2AppName(null), null)
  assert.equal(extractSafePm2AppName(undefined), null)
  assert.equal(extractSafePm2AppName(12345), null)
})

test('detectAppName returns null for tampered ecosystem.config.cjs and app name for valid config', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caw-detect-app-'))
  try {
    const ecoPath = path.join(tmpDir, 'ecosystem.config.cjs')

    // Tampered config with shell injection
    fs.writeFileSync(ecoPath, 'module.exports = { apps: [{ "name": "caw-server-x; touch /tmp/pwn" }] }\n')
    assert.equal(detectAppName(tmpDir), null)

    // Valid config
    fs.writeFileSync(ecoPath, 'module.exports = { apps: [{ "name": "caw-server-valid_01.example" }] }\n')
    assert.equal(detectAppName(tmpDir), 'caw-server-valid_01.example')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('buildStakeLedgerCronWrapper isolates logs under /var/log/caw when treeOwner is set', () => {
  const script = buildStakeLedgerCronWrapper({
    installDir: '/var/www/cawnest.com',
    treeOwner: 'caw',
    pm2Name: 'caw-server-cawnest.com',
    runuserBin: '/usr/sbin/runuser',
    slug: 'var-www-cawnest-com',
    tag: 'deadbeef',
  })

  assert.match(script, /LOG_DIR='\/var\/log\/caw'/)
  assert.match(script, /LOG="\$LOG_DIR\/reseed-stake-ledger-var-www-cawnest-com-deadbeef\.log"/)
  assert.doesNotMatch(script, /\/var\/www\/cawnest\.com\/logs/)
  assert.match(script, /'\/usr\/sbin\/runuser' -u 'caw' -- \/usr\/bin\/env npx tsx scripts\/seed-stake-ledger\.ts/)
  assert.match(script, /\/usr\/bin\/pm2 restart 'caw-server-cawnest\.com'/)
})

test('buildStakeLedgerCronWrapper uses quoted installDir/logs when treeOwner is null', () => {
  const script = buildStakeLedgerCronWrapper({
    installDir: '/opt/my caw/$(id)/node',
    treeOwner: null,
    pm2Name: 'all',
    runuserBin: '/usr/sbin/runuser',
    slug: 'opt-my-caw-id-node',
    tag: '12345678',
  })

  assert.match(script, /cd '\/opt\/my caw\/\$\(id\)\/node\/client'/)
  assert.match(script, /LOG_DIR='\/opt\/my caw\/\$\(id\)\/node\/logs'/)
  assert.match(script, /LOG="\$LOG_DIR\/reseed-stake-ledger\.log"/)
  assert.match(script, /\/usr\/bin\/pm2 restart 'all'/)
  assert.doesNotMatch(script, /runuser/)
})

test('buildStakeLedgerCronWrapper escapes single quotes in installDir safely', () => {
  const script = buildStakeLedgerCronWrapper({
    installDir: "/var/www/o'reilly",
    treeOwner: 'caw',
    pm2Name: 'caw-server-test',
    runuserBin: '/usr/sbin/runuser',
    slug: 'var-www-o-reilly',
    tag: 'abcdef01',
  })

  assert.match(script, /cd '\/var\/www\/o'\\''reilly\/client'/)
})

test('buildStakeLedgerCronWrapper throws on unsafe pm2Name or unsafe treeOwner', () => {
  assert.throws(
    () =>
      buildStakeLedgerCronWrapper({
        installDir: '/var/www/caw',
        treeOwner: 'caw',
        pm2Name: 'caw-server-x; id',
        runuserBin: '/usr/sbin/runuser',
        slug: 'var-www-caw',
        tag: '11223344',
      }),
    /Unsafe pm2 app name/,
  )

  assert.throws(
    () =>
      buildStakeLedgerCronWrapper({
        installDir: '/var/www/caw',
        treeOwner: 'caw; id',
        pm2Name: 'all',
        runuserBin: '/usr/sbin/runuser',
        slug: 'var-www-caw',
        tag: '11223344',
      }),
  )

  assert.throws(
    () =>
      buildStakeLedgerCronWrapper({
        installDir: '/var/www/caw',
        treeOwner: 'caw',
        pm2Name: 'all',
        runuserBin: '/usr/sbin/runuser',
        slug: 'bad/slug;id',
        tag: '11223344',
      }),
    /Unsafe cron log slug/,
  )

  assert.throws(
    () =>
      buildStakeLedgerCronWrapper({
        installDir: '/var/www/caw',
        treeOwner: 'caw',
        pm2Name: 'all',
        runuserBin: '/usr/sbin/runuser',
        slug: 'var-www-caw',
        tag: 'NOTHEX!!',
      }),
    /Unsafe cron log tag/,
  )
})

test('generated StakeLedger cron wrappers pass bash -n syntax check', { skip: process.platform === 'win32' }, () => {
  const cases = [
    {
      installDir: '/var/www/cawnest.com',
      treeOwner: 'caw',
      pm2Name: 'caw-server-cawnest.com',
      runuserBin: '/usr/sbin/runuser',
      slug: 'var-www-cawnest-com',
      tag: 'deadbeef',
    },
    {
      installDir: '/var/www/caw',
      treeOwner: null,
      pm2Name: 'all',
      runuserBin: '/usr/sbin/runuser',
      slug: 'var-www-caw',
      tag: '12345678',
    },
    {
      installDir: "/opt/my caw/o'reilly/$(id)/node",
      treeOwner: 'caw',
      pm2Name: 'caw-server-edge_01',
      runuserBin: '/usr/sbin/runuser',
      slug: 'opt-my-caw-edge',
      tag: 'abcdef01',
    },
  ]

  for (const cfg of cases) {
    const wrapper = buildStakeLedgerCronWrapper(cfg)
    assert.match(wrapper, /if \[ -L "\$LOG" \]; then echo "Refusing symlink log: \$LOG" >&2; exit 1; fi/)
    const res = spawnSync('bash', ['-n'], { input: wrapper, encoding: 'utf8' })
    assert.equal(res.status, 0, `bash -n failed for ${cfg.installDir}: ${res.stderr}`)
  }
})

test('infrastructure.js passes node --check and assertSafeUsername rejects unsafe usernames', () => {
  const infraPath = path.resolve(__dirname, '../src/steps/infrastructure.js')
  execFileSync(process.execPath, ['--check', infraPath], { stdio: 'pipe' })

  assert.equal(assertSafeUsername('caw'), 'caw')
  assert.equal(assertSafeUsername('deploy_user-1'), 'deploy_user-1')
  for (const bad of ['caw; id', '$(whoami)', 'root user', '-flag', 'a`id`', '']) {
    assert.throws(() => assertSafeUsername(bad), `expected throw for username: ${JSON.stringify(bad)}`)
  }
})
