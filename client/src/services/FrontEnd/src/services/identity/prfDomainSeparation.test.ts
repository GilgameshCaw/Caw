import { describe, it, expect } from 'vitest'
import { privateKeyToAccount } from 'viem/accounts'
import {
  prfSecretToAesKey,
  DM_RECOVERY_HKDF_INFO,
} from './prf'
import {
  encryptBackupBlobWithKey,
  decryptBackupBlobWithKey,
  unwrapDmRecoveryKeyWithPrf,
  validatePrfBackupBlobShape,
  type PrfBackupBlob,
} from './backupBlob'
import {
  wrapSessionKeyWithPrf,
  unwrapSessionKeyWithPrf,
} from './sessionPrf'

function bytesToHex(bytes: Uint8Array): `0x${string}` {
  let hex = '0x'
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0')
  return hex as `0x${string}`
}

const PRF_SECRET = new Uint8Array(32).fill(0x42)
const DM_KEY = new Uint8Array(32).fill(0x11)
const SESSION_KEY = new Uint8Array(32).fill(0x22)
const DM_ADDR = privateKeyToAccount(bytesToHex(DM_KEY)).address
const SESSION_ADDR = privateKeyToAccount(bytesToHex(SESSION_KEY)).address

describe('PRF domain separation, AES-GCM AAD, and legacy v2 compatibility', () => {
  it('1) rejects sessionPrfBlob substituted into DM recovery unwrap (Session -> DM)', async () => {
    const sessionBlob = await wrapSessionKeyWithPrf(SESSION_KEY, PRF_SECRET, SESSION_ADDR)
    expect(sessionBlob.purpose).toBe('session-key')

    await expect(
      unwrapDmRecoveryKeyWithPrf(sessionBlob, PRF_SECRET, DM_ADDR),
    ).rejects.toThrow()

    // Even stripping purpose cannot bypass HKDF domain separation
    const stripped: PrfBackupBlob = { ...sessionBlob }
    delete stripped.purpose
    await expect(
      unwrapDmRecoveryKeyWithPrf(stripped, PRF_SECRET, DM_ADDR),
    ).rejects.toThrow()
  })

  it('2) rejects DM prfBlob substituted into session key unwrap (DM -> Session)', async () => {
    const dmAesKey = await prfSecretToAesKey(PRF_SECRET, DM_RECOVERY_HKDF_INFO)
    const dmBlob = await encryptBackupBlobWithKey(DM_KEY, dmAesKey, DM_ADDR, {
      purpose: 'dm-recovery',
    })
    expect(dmBlob.purpose).toBe('dm-recovery')

    await expect(
      unwrapSessionKeyWithPrf(dmBlob, PRF_SECRET),
    ).rejects.toThrow()
  })

  it('3) rejects tampered pubkeyAddress via AES-GCM AAD tag verification', async () => {
    const dmAesKey = await prfSecretToAesKey(PRF_SECRET, DM_RECOVERY_HKDF_INFO)
    const dmBlob = await encryptBackupBlobWithKey(DM_KEY, dmAesKey, DM_ADDR, {
      purpose: 'dm-recovery',
    })

    const lastChar = dmBlob.pubkeyAddress.slice(-1).toLowerCase() === 'a' ? 'b' : 'a'
    const tampered: PrfBackupBlob = {
      ...dmBlob,
      pubkeyAddress: (dmBlob.pubkeyAddress.slice(0, -1) + lastChar) as `0x${string}`,
    }

    await expect(
      decryptBackupBlobWithKey(tampered, dmAesKey, 'dm-recovery'),
    ).rejects.toThrow()
  })

  it('4) rejects legacy v2 (no purpose) sessionPrfBlob substituted into DM recovery via ownerAddress check', async () => {
    // Legacy session blob was encrypted under DM_RECOVERY_HKDF_INFO with no purpose / no AAD
    const legacyAesKey = await prfSecretToAesKey(PRF_SECRET, DM_RECOVERY_HKDF_INFO)
    const legacySessionBlob = await encryptBackupBlobWithKey(SESSION_KEY, legacyAesKey, SESSION_ADDR)
    expect(legacySessionBlob.purpose).toBeUndefined()

    await expect(
      unwrapDmRecoveryKeyWithPrf(legacySessionBlob, PRF_SECRET, DM_ADDR),
    ).rejects.toThrow(/address mismatch/i)
  })

  it('5) preserves backward compatibility for legacy v2 (no purpose, no AAD) DM and session blobs', async () => {
    const legacyAesKey = await prfSecretToAesKey(PRF_SECRET, DM_RECOVERY_HKDF_INFO)
    const legacyDmBlob = await encryptBackupBlobWithKey(DM_KEY, legacyAesKey, DM_ADDR)
    const legacySessionBlob = await encryptBackupBlobWithKey(SESSION_KEY, legacyAesKey, SESSION_ADDR)

    expect(validatePrfBackupBlobShape(legacyDmBlob)).toBe(true)
    expect(validatePrfBackupBlobShape(legacySessionBlob)).toBe(true)

    const unwrappedDm = await unwrapDmRecoveryKeyWithPrf(legacyDmBlob, PRF_SECRET, DM_ADDR)
    expect(bytesToHex(unwrappedDm)).toBe(bytesToHex(DM_KEY))

    const unwrappedSession = await unwrapSessionKeyWithPrf(legacySessionBlob, PRF_SECRET)
    expect(bytesToHex(unwrappedSession)).toBe(bytesToHex(SESSION_KEY))
  })

  it('6) round-trips new-format DM and session blobs with purpose and AAD', async () => {
    const dmAesKey = await prfSecretToAesKey(PRF_SECRET, DM_RECOVERY_HKDF_INFO)
    const dmBlob = await encryptBackupBlobWithKey(DM_KEY, dmAesKey, DM_ADDR, {
      purpose: 'dm-recovery',
    })
    const sessionBlob = await wrapSessionKeyWithPrf(SESSION_KEY, PRF_SECRET, SESSION_ADDR)

    expect(validatePrfBackupBlobShape(dmBlob)).toBe(true)
    expect(validatePrfBackupBlobShape(sessionBlob)).toBe(true)
    expect(validatePrfBackupBlobShape({ ...dmBlob, purpose: 'invalid-purpose' })).toBe(false)

    const unwrappedDm = await unwrapDmRecoveryKeyWithPrf(dmBlob, PRF_SECRET, DM_ADDR)
    expect(bytesToHex(unwrappedDm)).toBe(bytesToHex(DM_KEY))

    const unwrappedSession = await unwrapSessionKeyWithPrf(sessionBlob, PRF_SECRET)
    expect(bytesToHex(unwrappedSession)).toBe(bytesToHex(SESSION_KEY))
  })
})
