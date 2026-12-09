/**
 * backupBlob.ts
 *
 * Encrypted backup blob format for the user's secp256k1 private key.
 *
 * Format per native/docs/BACKUP_AND_RECOVERY.md — a JSON envelope that
 * can be stored in iCloud Drive, Google Drive App Folder, or downloaded
 * as a local file. The ciphertext is decryptable only by the vault
 * password (which derives the AES-GCM key via Argon2id or PBKDF2).
 *
 * Wire shape versioned at `version: 1`. Future format changes bump this
 * field and require a migration path before the old format is dropped.
 *
 * Crypto: AES-GCM-256 via Web Crypto `subtle.encrypt`. The key is
 * produced by `vaultPassword.ts`. The plaintext is the raw 32-byte
 * private key (not hex-encoded — 32 bytes flat).
 *
 * Hex encoding: all binary fields are `0x`-prefixed lowercase hex so the
 * blob is valid JSON and human-readable in a text editor.
 */

import { privateKeyToAccount } from 'viem/accounts'
import { deriveKey, deriveKeyPbkdf2, ARGON2_PARAMS, type DerivedKeyResult } from './vaultPassword'
import { prfSecretToAesKey, DM_RECOVERY_HKDF_INFO } from './prf'
import { requireSecureCrypto } from '~/utils/secureContext'

// ─── Types ───────────────────────────────────────────────────────────────────

export type BackupBlob = {
  version: 1
  /**
   * KDF parameters recorded in the blob so the decrypt path knows how to
   * re-derive the AES key. When memorySize === 0 the blob was encrypted
   * under PBKDF2 (fallback path). When memorySize > 0 it was Argon2id.
   */
  argon2: {
    memorySize: number   // KiB; 0 means PBKDF2 fallback was used
    iterations: number
    parallelism: number
  }
  salt: `0x${string}`         // 16 bytes, hex
  iv: `0x${string}`           // 12 bytes, AES-GCM nonce, hex
  ciphertext: `0x${string}`   // encrypted 32-byte private key, hex
  pubkeyAddress: `0x${string}` // derived Ethereum address for verification
}

/**
 * PRF-wrapped backup blob: the SAME 32-byte secp256k1 recovery key, encrypted
 * under a key derived from the passkey's WebAuthn PRF secret (see prf.ts) instead
 * of a vault password. Lets a Face ID prompt alone unlock DMs on a supported
 * browser — no password typing. Stored ALONGSIDE the password BackupBlob, never
 * replacing it (the password blob + downloadable file remain the portable
 * fallbacks). No KDF params are recorded: the AES key comes from HKDF over the
 * PRF secret with a fixed salt derived from the owner address (prf.ts), so the
 * only per-blob material is the AES-GCM iv. The `kdf: 'prf'` tag disambiguates it
 * from the password blob at the storage/read boundary.
 */
export type PrfBlobPurpose = 'dm-recovery' | 'session-key'

export type PrfBackupBlob = {
  version: 2
  kdf: 'prf'
  purpose?: PrfBlobPurpose    // domain tag bound via AES-GCM AAD (absent on legacy v2 blobs)
  iv: `0x${string}`           // 12 bytes, AES-GCM nonce, hex
  ciphertext: `0x${string}`   // encrypted 32-byte private key, hex
  pubkeyAddress: `0x${string}` // derived Ethereum address for verification
}

