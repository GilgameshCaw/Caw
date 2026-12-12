/**
 * Self-contained ZK proof cache, pre-flight validation, and calldata selector.
 *
 * Kept free of top-level Prisma / Redis / RPC dependencies so all cache bounds,
 * TTL eviction, fail-closed pre-flight checks, and sig-path fallback semantics
 * can be unit-tested in isolation.
 */
import { keccak256 } from 'ethers'

export interface StagedZkProof {
  packedActions: string
  packedSigs: string
  signers: string         // packed 20-byte addresses, 0x-prefixed hex
  proof: string           // Groth16 proof bytes, 0x-prefixed hex
  domainSeparator: string // sanity-check field; mismatch here is a bug
  signersHash?: string    // optional keccak256(signers) commitment from prover
}

export interface ZkPreflightConstants {
  expectedDomainHash: string | null
  expectedZkVkey: string | null
}

export interface ZkProofManagerOptions {
  maxEntries?: number
  ttlMs?: number
  now?: () => number
  logger?: Pick<Console, 'error' | 'warn'>
}

export interface SelectProcessActionsCalldataParams {
  isZkEnabled: boolean
  actionsCount: number
  breakevenThreshold: number
  packedActions: string
  packedSigs: string
  consume: boolean
  encodeZk: (staged: StagedZkProof) => string
  encodeSig: () => string
}

interface CacheEntry {
  proof: StagedZkProof
  expiresAt: number
}

export const DEFAULT_ZK_BREAKEVEN_THRESHOLD = 70
export const DEFAULT_ZK_CACHE_MAX_ENTRIES = 64
export const DEFAULT_ZK_CACHE_TTL_MS = 10 * 60 * 1000

/**
 * Collision-resistant cache key for a (packedActions, packedSigs) tuple.
 * Hashing each byte string independently with a delimiter prevents boundary
 * ambiguity such as ('0xaa', '0xbbcc') vs ('0xaabb', '0xcc').
 */
export function zkCacheKey(packedActions: string, packedSigs: string): string {
  return `${keccak256(packedActions)}:${keccak256(packedSigs)}`
}

/**
 * Parse ZK_BREAKEVEN_THRESHOLD safely.
 * Only positive safe integers are accepted; undefined, empty/whitespace,
 * non-numeric, NaN, Infinity, <= 0, or fractional values fall back to defaultVal.
 */
export function parseZkBreakevenThreshold(
  raw: string | undefined,
  defaultVal: number = DEFAULT_ZK_BREAKEVEN_THRESHOLD,
): number {
  if (raw === undefined) return defaultVal
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return defaultVal
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return defaultVal
  return parsed
}

export class ZkProofManager {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly logger: Pick<Console, 'error' | 'warn'>

  private expectedDomainHash: string | null = null
  private expectedZkVkey: string | null = null

  constructor(opts: ZkProofManagerOptions = {}) {
    if (opts.maxEntries === undefined) {
      this.maxEntries = DEFAULT_ZK_CACHE_MAX_ENTRIES
    } else if (Number.isSafeInteger(opts.maxEntries) && opts.maxEntries >= 0) {
      this.maxEntries = opts.maxEntries
    } else {
      this.maxEntries = DEFAULT_ZK_CACHE_MAX_ENTRIES
    }
    this.ttlMs = opts.ttlMs ?? DEFAULT_ZK_CACHE_TTL_MS
    this.now = opts.now ?? (() => Date.now())
    this.logger = opts.logger ?? console
  }

  private pruneExpired(): void {
    const current = this.now()
    for (const [key, entry] of this.cache.entries()) {
      if (current >= entry.expiresAt) {
        this.cache.delete(key)
      }
    }
  }

  setPreflightConstants(constants: Partial<ZkPreflightConstants>): void {
    if (constants.expectedDomainHash !== undefined) {
      this.expectedDomainHash = constants.expectedDomainHash
    }
    if (constants.expectedZkVkey !== undefined) {
      this.expectedZkVkey = constants.expectedZkVkey
    }
  }

  getPreflightConstants(): ZkPreflightConstants {
    return {
      expectedDomainHash: this.expectedDomainHash,
      expectedZkVkey: this.expectedZkVkey,
    }
  }

  hasPreflightConstants(): boolean {
    return this.expectedDomainHash !== null && this.expectedZkVkey !== null
  }

  size(): number {
    this.pruneExpired()
    return this.cache.size
  }

