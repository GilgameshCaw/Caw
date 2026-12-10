import rateLimit from 'express-rate-limit'

/**
 * Upper bound on ERC-1271 signature blob size (bytes) accepted before hitting
 * L1 RPC `isValidSignature`. WebAuthn ABI-encoded blobs are typically 400-800B;
 * 4 KiB leaves generous headroom while blocking megabyte calldata DoS payloads.
 */
export const MAX_ERC1271_SIG_BYTES = 4096

const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})+$/

/**
 * Strictly validate that `sig` is a non-empty, even-length 0x-prefixed hex
 * string whose decoded byte length does not exceed `MAX_ERC1271_SIG_BYTES`.
 */
export function isValidErc1271SigBlob(sig: unknown): sig is `0x${string}` {
  if (typeof sig !== 'string') return false
  if (sig.length > 2 + MAX_ERC1271_SIG_BYTES * 2) return false
  return HEX_BYTES_RE.test(sig)
}

/**
 * IP-based rate limiter for unauthenticated POST /api/sessions calls to cap
 * L1 ERC-1271 eth_call fan-out from forged signature floods.
 */
export function createSessionPostRateLimiter(
  max = 15,
  windowMs = 5 * 60 * 1000
) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many session registration attempts. Try again shortly.' },
  })
}
