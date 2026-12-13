import type { Request } from 'express'
import { extractSession } from '../middleware/auth'

/**
 * Resolve a verified viewer tokenId from the `x-user-id` header by checking it
 * against the caller's authenticated session (`req.sessionData.authorizedTokenIds`).
 *
 * Returns `undefined` (fail-closed) when:
 * - `x-user-id` is missing, malformed, non-positive, or exceeds MAX_SAFE_INTEGER
 *   (without invoking `extractSession`),
 * - `extractSession` throws (e.g. Redis outage), or
 * - the session is absent or does not authorize the requested tokenId.
 */
export async function resolveVerifiedViewerId(
  req: Request,
  extractSessionFn: (req: Request) => Promise<void> = extractSession,
): Promise<number | undefined> {
  const raw = req.header('x-user-id')
  if (typeof raw !== 'string') return undefined

  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined

  const requestedId = Number(trimmed)
  if (!Number.isSafeInteger(requestedId) || requestedId <= 0) return undefined

  try {
    await extractSessionFn(req)
  } catch {
    return undefined
  }

  const authorized = req.sessionData?.authorizedTokenIds
  if (!Array.isArray(authorized) || !authorized.includes(requestedId)) {
    return undefined
  }

  return requestedId
}
