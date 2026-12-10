import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  validateMediaHost,
  validateFilebaseBucket,
  validateFilebasePrefix,
  validateNginxFilePath,
  renderConf,
  configureMediaNginx,
} from '../src/steps/mediaNginx.js'

const VALID_BASE = {
  mediaHost: 'media.caw.social',
  bucket: 'caw-media-bucket',
  prefix: 'caw.social',
  certPath: '/etc/ssl/caw.social/fullchain.pem',
  keyPath: '/etc/ssl/caw.social/caw.social.key',
  http2OnDirective: true,
}

test('renderConf outputs expected nginx config for valid inputs (http2OnDirective true/false and prefix variants)', () => {
  for (const prefix of ['', 'caw.social', 'org/node-1']) {
    const confHttp2On = renderConf({
      ...VALID_BASE,
      mediaHost: 'Media.CAW.Social',
      prefix,
      http2OnDirective: true,
    })
    assert.match(confHttp2On, /server_name media\.caw\.social;/)
    assert.match(confHttp2On, /listen 443 ssl;\n\s+listen \[::\]:443 ssl;\n\s+http2 on;/)
    assert.match(confHttp2On, /ssl_certificate\s+\/etc\/ssl\/caw\.social\/fullchain\.pem;/)
    assert.match(confHttp2On, /ssl_certificate_key\s+\/etc\/ssl\/caw\.social\/caw\.social\.key;/)
    const expectedUpstream = `https://caw-media-bucket.s3.filebase.io/${prefix ? `${prefix}/` : ''}`
    assert.ok(confHttp2On.includes(`proxy_pass ${expectedUpstream};`))
    assert.ok(confHttp2On.includes('proxy_set_header Host caw-media-bucket.s3.filebase.io;'))

    const confLegacyHttp2 = renderConf({
      ...VALID_BASE,
      prefix,
      http2OnDirective: false,
    })
    assert.match(confLegacyHttp2, /listen 443 ssl http2;\n\s+listen \[::\]:443 ssl http2;/)
    assert.ok(!confLegacyHttp2.includes('http2 on;'))
  }
})

test('validateFilebaseBucket and renderConf reject injection payloads and invalid bucket names', () => {
  const badBuckets = [
    'bucket; alias /etc/;',
    'bucket\nlocation / {}',
    'bucket with spaces',
    'bucket{evil}',
    'bucket/sub',
    'UpperCaseBucket',
    'bad..bucket',
    '192.168.5.4',
    'ab',
    '-leading-dash',
    'trailing-dash-',
    '',
  ]
  for (const bucket of badBuckets) {
    assert.throws(() => validateFilebaseBucket(bucket), /Invalid FILEBASE_BUCKET/, `expected reject for ${JSON.stringify(bucket)}`)
    assert.throws(() => renderConf({ ...VALID_BASE, bucket }), /Invalid FILEBASE_BUCKET/)
  }
})

test('validateFilebasePrefix and renderConf reject injection payloads and traversal segments', () => {
  assert.equal(validateFilebasePrefix(''), '')
  assert.equal(validateFilebasePrefix('caw.social'), 'caw.social')
  assert.equal(validateFilebasePrefix('org/node-1/v_2'), 'org/node-1/v_2')

  const badPrefixes = [
    'prefix; return 200 ok;',
    'prefix with spaces',
    'prefix\nlocation / {}',
    'a/../b',
    '..',
    '.',
    'a/./b',
    'prefix?foo=bar',
    'prefix#frag',
    'prefix$host',
    'prefix"quote',
    "prefix'quote",
    'prefix%20enc',
    'a//b',
    '/leading',
    'trailing/',
    'a'.repeat(257),
  ]
  for (const prefix of badPrefixes) {
    assert.throws(() => validateFilebasePrefix(prefix), /Invalid FILEBASE_KEY_PREFIX/, `expected reject for ${JSON.stringify(prefix)}`)
    assert.throws(() => renderConf({ ...VALID_BASE, prefix }), /Invalid FILEBASE_KEY_PREFIX/)
  }
})

test('validateMediaHost and renderConf reject IPv6, single-label, traversal, and injection payloads', () => {
  assert.equal(validateMediaHost('Media.CAW.Social'), 'media.caw.social')

  const badHosts = [
    '[::1]',
    'localhost',
    'media.caw.social/path',
    'media..caw.social',
    'media caw.social',
    'media.caw.social; return 200;',
    'media.caw.social\nserver {}',
    'media.caw.social{}',
    'a..b.com',
    '.a.com',
    'a.com.',
    '-a.com',
    'a-.com',
    '',
    `${'a'.repeat(64)}.caw.social`,
    `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(15)}.com`,
  ]
  for (const mediaHost of badHosts) {
    assert.throws(() => validateMediaHost(mediaHost), /Invalid media host/, `expected reject for ${JSON.stringify(mediaHost)}`)
    assert.throws(() => renderConf({ ...VALID_BASE, mediaHost }), /Invalid media host/)
  }
})

