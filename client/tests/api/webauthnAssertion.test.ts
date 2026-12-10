import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import Module from 'node:module'
import path from 'node:path'
import express from 'express'
import { ethers } from 'ethers'
import {
  resolveAllowedWebAuthnOrigins,
  validateWebAuthnAssertionBlob,
} from '../../src/api/util/webauthnAssertion'

const abiCoder = ethers.AbiCoder.defaultAbiCoder()

function buildAssertionBlob(opts: {
  rpId?: string
  flags?: number
  authDataOverride?: Uint8Array
  clientDataObj?: Record<string, unknown>
  clientDataRaw?: string
}): string {
  const rpId = opts.rpId ?? 'app.caw.social'
  const flags = opts.flags ?? 0x05 // UP (0x01) | UV (0x04)
  let authData: Uint8Array
  if (opts.authDataOverride) {
    authData = opts.authDataOverride
  } else {
    const buf = Buffer.alloc(37)
    createHash('sha256').update(rpId, 'utf8').digest().copy(buf, 0)
    buf[32] = flags
    authData = buf
  }

  const clientDataBytes = Buffer.from(
    opts.clientDataRaw ??
      JSON.stringify(
        opts.clientDataObj ?? {
          type: 'webauthn.get',
          challenge: 'dGVzdC1jaGFsbGVuZ2U',
          origin: 'https://app.caw.social',
        }
      ),
    'utf8'
  )

  return abiCoder.encode(
    ['bytes', 'bytes', 'bytes32', 'bytes32'],
    [authData, clientDataBytes, ethers.ZeroHash, ethers.ZeroHash]
  )
}

