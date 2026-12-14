/**
 * dmKeyResolution.ts
 *
 * Pure helpers for resolving decoupled DM E2EE root seed blobs (dmBlob /
 * dmPrfBlob) with backwards-compatible fallback to legacy recovery-key blobs
 * (blob / prfBlob), plus server public-key mismatch guards.
 */

import { bytesToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  decryptBackupBlob,
  decryptBackupBlobWithKey,
  encryptBackupBlob,
  validateBackupBlobShape,
  validatePrfBackupBlobShape,
  type BackupBlob,
  type PrfBackupBlob,
} from './backupBlob'
import { prfSecretToAesKey } from './prf'
import { apiFetch } from '~/api/client'
import { clearKeyCache, deriveKeyPair } from '~/services/DmCryptoService'

export interface WalletBlobRetrievePayload {
  blob?: string | null
  prfBlob?: string | null
  sessionPrfBlob?: string | null
  dmBlob?: string | null
  dmPrfBlob?: string | null
  version?: number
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

export type DmReencryptResult =
  | { status: 'reencrypted'; dmBlob: string }
  | { status: 'preserved_old_password'; dmBlob: undefined; reason: string }

/**
 * Attempt to re-encrypt the existing DM E2EE root seed under `newPassword`
 * during an ECDSA fallback key rotation, entirely client-side.
 *
 * Never throws: if decryption fails, public-key verification fails, or any
 * error occurs, returns `{ status: 'preserved_old_password', dmBlob: undefined }`
 * so the caller proceeds with rotation without destroying the existing DM backup.
 * Always zeroes the decrypted seed buffer in `finally`.
 */
export async function tryReencryptDmBlobForRotation(opts: {
  existingBlobs: WalletBlobRetrievePayload
  newPassword: string
  ownerAddress: `0x${string}`
  tokenId: number
  username: string
  currentPassword?: string
  prfSecret?: Uint8Array
  fetchServerDmPublicKey?: (tokenId: number) => Promise<string | null>
}): Promise<DmReencryptResult> {
  let dmSeed: Uint8Array | null = null
  try {
    // 1. Prefer PRF decryption when prfSecret is available (works even without currentPassword).
    if (opts.prfSecret) {
      const prfEnvelope = selectDmPrfBlob(opts.existingBlobs)
      if (prfEnvelope) {
        try {
          const aesKey = await prfSecretToAesKey(opts.prfSecret)
          dmSeed = await decryptBackupBlobWithKey(prfEnvelope, aesKey)
        } catch {
          dmSeed = null
        }
      }
    }

    // 2. Fallback to currentPassword decryption of dmBlob ?? blob.
    if (!dmSeed && opts.currentPassword) {
      const pwEnvelope = selectDmPasswordBlob(opts.existingBlobs)
      if (pwEnvelope) {
        try {
          dmSeed = await decryptBackupBlob(pwEnvelope.blob, opts.currentPassword)
        } catch {
          return { status: 'preserved_old_password', dmBlob: undefined, reason: 'wrong_current_password' }
        }
      }
    }

    if (!dmSeed) {
      return { status: 'preserved_old_password', dmBlob: undefined, reason: 'unable_to_decrypt' }
    }

    // 3. Derive DM public key and verify against server DmIdentity (or ownerAddress if unregistered).
    const acct = privateKeyToAccount(bytesToHex(dmSeed))
    const dmSign = (msg: string): Promise<string> =>
      acct.signMessage({ message: msg }).then(sig => sig as string)
    const derived = await deriveKeyPair(dmSign, opts.tokenId, opts.username)

    const fetchPubKey = opts.fetchServerDmPublicKey ?? fetchServerDmPublicKey
    const serverPubKey = await fetchPubKey(opts.tokenId)
    if (serverPubKey) {
      assertDmPublicKeyMatchesServer({
        tokenId: opts.tokenId,
        derivedPublicKeyHex: derived.publicKeyHex,
        serverPublicKey: serverPubKey,
      })
    } else if (acct.address.toLowerCase() !== opts.ownerAddress.toLowerCase()) {
      return { status: 'preserved_old_password', dmBlob: undefined, reason: 'owner_address_mismatch' }
    }

    // 4. Verified: re-encrypt DM root seed under newPassword.
    const reencrypted = await encryptBackupBlob(dmSeed, opts.newPassword, acct.address)
    return {
      status: 'reencrypted',
      dmBlob: JSON.stringify(reencrypted, null, 2),
    }
  } catch (err) {
    if (err instanceof DmKeyMismatchError) {
      return { status: 'preserved_old_password', dmBlob: undefined, reason: 'public_key_mismatch' }
    }
    return { status: 'preserved_old_password', dmBlob: undefined, reason: 'reencrypt_error' }
  } finally {
    dmSeed?.fill(0)
  }
}
