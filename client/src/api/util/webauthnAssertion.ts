import { createHash, timingSafeEqual } from 'node:crypto'
import type { Request } from 'express'
import { ethers } from 'ethers'

const EVEN_HEX_RE = /^0x([0-9a-fA-F]{2})+$/
const MAX_ASSERTION_BLOB_BYTES = 8192
const FLAG_UP = 0x01
const FLAG_UV = 0x04

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.origin
  } catch {
    return null
  }
}

function normalizeOriginOrHost(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return normalizeOrigin(trimmed)
  }
  return normalizeOrigin(`https://${trimmed}`)
}

/**
 * Resolve the set of allowed WebAuthn origins for this server.
 *
 * 1. Collects normalized origins from `env.PUBLIC_URL`, `env.HOST_DOMAIN`
 *    (falling back to `env.SHORTURL_DOMAIN` for backward compatibility only
 *    when `env.HOST_DOMAIN` is unset/empty; bare hostnames default to
 *    `https://`), and `env.ALLOWED_ORIGINS` (shared with the CORS originGate;
 *    comma-separated, `*` is strictly ignored).
 * 2. If ANY of those 4 env vars is set (non-empty), returns ONLY that
 *    configured set — never falling back to `Host` (fail-closed even if e.g.
 *    only `ALLOWED_ORIGINS=*` is set).
 * 3. When all 4 env vars are unset/empty, falls back to the request's
 *    same-host (`req.hostname` / `req.headers.host`) ONLY when
 *    `env.NODE_ENV === 'development' || env.NODE_ENV === 'test'`.
 *    In `production` or when `NODE_ENV` is unset, returns an empty Set
 *    (fail-closed).
 */
export function resolveAllowedWebAuthnOrigins(
  req: Pick<Request, 'hostname' | 'headers'>,
  env: NodeJS.ProcessEnv = process.env
): Set<string> {
  const configured = new Set<string>()

  const publicUrl = env.PUBLIC_URL?.trim()
  const hostDomain = env.HOST_DOMAIN?.trim()
  const shorturlDomain = hostDomain ? undefined : env.SHORTURL_DOMAIN?.trim()
  const allowedRaw = env.ALLOWED_ORIGINS?.trim()

  const hasExplicitOriginConfig = Boolean(
    publicUrl || hostDomain || shorturlDomain || allowedRaw
  )

  for (const candidate of [publicUrl, hostDomain, shorturlDomain]) {
    if (!candidate) continue
    const norm = normalizeOriginOrHost(candidate)
    if (norm) configured.add(norm)
  }

  if (allowedRaw) {
    for (const part of allowedRaw.split(',')) {
      const trimmed = part.trim()
      if (!trimmed || trimmed === '*') continue
      const norm = normalizeOrigin(trimmed)
      if (norm) configured.add(norm)
    }
  }

  const allowDevSameHostFallback =
    env.NODE_ENV === 'development' || env.NODE_ENV === 'test'
  if (hasExplicitOriginConfig || !allowDevSameHostFallback) {
    return configured
  }

  const fallback = new Set<string>()
  const rawHostHeader = Array.isArray(req.headers?.host)
    ? req.headers.host[0]
    : req.headers?.host
  const rawHost = rawHostHeader?.split(',')[0]?.trim().toLowerCase()
  const hostname = (req.hostname || rawHost?.split(':')[0] || '').trim().toLowerCase()

  if (hostname) {
    const httpsNorm = normalizeOrigin(`https://${hostname}`)
    const httpNorm = normalizeOrigin(`http://${hostname}`)
    if (httpsNorm) fallback.add(httpsNorm)
    if (httpNorm) fallback.add(httpNorm)
  }
  if (rawHost && rawHost !== hostname) {
    const httpsNorm = normalizeOrigin(`https://${rawHost}`)
    const httpNorm = normalizeOrigin(`http://${rawHost}`)
    if (httpsNorm) fallback.add(httpsNorm)
    if (httpNorm) fallback.add(httpNorm)
  }

  return fallback
}

export type WebAuthnAssertionValidationResult =
  | { ok: true; origin: string; rpId: string }
  | { ok: false; reason: string }