  /**
   * Stage a proof for a batch the validator will submit later.
   *
   * Fail-closed: rejects staging if on-chain pre-flight constants have not been
   * loaded yet, or if vkey / domainSeparator / signersHash do not match.
   */
  stageZkProof(p: StagedZkProof & { vkey: string }): boolean {
    if (this.expectedZkVkey === null || this.expectedDomainHash === null) {
      this.logger.error(
        `[Validator/ZK] CRITICAL: stageZkProof rejected (fail-closed) — pre-flight constants not initialized ` +
          `(expectedZkVkey=${this.expectedZkVkey}, expectedDomainHash=${this.expectedDomainHash}).`,
      )
      return false
    }

    if (p.vkey.toLowerCase() !== this.expectedZkVkey.toLowerCase()) {
      this.logger.error(
        `[Validator/ZK] CRITICAL: stageZkProof rejected — vkey mismatch. ` +
          `Prover returned ${p.vkey}, deployed contract expects ${this.expectedZkVkey}. ` +
          `Falling back to sig path. Update the prover binary.`,
      )
      return false
    }

    if (p.domainSeparator.toLowerCase() !== this.expectedDomainHash.toLowerCase()) {
      this.logger.error(
        `[Validator/ZK] CRITICAL: stageZkProof rejected — domainSeparator mismatch. ` +
          `Prover returned ${p.domainSeparator}, deployed contract expects ${this.expectedDomainHash}.`,
      )
      return false
    }

    if (p.signersHash !== undefined) {
      if (typeof p.signersHash !== 'string') {
        this.logger.warn(
          `[Validator/ZK] stageZkProof rejected — invalid signersHash type (${typeof p.signersHash}).`,
        )
        return false
      }
      let actualSignersHash: string
      try {
        actualSignersHash = keccak256(p.signers).toLowerCase()
      } catch (err: any) {
        this.logger.warn(
          `[Validator/ZK] stageZkProof rejected — failed to hash signers: ${err?.message ?? String(err)}`,
        )
        return false
      }
      if (actualSignersHash !== p.signersHash.toLowerCase()) {
        this.logger.error(
          `[Validator/ZK] CRITICAL: stageZkProof rejected — signersHash mismatch. ` +
            `Computed ${actualSignersHash}, prover committed ${p.signersHash}.`,
        )
        return false
      }
    }

    if (this.maxEntries <= 0) {
      return false
    }

    this.pruneExpired()

    const key = zkCacheKey(p.packedActions, p.packedSigs)
    if (this.cache.has(key)) {
      this.cache.delete(key)
    }
    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey === undefined) break
      this.cache.delete(oldestKey)
    }

    this.cache.set(key, {
      proof: p,
      expiresAt: this.now() + this.ttlMs,
    })
    return true
  }

  peekZkProof(packedActions: string, packedSigs: string): StagedZkProof | null {
    this.pruneExpired()
    const entry = this.cache.get(zkCacheKey(packedActions, packedSigs))
    return entry ? entry.proof : null
  }

  consumeZkProof(packedActions: string, packedSigs: string): StagedZkProof | null {
    this.pruneExpired()
    const key = zkCacheKey(packedActions, packedSigs)
    const entry = this.cache.get(key)
    if (!entry) return null
    this.cache.delete(key)
    return entry.proof
  }

  selectProcessActionsCalldata(
    params: SelectProcessActionsCalldataParams,
  ): { calldata: string; isZk: boolean } {
    if (
      params.isZkEnabled &&
      params.actionsCount >= params.breakevenThreshold &&
      this.expectedZkVkey !== null &&
      this.expectedDomainHash !== null
    ) {
      const staged = params.consume
        ? this.consumeZkProof(params.packedActions, params.packedSigs)
        : this.peekZkProof(params.packedActions, params.packedSigs)

      if (staged) {
        if (staged.domainSeparator.toLowerCase() !== this.expectedDomainHash.toLowerCase()) {
          this.logger.error(
            `[Validator/ZK] CRITICAL: Proof domainSeparator mismatch — dropping staged proof, falling back to sig path. ` +
              `Staged: ${staged.domainSeparator}, expected: ${this.expectedDomainHash}`,
          )
        } else {
          return { calldata: params.encodeZk(staged), isZk: true }
        }
      }
    }

    return { calldata: params.encodeSig(), isZk: false }
  }
}

export function createZkProofManager(opts?: ZkProofManagerOptions): ZkProofManager {
  return new ZkProofManager(opts)
}

export interface ZkPreflightRefresherOptions<TProvider> {
  isReady: () => boolean
  refresh: (provider: TProvider) => Promise<void>
  cooldownMs?: number
  now?: () => number
}

export interface ZkPreflightRefresher<TProvider> {
  maybeRefresh: (provider: TProvider) => Promise<void>
}

export const DEFAULT_ZK_PREFLIGHT_REFRESH_COOLDOWN_MS = 60_000

/**
 * Coalesced, cooldown-gated refresher for on-chain ZK pre-flight constants.
 * Does not use setInterval — callers invoke maybeRefresh(provider) opportunistically
 * on the hot path only when constants are missing.
 */
export function createZkPreflightRefresher<TProvider>(
  opts: ZkPreflightRefresherOptions<TProvider>,
): ZkPreflightRefresher<TProvider> {
  const cooldownMs = opts.cooldownMs ?? DEFAULT_ZK_PREFLIGHT_REFRESH_COOLDOWN_MS
  const now = opts.now ?? (() => Date.now())
  let inFlight: Promise<void> | null = null
  let lastAttemptAt: number | null = null

  return {
    maybeRefresh(provider: TProvider): Promise<void> {
      if (opts.isReady()) return Promise.resolve()
      if (inFlight !== null) return inFlight
      const current = now()
      if (lastAttemptAt !== null && current - lastAttemptAt < cooldownMs) {
        return Promise.resolve()
      }
      lastAttemptAt = current
      inFlight = Promise.resolve()
        .then(() => opts.refresh(provider))
        .finally(() => {
          inFlight = null
        })
      return inFlight
    },
  }
}