export function buildPrfBlobAad(purpose: PrfBlobPurpose, pubkeyAddress: string): Uint8Array {
  return new TextEncoder().encode(`caw-prf-blob/v2:${purpose}:${pubkeyAddress.toLowerCase()}`)
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function bytesToHex(bytes: Uint8Array): `0x${string}` {
  return ('0x' +
    Array.from(bytes)
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')) as `0x${string}`
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  if (clean.length % 2 !== 0) throw new Error('Odd hex length')
  const bytes = new Uint8Array(clean.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Encrypt a secp256k1 private key under the user's vault password.
 *
 * Generates a fresh 16-byte salt and 12-byte AES-GCM IV each call —
 * NEVER reuse salt or IV. The blob is self-contained: it carries all
 * parameters needed to re-derive the key and decrypt.
 *
 * @param privateKey  Raw 32-byte private key bytes.
 * @param password    The user's vault password (plaintext).
 * @param address     The Ethereum address derived from this private key,
 *                    stored unencrypted so the user can confirm the correct
 *                    key is being restored without decrypting first.
 */
export async function encryptBackupBlob(
  privateKey: Uint8Array,
  password: string,
  address: `0x${string}`,
): Promise<BackupBlob> {
  requireSecureCrypto('Backup blob encryption')

  if (privateKey.length !== 32) {
    throw new Error(`Private key must be 32 bytes; got ${privateKey.length}`)
  }

  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))

  const derivedResult: DerivedKeyResult = await deriveKey(password, salt)

  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    derivedResult.key,
    privateKey,
  )
  const ciphertext = new Uint8Array(ciphertextBuffer)

  return {
    version: 1,
    argon2: derivedResult.usedArgon2
      ? {
          memorySize: ARGON2_PARAMS.memorySize,
          iterations: ARGON2_PARAMS.iterations,
          parallelism: ARGON2_PARAMS.parallelism,
        }
      : {
          // memorySize: 0 signals PBKDF2 fallback (see vaultPassword.ts note)
          memorySize: 0,
          iterations: 600_000,
          parallelism: 1,
        },
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    ciphertext: bytesToHex(ciphertext),
    pubkeyAddress: address,
  }
}

/**
 * Decrypt a backup blob back to the raw 32-byte private key.
 *
 * Throws `DOMException` (name 'OperationError') if the password is
 * wrong — Web Crypto AES-GCM authentication tag verification fails.
 * Callers should catch and surface "Incorrect vault password" to the user
 * rather than re-throwing the raw DOMException.
 *
 * @param blob      BackupBlob as returned by `encryptBackupBlob` or loaded
 *                  from a file.
 * @param password  The user's vault password (plaintext).
 * @returns         Raw 32-byte private key.
 */
export async function decryptBackupBlob(
  blob: BackupBlob,
  password: string,
): Promise<Uint8Array> {
  requireSecureCrypto('Backup blob decryption')

  if (blob.version !== 1) {
    throw new Error(
      `Unsupported blob version: ${(blob as { version: number }).version}. ` +
      `This version of the app can only decrypt version 1 blobs.`,
    )
  }

  const salt = hexToBytes(blob.salt)
  const iv = hexToBytes(blob.iv)
  const ciphertext = hexToBytes(blob.ciphertext)

  // Route to the correct KDF based on blob metadata.
  // memorySize === 0 means the blob was encrypted with PBKDF2 (written before
  // argon2-browser was wired in). memorySize > 0 means Argon2id was used.
  let aesKey: CryptoKey
  if (blob.argon2.memorySize === 0) {
    aesKey = await deriveKeyPbkdf2(password, salt)
  } else {
    const derivedResult = await deriveKey(password, salt)
    aesKey = derivedResult.key
  }

  let decryptedBuffer: ArrayBuffer
  try {
    decryptedBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      ciphertext,
    )
  } catch {
    // AES-GCM tag mismatch = wrong password (or corrupted blob).
    throw new Error('Incorrect vault password or corrupted backup blob.')
  }

  const privateKey = new Uint8Array(decryptedBuffer)

  if (privateKey.length !== 32) {
    throw new Error(
      `Decrypted payload is ${privateKey.length} bytes; expected 32. The blob may be corrupted.`,
    )
  }

  return privateKey
}

/**
 * Encrypt the 32-byte recovery key under a PRE-DERIVED AES-GCM CryptoKey
 * (from prf.ts prfSecretToAesKey). Produces a PrfBackupBlob. Fresh 12-byte IV
 * per call. The AES key never leaves the browser and is not stored.
 */
export async function encryptBackupBlobWithKey(
  privateKey: Uint8Array,
  aesKey: CryptoKey,
  address: `0x${string}`,
  opts?: { purpose?: PrfBlobPurpose },
): Promise<PrfBackupBlob> {
  requireSecureCrypto('PRF backup blob encryption')
  if (privateKey.length !== 32) {
    throw new Error(`Private key must be 32 bytes; got ${privateKey.length}`)
  }
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const algorithm: AesGcmParams = opts?.purpose
    ? { name: 'AES-GCM', iv, additionalData: buildPrfBlobAad(opts.purpose, address) as BufferSource }
    : { name: 'AES-GCM', iv }
  const ciphertextBuffer = await crypto.subtle.encrypt(
    algorithm,
    aesKey,
    privateKey as BufferSource,
  )
  const blob: PrfBackupBlob = {
    version: 2,
    kdf: 'prf',
    iv: bytesToHex(iv),
    ciphertext: bytesToHex(new Uint8Array(ciphertextBuffer)),
    pubkeyAddress: address,
  }
  if (opts?.purpose) blob.purpose = opts.purpose
  return blob
}

/**
 * Decrypt a PrfBackupBlob back to the raw 32-byte recovery key using a
 * PRE-DERIVED AES-GCM CryptoKey (from the passkey's PRF secret). Throws on tag
 * mismatch (wrong/absent PRF secret or corrupted blob) — callers fall back to
 * the vault-password path.
 */
