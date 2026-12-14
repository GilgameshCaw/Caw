/**
 * dmKeyResolution.ts
 *
 * Pure helpers for resolving decoupled DM E2EE root seed blobs (dmBlob /
 * dmPrfBlob) with backwards-compatible fallback to legacy recovery-key blobs
 * (blob / prfBlob), plus server public-key mismatch guards.
 */

import {
  validateBackupBlobShape,
  validatePrfBackupBlobShape,
  type BackupBlob,
  type PrfBackupBlob,
} from './backupBlob'
import { apiFetch } from '~/api/client'
import { clearKeyCache } from '~/services/DmCryptoService'

export interface WalletBlobRetrievePayload {
  blob?: string | null
  prfBlob?: string | null
  sessionPrfBlob?: string | null
  dmBlob?: string | null
  dmPrfBlob?: string | null
}

export class DmKeyMismatchError extends Error {
  readonly code = 'DM_KEY_MISMATCH'

  constructor(message = 'Derived DM key does not match the registered server DM identity.') {
    super(message)
    this.name = 'DmKeyMismatchError'
  }
}

/**
 * Select the PRF-wrapped DM seed envelope: prefers decoupled `dmPrfBlob` when
 * present and valid, falling back to legacy `prfBlob`.
 */
export function selectDmPrfBlob(
  payload: Pick<WalletBlobRetrievePayload, 'dmPrfBlob' | 'prfBlob'>,
): PrfBackupBlob | null {
  for (const raw of [payload.dmPrfBlob, payload.prfBlob]) {
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw)
      if (validatePrfBackupBlobShape(parsed)) {
        return parsed
      }
    } catch {
      // Ignore malformed candidate and try fallback
    }
  }
  return null
}

/**
 * Select the password-encrypted DM seed envelope: prefers decoupled `dmBlob`
 * when present and valid, falling back to legacy `blob`.
 */
export function selectDmPasswordBlob(
  payload: Pick<WalletBlobRetrievePayload, 'dmBlob' | 'blob'>,
): { blob: BackupBlob; usedLegacyBlob: boolean } | null {
  if (payload.dmBlob) {
    try {
      const parsed = JSON.parse(payload.dmBlob)
      if (validateBackupBlobShape(parsed)) {
        return { blob: parsed, usedLegacyBlob: false }
      }
    } catch {
      // Fall through to legacy blob
    }
  }
  if (payload.blob) {
    try {
      const parsed = JSON.parse(payload.blob)
      if (validateBackupBlobShape(parsed)) {
        return { blob: parsed, usedLegacyBlob: true }
      }
    } catch {
      // Invalid legacy blob
    }
  }
  return null
}

/**
 * Verify that the derived DM public key matches the server's registered
 * DmIdentity.publicKey (case-insensitive). If the server has a non-empty
 * publicKey that differs, clears the local DM key cache and throws
 * DmKeyMismatchError (code: 'DM_KEY_MISMATCH').
 */
export function assertDmPublicKeyMatchesServer(opts: {
  tokenId: number
  derivedPublicKeyHex: string
  serverPublicKey: string | null | undefined
  clearCache?: (tokenId: number) => void
}): void {
  const expected = opts.serverPublicKey?.trim()
  if (!expected) return
  if (opts.derivedPublicKeyHex.toLowerCase() !== expected.toLowerCase()) {
    ;(opts.clearCache ?? clearKeyCache)(opts.tokenId)
    throw new DmKeyMismatchError(
      'Derived DM key does not match the registered server DM identity. ' +
      'Your recovery key may have been rotated; use the original DM backup.',
    )
  }
}

/**
 * Fetch the registered server DM public key for a tokenId (returns null if
 * not registered yet or unreachable).
 */
export async function fetchServerDmPublicKey(tokenId: number): Promise<string | null> {
  try {
    const res = await apiFetch<{ publicKey?: string | null }>(`/api/dm/identity/${tokenId}`)
    return res?.publicKey && res.publicKey.trim().length > 0 ? res.publicKey.trim() : null
  } catch {
    return null
  }
}