/**
 * Validate a SmartEOA ABI-encoded WebAuthn assertion blob:
 *   abi.encode(bytes authenticatorData, bytes clientDataJSON, bytes32 r, bytes32 s)
 *
 * Enforces server-side WebAuthn Level 2 checks that SmartEOA.isValidSignature
 * does not currently perform on-chain:
 *   - authenticatorData length >= 37 bytes
 *   - UP (0x01) and UV (0x04) flags set
 *   - clientDataJSON.type === 'webauthn.get'
 *   - clientDataJSON.origin in `allowedOrigins`
 *   - authenticatorData[0..31] === sha256(new URL(origin).hostname)
 */
export function validateWebAuthnAssertionBlob(
  sigHex: string,
  allowedOrigins: Set<string>
): WebAuthnAssertionValidationResult {
  if (
    typeof sigHex !== 'string' ||
    sigHex.length > 2 + MAX_ASSERTION_BLOB_BYTES * 2 ||
    !EVEN_HEX_RE.test(sigHex)
  ) {
    return { ok: false, reason: 'Malformed WebAuthn assertion blob' }
  }

  let authDataHex: string
  let clientDataHex: string
  try {
    const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
      ['bytes', 'bytes', 'bytes32', 'bytes32'],
      sigHex
    )
    authDataHex = decoded[0] as string
    clientDataHex = decoded[1] as string
  } catch {
    return { ok: false, reason: 'Malformed WebAuthn assertion blob' }
  }

  let authData: Uint8Array
  let clientDataBytes: Uint8Array
  try {
    authData = ethers.getBytes(authDataHex)
    clientDataBytes = ethers.getBytes(clientDataHex)
  } catch {
    return { ok: false, reason: 'Malformed WebAuthn assertion blob' }
  }

  if (authData.length < 37) {
    return { ok: false, reason: 'Malformed WebAuthn authenticatorData' }
  }

  const flags = authData[32]
  if ((flags & FLAG_UP) !== FLAG_UP || (flags & FLAG_UV) !== FLAG_UV) {
    return { ok: false, reason: 'WebAuthn UP/UV flags required' }
  }

  let clientData: any
  try {
    const jsonText = Buffer.from(clientDataBytes).toString('utf8')
    clientData = JSON.parse(jsonText)
  } catch {
    return { ok: false, reason: 'Malformed WebAuthn clientDataJSON' }
  }

  if (!clientData || typeof clientData !== 'object' || Array.isArray(clientData)) {
    return { ok: false, reason: 'Malformed WebAuthn clientDataJSON' }
  }

  if (clientData.type !== 'webauthn.get') {
    return { ok: false, reason: 'Invalid WebAuthn assertion type' }
  }

  if (clientData.crossOrigin !== undefined && clientData.crossOrigin !== false) {
    return { ok: false, reason: 'Cross-origin WebAuthn assertions are not allowed' }
  }

  if (allowedOrigins.size === 0) {
    console.warn(
      '[WebAuthn] Rejecting assertion: no trusted origins configured (set HOST_DOMAIN or PUBLIC_URL).'
    )
    return { ok: false, reason: 'WebAuthn trusted origins not configured' }
  }

  if (typeof clientData.origin !== 'string') {
    return { ok: false, reason: 'WebAuthn origin not allowed' }
  }

  const verifiedOrigin = normalizeOrigin(clientData.origin)
  if (!verifiedOrigin || !allowedOrigins.has(verifiedOrigin)) {
    return { ok: false, reason: 'WebAuthn origin not allowed' }
  }

  const rpId = new URL(verifiedOrigin).hostname.toLowerCase()
  const expectedRpIdHash = createHash('sha256').update(rpId, 'utf8').digest()
  const actualRpIdHash = Buffer.from(authData.subarray(0, 32))
  if (!timingSafeEqual(expectedRpIdHash, actualRpIdHash)) {
    return { ok: false, reason: 'WebAuthn rpIdHash mismatch' }
  }

  return { ok: true, origin: verifiedOrigin, rpId }
}