export async function decryptBackupBlobWithKey(
  blob: PrfBackupBlob,
  aesKey: CryptoKey,
  expectedPurpose?: PrfBlobPurpose,
): Promise<Uint8Array> {
  requireSecureCrypto('PRF backup blob decryption')
  if (blob.version !== 2 || blob.kdf !== 'prf') {
    throw new Error('decryptBackupBlobWithKey: not a PRF (version 2) blob')
  }
  if (expectedPurpose !== undefined && blob.purpose !== undefined && blob.purpose !== expectedPurpose) {
    throw new Error(`decryptBackupBlobWithKey: purpose mismatch (expected ${expectedPurpose}, got ${blob.purpose})`)
  }
  const iv = hexToBytes(blob.iv)
  const ciphertext = hexToBytes(blob.ciphertext)
  const algorithm: AesGcmParams = blob.purpose
    ? { name: 'AES-GCM', iv: iv as BufferSource, additionalData: buildPrfBlobAad(blob.purpose, blob.pubkeyAddress) as BufferSource }
    : { name: 'AES-GCM', iv: iv as BufferSource }
  let decrypted: ArrayBuffer
  try {
    decrypted = await crypto.subtle.decrypt(algorithm, aesKey, ciphertext as BufferSource)
  } catch {
    throw new Error('PRF unwrap failed (wrong passkey secret or corrupted blob).')
  }
  const privateKey = new Uint8Array(decrypted)
  if (privateKey.length !== 32) {
    throw new Error(`Decrypted PRF payload is ${privateKey.length} bytes; expected 32.`)
  }
  return privateKey
}

/**
 * Unwrap a DM recovery key from a PrfBackupBlob and verify that the decrypted
 * private key derives both `expectedOwnerAddress` and `blob.pubkeyAddress`.
 * Zeroes the key buffer before throwing on any mismatch.
 */
export async function unwrapDmRecoveryKeyWithPrf(
  blob: PrfBackupBlob,
  prfSecret: Uint8Array,
  expectedOwnerAddress: string,
): Promise<Uint8Array> {
  const dmAesKey = await prfSecretToAesKey(prfSecret, DM_RECOVERY_HKDF_INFO)
  const recoveryKey = await decryptBackupBlobWithKey(blob, dmAesKey, 'dm-recovery')
  const derived = privateKeyToAccount(bytesToHex(recoveryKey)).address.toLowerCase()
  if (
    derived !== expectedOwnerAddress.toLowerCase() ||
    derived !== blob.pubkeyAddress.toLowerCase()
  ) {
    recoveryKey.fill(0)
    throw new Error('PRF DM recovery key address mismatch')
  }
  return recoveryKey
}

/** Shape guard for a PrfBackupBlob loaded from the server/storage. */
export function validatePrfBackupBlobShape(obj: unknown): obj is PrfBackupBlob {
  if (!obj || typeof obj !== 'object') return false
  const b = obj as Record<string, unknown>
  const purposeOk =
    b.purpose === undefined ||
    b.purpose === 'dm-recovery' ||
    b.purpose === 'session-key'
  return (
    b.version === 2 &&
    b.kdf === 'prf' &&
    purposeOk &&
    typeof b.iv === 'string' &&
    typeof b.ciphertext === 'string' &&
    typeof b.pubkeyAddress === 'string'
  )
}

/**
 * Validate that a JavaScript object looks like a well-formed BackupBlob.
 *
 * Does NOT verify the password. Used when loading a blob from a file
 * to give the user a clear error before attempting decryption.
 */
export function validateBackupBlobShape(obj: unknown): obj is BackupBlob {
  if (typeof obj !== 'object' || obj === null) return false
  const b = obj as Record<string, unknown>
  if (b['version'] !== 1) return false
  if (typeof b['salt'] !== 'string' || !b['salt'].startsWith('0x')) return false
  if (typeof b['iv'] !== 'string' || !b['iv'].startsWith('0x')) return false
  if (typeof b['ciphertext'] !== 'string' || !b['ciphertext'].startsWith('0x')) return false
  if (typeof b['pubkeyAddress'] !== 'string' || !b['pubkeyAddress'].startsWith('0x')) return false
  if (typeof b['argon2'] !== 'object' || b['argon2'] === null) return false
  const a = b['argon2'] as Record<string, unknown>
  if (typeof a['memorySize'] !== 'number') return false
  if (typeof a['iterations'] !== 'number') return false
  if (typeof a['parallelism'] !== 'number') return false
  return true
}