describe('webauthnAssertion server-side checks', () => {
  it('accepts a valid WebAuthn assertion blob under PUBLIC_URL and under same-host fallback', () => {
    const sig = buildAssertionBlob({
      rpId: 'app.caw.social',
      flags: 0x05,
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://app.caw.social',
      },
    })

    // 1) Configured PUBLIC_URL
    const configuredOrigins = resolveAllowedWebAuthnOrigins(
      { hostname: 'internal.local', headers: { host: 'internal.local' } },
      { PUBLIC_URL: 'https://app.caw.social/welcome' }
    )
    const r1 = validateWebAuthnAssertionBlob(sig, configuredOrigins)
    assert.deepEqual(r1, { ok: true, origin: 'https://app.caw.social', rpId: 'app.caw.social' })

    // 2) Same-host fallback in development/test when all 4 origin env vars are unset
    const fallbackOrigins = resolveAllowedWebAuthnOrigins(
      { hostname: 'app.caw.social', headers: { host: 'app.caw.social' } },
      { NODE_ENV: 'development' }
    )
    const r2 = validateWebAuthnAssertionBlob(sig, fallbackOrigins)
    assert.deepEqual(r2, { ok: true, origin: 'https://app.caw.social', rpId: 'app.caw.social' })
  })

  it('rejects clientData.type === webauthn.create', () => {
    const sig = buildAssertionBlob({
      clientDataObj: {
        type: 'webauthn.create',
        challenge: 'abc',
        origin: 'https://app.caw.social',
      },
    })
    const res = validateWebAuthnAssertionBlob(sig, new Set(['https://app.caw.social']))
    assert.equal(res.ok, false)
  })

  it('rejects missing UP (flags=0x04) and missing UV (flags=0x01)', () => {
    const allowed = new Set(['https://app.caw.social'])

    const noUp = buildAssertionBlob({ flags: 0x04 })
    const rNoUp = validateWebAuthnAssertionBlob(noUp, allowed)
    assert.equal(rNoUp.ok, false)

    const noUv = buildAssertionBlob({ flags: 0x01 })
    const rNoUv = validateWebAuthnAssertionBlob(noUv, allowed)
    assert.equal(rNoUv.ok, false)
  })

  it('rejects cross-origin assertions regardless of rpIdHash', () => {
    const allowed = new Set(['https://app.caw.social'])

    const crossOriginEvilRp = buildAssertionBlob({
      rpId: 'evil.example',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://evil.example',
      },
    })
    assert.equal(validateWebAuthnAssertionBlob(crossOriginEvilRp, allowed).ok, false)

    const crossOriginTargetRp = buildAssertionBlob({
      rpId: 'app.caw.social',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://evil.example',
      },
    })
    assert.equal(validateWebAuthnAssertionBlob(crossOriginTargetRp, allowed).ok, false)
  })

  it('ignores spoofed Host header when PUBLIC_URL is set and never treats ALLOWED_ORIGINS=* as wildcard', () => {
    const originsWithPublic = resolveAllowedWebAuthnOrigins(
      { hostname: 'evil.example', headers: { host: 'evil.example' } },
      { PUBLIC_URL: 'https://app.caw.social' }
    )
    assert.equal(originsWithPublic.has('https://app.caw.social'), true)
    assert.equal(originsWithPublic.has('https://evil.example'), false)

    const originsWithWildcard = resolveAllowedWebAuthnOrigins(
      { hostname: 'evil.example', headers: { host: 'evil.example' } },
      { ALLOWED_ORIGINS: '*' }
    )
    assert.equal(originsWithWildcard.size, 0)

    const sigEvil = buildAssertionBlob({
      rpId: 'evil.example',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://evil.example',
      },
    })
    assert.equal(validateWebAuthnAssertionBlob(sigEvil, originsWithPublic).ok, false)
    assert.equal(validateWebAuthnAssertionBlob(sigEvil, originsWithWildcard).ok, false)
  })

  it('uses HOST_DOMAIN over SHORTURL_DOMAIN, supports SHORTURL_DOMAIN fallback, and rejects spoofed Host', () => {
    // When both HOST_DOMAIN and SHORTURL_DOMAIN are set, only HOST_DOMAIN is allowed
    const originsBoth = resolveAllowedWebAuthnOrigins(
      { hostname: 'evil.example', headers: { host: 'evil.example' } },
      { HOST_DOMAIN: 'cawnest.com', SHORTURL_DOMAIN: 'https://s.cawnest.com/x' }
    )
    assert.equal(originsBoth.has('https://cawnest.com'), true)
    assert.equal(originsBoth.has('https://s.cawnest.com'), false)
    assert.equal(originsBoth.has('https://evil.example'), false)

    // When HOST_DOMAIN is unset, SHORTURL_DOMAIN is used for backward compatibility
    const originsShortOnly = resolveAllowedWebAuthnOrigins(
      { hostname: 'evil.example', headers: { host: 'evil.example' } },
      { SHORTURL_DOMAIN: 'https://s.cawnest.com/x' }
    )
    assert.equal(originsShortOnly.has('https://s.cawnest.com'), true)
    assert.equal(originsShortOnly.has('https://evil.example'), false)

    const validHostSig = buildAssertionBlob({
      rpId: 'cawnest.com',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://cawnest.com',
      },
    })
    assert.equal(validateWebAuthnAssertionBlob(validHostSig, originsBoth).ok, true)

    const shortDomainSig = buildAssertionBlob({
      rpId: 's.cawnest.com',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://s.cawnest.com',
      },
    })
    assert.equal(validateWebAuthnAssertionBlob(shortDomainSig, originsBoth).ok, false)
    assert.equal(validateWebAuthnAssertionBlob(shortDomainSig, originsShortOnly).ok, true)
  })

  it('fails closed in NODE_ENV=production or unset NODE_ENV when all 4 origin env vars are unset', () => {
    const originsProd = resolveAllowedWebAuthnOrigins(
      { hostname: 'app.caw.social', headers: { host: 'app.caw.social' } },
      { NODE_ENV: 'production' }
    )
    assert.equal(originsProd.size, 0)

    const originsUnset = resolveAllowedWebAuthnOrigins(
      { hostname: 'app.caw.social', headers: { host: 'app.caw.social' } },
      {}
    )
    assert.equal(originsUnset.size, 0)

    const sig = buildAssertionBlob({
      rpId: 'app.caw.social',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://app.caw.social',
      },
    })

    const warnings: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    try {
      const resProd = validateWebAuthnAssertionBlob(sig, originsProd)
      assert.equal(resProd.ok, false)
      if (!resProd.ok) {
        assert.equal(resProd.reason, 'WebAuthn trusted origins not configured')
      }

      const resUnset = validateWebAuthnAssertionBlob(sig, originsUnset)
      assert.equal(resUnset.ok, false)
      if (!resUnset.ok) {
        assert.equal(resUnset.reason, 'WebAuthn trusted origins not configured')
      }
    } finally {
      console.warn = origWarn
    }

    assert.equal(warnings.length, 2)
    for (const w of warnings) {
      assert.ok(w.includes('[WebAuthn]'), 'expected [WebAuthn] operational warning')
      assert.ok(!w.includes(sig), 'warning must not leak sigHex')
      assert.ok(!w.includes('clientDataJSON'), 'warning must not leak clientDataJSON')
      assert.ok(!w.includes('authenticatorData'), 'warning must not leak authenticatorData')
    }
  })

  it('rejects oversized sigHex (> 8 KiB) before ABI decoding', () => {
    const oversized = '0x' + 'aa'.repeat(8193)
    const res = validateWebAuthnAssertionBlob(oversized, new Set(['https://app.caw.social']))
    assert.equal(res.ok, false)
  })

  it('rejects clientData.crossOrigin !== false (e.g. true or truthy string)', () => {
    const sigTrue = buildAssertionBlob({
      rpId: 'app.caw.social',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://app.caw.social',
        crossOrigin: true,
      },
    })
    assert.equal(
      validateWebAuthnAssertionBlob(sigTrue, new Set(['https://app.caw.social'])).ok,
      false
    )

    const sigStr = buildAssertionBlob({
      rpId: 'app.caw.social',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://app.caw.social',
        crossOrigin: 'true',
      },
    })
    assert.equal(
      validateWebAuthnAssertionBlob(sigStr, new Set(['https://app.caw.social'])).ok,
      false
    )
  })

  it('rejects mismatched rpIdHash even when origin is allowed', () => {
    const sig = buildAssertionBlob({
      rpId: 'other.example',
      clientDataObj: {
        type: 'webauthn.get',
        challenge: 'abc',
        origin: 'https://app.caw.social',
      },
    })
    const res = validateWebAuthnAssertionBlob(sig, new Set(['https://app.caw.social']))
    assert.equal(res.ok, false)
  })

  it('returns ok: false without throwing on malformed ABI, short authData (<37B), or invalid JSON', () => {
    const allowed = new Set(['https://app.caw.social'])

    assert.equal(validateWebAuthnAssertionBlob('0xdeadbeef', allowed).ok, false)
    assert.equal(validateWebAuthnAssertionBlob('not-hex', allowed).ok, false)

    const shortAuth = buildAssertionBlob({ authDataOverride: Buffer.alloc(36, 0x05) })
    assert.equal(validateWebAuthnAssertionBlob(shortAuth, allowed).ok, false)

    const badJson = buildAssertionBlob({ clientDataRaw: '{not valid json' })
    assert.equal(validateWebAuthnAssertionBlob(badJson, allowed).ok, false)
  })

  it('wires validateWebAuthnAssertionBlob before consumePasskeyChallenge in auth.ts and wallet-blob.ts', () => {
    const authSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/api/routes/auth.ts'),
      'utf8'
    )
    const authValidateIdx = authSrc.indexOf('validateWebAuthnAssertionBlob(')
    const authConsumeIdx = authSrc.indexOf('await consumePasskeyChallenge(')
    assert.ok(authValidateIdx > 0, 'auth.ts should call validateWebAuthnAssertionBlob')
    assert.ok(
      authConsumeIdx > authValidateIdx,
      'auth.ts must validate WebAuthn assertion before consumePasskeyChallenge'
    )

    const blobSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/api/routes/wallet-blob.ts'),
      'utf8'
    )
    const validateMatches = [...blobSrc.matchAll(/validateWebAuthnAssertionBlob\(/g)].map(
      (m) => m.index!
    )
    const consumeMatches = [...blobSrc.matchAll(/await consumePasskeyChallenge\(/g)].map(
      (m) => m.index!
    )
    assert.equal(validateMatches.length, 2, 'wallet-blob.ts should have 2 validate calls')
    assert.equal(consumeMatches.length, 2, 'wallet-blob.ts should have 2 consumePasskeyChallenge calls')
    assert.ok(validateMatches[0] < consumeMatches[0], 'POST /prf must validate before consume')
    assert.ok(validateMatches[1] < consumeMatches[1], 'POST /retrieve must validate before consume')
  })
})

