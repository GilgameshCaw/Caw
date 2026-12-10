// api/util/indexerPoke.ts
//
// Fire-and-forget helper: publish a Redis message on `caw:index-token` so
// NftTransferWatcher can immediately run findOrCreateUser() out-of-band for
// a tokenId that isn't in the DB yet. The request handler stays free of any
// chain read; it returns 202 instantly and lets the indexer do the work.
//
// A poke failure must NEVER break the request — Redis errors are swallowed
// and logged at warn level only.
import Redis from 'ioredis'

let _publisher: Redis | null = null

function getPublisher(): Redis {
  if (!_publisher) {
    _publisher = process.env.REDIS_URL
      ? new Redis(process.env.REDIS_URL)
      : new Redis({ port: 6379, host: '127.0.0.1' })
    _publisher.on('error', (err: Error) => {
      console.warn('[indexerPoke] Redis publisher error:', err.message)
    })
  }
  return _publisher
}

// Matches PostgreSQL INT4 max (prisma/schema.prisma: User.tokenId Int).
export const MAX_POKE_TOKEN_ID = 0x7FFFFFFF

export function isValidPokeTokenId(tokenId: number): boolean {
  return Number.isSafeInteger(tokenId) && tokenId > 0 && tokenId <= MAX_POKE_TOKEN_ID
}

/**
 * Strictly parse an unknown input into a valid positive INT4 tokenId.
 * Rejects booleans, arrays, objects, floats, scientific notation, and out-of-range values.
 */
export function parsePokeTokenId(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return isValidPokeTokenId(raw) ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const n = Number(trimmed)
    return isValidPokeTokenId(n) ? n : null
  }
  return null
}

/**
 * Publish to `caw:index-token` so NftTransferWatcher can index the tokenId
 * immediately rather than waiting for its next poll cycle.
 *
 * Call synchronously (no await) in request handlers — it is intentionally
 * fire-and-forget. Non-positive / non-integer / out-of-range tokenIds are ignored.
 */
export function pokeIndexTokenId(tokenId: number): void {
  if (!isValidPokeTokenId(tokenId)) return
  getPublisher()
    .publish('caw:index-token', String(tokenId))
    .catch((err: Error) => {
      console.warn(`[indexerPoke] publish failed for tokenId=${tokenId}:`, err.message)
    })
}
