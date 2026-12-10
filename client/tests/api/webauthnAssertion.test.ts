import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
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
    assert.equal(validateWebAuthnAssertionBlob(sig, originsProd).ok, false)
    assert.equal(validateWebAuthnAssertionBlob(sig, originsUnset).ok, false)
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