describe('webauthnAssertion Express route runtime regression', () => {
  const TEST_OWNER_ADDR = '0x1111111111111111111111111111111111111111'
  const TEST_TOKEN_ID = 42
  const TEST_CHALLENGE = '0x' + 'ab'.repeat(32)
  const TEST_PRF_BLOB = JSON.stringify({
    version: 2,
    kdf: 'prf',
    ciphertext: 'deadbeef',
  })

  const counters = {
    consumePasskeyChallenge: 0,
    verifyPasskeyAssertionOnChain: 0,
    createSession: 0,
    addAuthorization: 0,
    walletBlobUpdate: 0,
    walletBlobFindUnique: 0,
  }

  function resetCounters() {
    counters.consumePasskeyChallenge = 0
    counters.verifyPasskeyAssertionOnChain = 0
    counters.createSession = 0
    counters.addAuthorization = 0
    counters.walletBlobUpdate = 0
    counters.walletBlobFindUnique = 0
  }

  let server: http.Server | null = null
  let baseUrl = ''
  let origLoad: any = null
  let reqSeq = 0
  const savedEnv: Record<string, string | undefined> = {}
  const ENV_KEYS = ['PUBLIC_URL', 'HOST_DOMAIN', 'SHORTURL_DOMAIN', 'ALLOWED_ORIGINS', 'NODE_ENV'] as const

  function saveEnv() {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  }

  function restoreEnv() {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  }

  function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>) {
    for (const k of ENV_KEYS) {
      delete process.env[k]
    }
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) process.env[k] = v
    }
  }

  async function postJson(
    routePath: string,
    body: Record<string, unknown>,
    hostHeader = 'app.caw.social'
  ): Promise<{ status: number; body: any }> {
    reqSeq += 1
    const res = await fetch(`${baseUrl}${routePath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: hostHeader,
        'x-forwarded-for': `10.0.${Math.floor(reqSeq / 250)}.${(reqSeq % 250) + 1}`,
      },
      body: JSON.stringify(body),
    })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, body: json }
  }

  const loadedRoutePaths: string[] = []

  before(async () => {
    saveEnv()

    const mockPrisma = {
      prisma: {
        user: {
          findUnique: async () => ({ address: TEST_OWNER_ADDR, tokenId: TEST_TOKEN_ID }),
          findFirst: async () => ({ address: TEST_OWNER_ADDR, tokenId: TEST_TOKEN_ID }),
          findMany: async () => [{ tokenId: TEST_TOKEN_ID }],
        },
        walletBlob: {
          update: async () => {
            counters.walletBlobUpdate += 1
            return { address: TEST_OWNER_ADDR.toLowerCase() }
          },
          findUnique: async () => {
            counters.walletBlobFindUnique += 1
            return {
              address: TEST_OWNER_ADDR.toLowerCase(),
              blob: '{"ciphertext":"abc"}',
              prfBlob: null,
              sessionPrfBlob: null,
            }
          },
        },
      },
    }

    const mockPasskeyVerify = {
      issuePasskeyChallenge: async () => TEST_CHALLENGE,
      consumePasskeyChallenge: async () => {
        counters.consumePasskeyChallenge += 1
        return true
      },
      verifyPasskeyAssertionOnChain: async () => {
        counters.verifyPasskeyAssertionOnChain += 1
        return true
      },
    }

    const mockSessionStore = {
      createSession: async () => {
        counters.createSession += 1
        return {
          token: 'test-session-token',
          session: {
            authorizedTokenIds: [],
            authorizedAddresses: [],
            expiresAt: Date.now() + 60_000,
          },
        }
      },
      getSession: async () => null,
      addAuthorization: async () => {
        counters.addAuthorization += 1
        return {
          authorizedTokenIds: [TEST_TOKEN_ID],
          authorizedAddresses: [TEST_OWNER_ADDR.toLowerCase()],
          expiresAt: Date.now() + 60_000,
        }
      },
      deleteSession: async () => {},
      consumeAuthSignatureOnce: async () => true,
    }

    const mockDmService = {
      default: {
        registerIdentity: async () => {},
      },
    }

    const mockResendMailer = {
      sendRecoveryBackupEmail: async () => ({ sent: false, usedFallback: false }),
      isMailerConfigured: () => false,
      isUsingSendmailFallback: () => false,
    }

    class MockRedis {
      on() { return this }
      disconnect() {}
      quit() { return Promise.resolve('OK') }
    }

    const mod = Module as any
    origLoad = mod._load
    mod._load = function patchedLoad(request: string, parent: any, isMain: boolean) {
      if (request === 'ioredis') return MockRedis
      if (request.endsWith('/prismaClient') || request === '../../prismaClient') return mockPrisma
      if (request.endsWith('/passkeyVerify') || request === '../util/passkeyVerify') return mockPasskeyVerify
      if (request.endsWith('/sessionStore') || request === '../sessionStore') return mockSessionStore
      if (request.endsWith('/DmService') || request === '../../services/DmService') return mockDmService
      if (request.endsWith('/resendMailer') || request === '../util/resendMailer') return mockResendMailer
      return origLoad.call(this, request, parent, isMain)
    }

    const authRoutePath = require.resolve('../../src/api/routes/auth')
    const walletBlobRoutePath = require.resolve('../../src/api/routes/wallet-blob')
    loadedRoutePaths.push(authRoutePath, walletBlobRoutePath)
    delete require.cache[authRoutePath]
    delete require.cache[walletBlobRoutePath]

    const authRouter = require(authRoutePath).default
    const walletBlobRouter = require(walletBlobRoutePath).default

    const app = express()
    app.set('trust proxy', 1)
    app.use(express.json())
    app.use('/api/auth', authRouter)
    app.use('/api/wallet', walletBlobRouter)

    server = http.createServer(app)
    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server')
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  after(async () => {
    if (origLoad) {
      ;(Module as any)._load = origLoad
      origLoad = null
    }
    for (const p of loadedRoutePaths) {
      delete require.cache[p]
    }
    restoreEnv()
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()))
      })
      server = null
    }
  })

  beforeEach(() => {
    resetCounters()
    setEnv({ PUBLIC_URL: 'https://app.caw.social', NODE_ENV: 'production' })
  })

  const routes: Array<{
    name: string
    path: string
    makeBody: (signature: string) => Record<string, unknown>
  }> = [
    {
      name: 'POST /api/auth/verify-passkey',
      path: '/api/auth/verify-passkey',
      makeBody: (signature) => ({
        tokenId: TEST_TOKEN_ID,
        challenge: TEST_CHALLENGE,
        signature,
      }),
    },
    {
      name: 'POST /api/wallet/blob/prf',
      path: '/api/wallet/blob/prf',
      makeBody: (signature) => ({
        address: TEST_OWNER_ADDR,
        prfBlob: TEST_PRF_BLOB,
        challenge: TEST_CHALLENGE,
        signature,
      }),
    },
    {
      name: 'POST /api/wallet/blob/retrieve',
      path: '/api/wallet/blob/retrieve',
      makeBody: (signature) => ({
        address: TEST_OWNER_ADDR,
        challenge: TEST_CHALLENGE,
        signature,
      }),
    },
  ]

  const validSig = buildAssertionBlob({
    rpId: 'app.caw.social',
    flags: 0x05,
    clientDataObj: {
      type: 'webauthn.get',
      challenge: 'abc',
      origin: 'https://app.caw.social',
    },
  })

  const invalidCases: Array<{
    label: string
    sig: string
    envOverride?: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>
  }> = [
    {
      label: 'origin mismatch',
      sig: buildAssertionBlob({
        rpId: 'evil.example',
        clientDataObj: {
          type: 'webauthn.get',
          challenge: 'abc',
          origin: 'https://evil.example',
        },
      }),
    },
    {
      label: 'missing UV flag',
      sig: buildAssertionBlob({
        rpId: 'app.caw.social',
        flags: 0x01,
        clientDataObj: {
          type: 'webauthn.get',
          challenge: 'abc',
          origin: 'https://app.caw.social',
        },
      }),
    },
    {
      label: 'webauthn.create type',
      sig: buildAssertionBlob({
        rpId: 'app.caw.social',
        clientDataObj: {
          type: 'webauthn.create',
          challenge: 'abc',
          origin: 'https://app.caw.social',
        },
      }),
    },
    {
      label: 'crossOrigin: true',
      sig: buildAssertionBlob({
        rpId: 'app.caw.social',
        clientDataObj: {
          type: 'webauthn.get',
          challenge: 'abc',
          origin: 'https://app.caw.social',
          crossOrigin: true,
        },
      }),
    },
    {
      label: 'rpIdHash mismatch',
      sig: buildAssertionBlob({
        rpId: 'other.example',
        clientDataObj: {
          type: 'webauthn.get',
          challenge: 'abc',
          origin: 'https://app.caw.social',
        },
      }),
    },
    {
      label: 'NODE_ENV=production zero-config fail-closed',
      sig: validSig,
      envOverride: { NODE_ENV: 'production' },
    },
  ]

  for (const route of routes) {
    it(`${route.name} rejects invalid assertions with 400 and 0 downstream calls`, async () => {
      const origWarn = console.warn
      console.warn = () => {}
      try {
        for (const tc of invalidCases) {
          resetCounters()
          if (tc.envOverride) {
            setEnv(tc.envOverride)
          } else {
            setEnv({ PUBLIC_URL: 'https://app.caw.social', NODE_ENV: 'production' })
          }

          const res = await postJson(route.path, route.makeBody(tc.sig))
          assert.equal(res.status, 400, `${route.name} [${tc.label}] should return 400, got ${res.status}`)
          assert.equal(counters.consumePasskeyChallenge, 0, `${route.name} [${tc.label}] consumePasskeyChallenge`)
          assert.equal(counters.verifyPasskeyAssertionOnChain, 0, `${route.name} [${tc.label}] verifyPasskeyAssertionOnChain`)
          assert.equal(counters.createSession, 0, `${route.name} [${tc.label}] createSession`)
          assert.equal(counters.addAuthorization, 0, `${route.name} [${tc.label}] addAuthorization`)
          assert.equal(counters.walletBlobUpdate, 0, `${route.name} [${tc.label}] walletBlob.update`)
          assert.equal(counters.walletBlobFindUnique, 0, `${route.name} [${tc.label}] walletBlob.findUnique`)
        }
      } finally {
        console.warn = origWarn
      }
    })

    it(`${route.name} passes valid assertion and invokes consumePasskeyChallenge and verifyPasskeyAssertionOnChain once`, async () => {
      const res = await postJson(route.path, route.makeBody(validSig))
      assert.equal(res.status, 200, `${route.name} valid assertion should return 200, got ${res.status}: ${JSON.stringify(res.body)}`)
      assert.equal(counters.consumePasskeyChallenge, 1, `${route.name} consumePasskeyChallenge should be called once`)
      assert.equal(counters.verifyPasskeyAssertionOnChain, 1, `${route.name} verifyPasskeyAssertionOnChain should be called once`)
    })
  }
})