test('validateNginxFilePath and renderConf reject unsafe certPath and keyPath values', () => {
  const badPaths = [
    'etc/ssl/cert.pem',
    '/etc/ssl/../shadow',
    '/etc/ssl/cert.pem; return 200;',
    '/etc/ssl/cert.pem\nlocation / {}',
    '/etc/ssl/my cert.pem',
    '',
  ]
  for (const badPath of badPaths) {
    assert.throws(() => validateNginxFilePath(badPath), /Invalid nginx/, `expected reject for ${JSON.stringify(badPath)}`)
    assert.throws(() => renderConf({ ...VALID_BASE, certPath: badPath }), /Invalid nginx certPath/)
    assert.throws(() => renderConf({ ...VALID_BASE, keyPath: badPath }), /Invalid nginx keyPath/)
  }
})

test('configureMediaNginx returns { status: "invalid" } early for malicious .env values (without requiring root)', async () => {
  const cases = [
    {
      name: 'invalid FILEBASE_BUCKET',
      env: [
        'MEDIA_STORAGE_BACKEND=filebase',
        'FILEBASE_BUCKET=bucket; alias /etc/;',
        'MEDIA_PUBLIC_URL_BASE=https://media.caw.social',
      ].join('\n'),
      reasonRe: /Invalid FILEBASE_BUCKET/,
    },
    {
      name: 'invalid MEDIA_PUBLIC_URL_BASE (IPv6)',
      env: [
        'MEDIA_STORAGE_BACKEND=filebase',
        'FILEBASE_BUCKET=caw-media-bucket',
        'MEDIA_PUBLIC_URL_BASE=https://[::1]',
      ].join('\n'),
      reasonRe: /Invalid media host/,
    },
    {
      name: 'invalid MEDIA_PUBLIC_URL_BASE (single-label localhost)',
      env: [
        'MEDIA_STORAGE_BACKEND=filebase',
        'FILEBASE_BUCKET=caw-media-bucket',
        'MEDIA_PUBLIC_URL_BASE=https://localhost',
      ].join('\n'),
      reasonRe: /Invalid media host/,
    },
    {
      name: 'invalid FILEBASE_KEY_PREFIX',
      env: [
        'MEDIA_STORAGE_BACKEND=filebase',
        'FILEBASE_BUCKET=caw-media-bucket',
        'MEDIA_PUBLIC_URL_BASE=https://media.caw.social',
        'FILEBASE_KEY_PREFIX=evil; return 200 ok;',
      ].join('\n'),
      reasonRe: /Invalid FILEBASE_KEY_PREFIX/,
    },
    {
      name: 'invalid prefix derived from HOST_DOMAIN (IPv6)',
      env: [
        'MEDIA_STORAGE_BACKEND=filebase',
        'FILEBASE_BUCKET=caw-media-bucket',
        'MEDIA_PUBLIC_URL_BASE=https://media.caw.social',
        'HOST_DOMAIN=https://[::1]:4000',
      ].join('\n'),
      reasonRe: /Invalid FILEBASE_KEY_PREFIX/,
    },
  ]

  for (const tc of cases) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caw-media-nginx-test-'))
    const logs = []
    const origLog = console.log
    console.log = (...args) => {
      logs.push(args.map(String).join(' '))
    }
    try {
      const clientDir = path.join(tmpDir, 'client')
      fs.mkdirSync(clientDir, { recursive: true })
      fs.writeFileSync(path.join(clientDir, '.env'), tc.env, 'utf8')

      const res = await configureMediaNginx(tmpDir)
      assert.equal(res.status, 'invalid', `${tc.name}: expected status "invalid", got ${JSON.stringify(res)}`)
      assert.match(res.reason, tc.reasonRe, `${tc.name}: unexpected reason ${res.reason}`)
      assert.ok(logs.length >= 1, `${tc.name}: expected console.log warning output`)
      assert.match(logs.join('\n'), /Skipping media nginx setup due to invalid configuration/)
    } finally {
      console.log = origLog
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
})

test('configureMediaNginx returns { status: "incomplete" } when MEDIA_PUBLIC_URL_BASE is not a valid URL', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caw-media-nginx-test-'))
  try {
    const clientDir = path.join(tmpDir, 'client')
    fs.mkdirSync(clientDir, { recursive: true })
    fs.writeFileSync(
      path.join(clientDir, '.env'),
      [
        'MEDIA_STORAGE_BACKEND=filebase',
        'FILEBASE_BUCKET=caw-media-bucket',
        'MEDIA_PUBLIC_URL_BASE=not-a-url',
      ].join('\n'),
      'utf8'
    )

    const res = await configureMediaNginx(tmpDir)
    assert.equal(res.status, 'incomplete')
    assert.match(res.reason, /MEDIA_PUBLIC_URL_BASE is not a valid URL/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
