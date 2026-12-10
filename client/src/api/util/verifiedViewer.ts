import type { Request } from 'express'
import { extractSession } from '../middleware/auth'

const POSITIVE_INT_RE = /^[1-9]\d*$/

/**
 * Resolve the viewer's tokenId from the `x-user-id` header ONLY when backed by
 * a valid authenticated session that authorizes that tokenId.
 *
 * Returns `undefined` (without throwing or rejecting the request) for missing,
 * malformed, unauthenticated, or unauthorized tokenIds so public search keeps
 * working without leaking another user's private blocklist.
 */
export async function resolveVerifiedViewerTokenId(
  req: Request,
  loadSession: (req: Request) => Promise<void> = extractSession
): Promise<number | undefined> {
  const raw = req.header('x-user-id')?.trim()
  if (!raw || !POSITIVE_INT_RE.test(raw)) {
    return undefined
  }
  const tokenId = Number(raw)
  if (!Number.isSafeInteger(tokenId)) {
    return undefined
  }

  if (req.sessionData === undefined) {
    try {
      await loadSession(req)
    } catch {
      return undefined
    }
  }

  const authorized = req.sessionData?.authorizedTokenIds
  if (!Array.isArray(authorized) || !authorized.includes(tokenId)) {
    return undefined
  }

  return tokenId
}
