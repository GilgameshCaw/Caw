/**
 * dmKeyResolution.test.ts
 *
 * Real-crypto parity and mismatch-guard tests for decoupled DM E2EE root seed
 * storage (dmBlob / dmPrfBlob) vs rotated ecdsaFallback WalletBlob.blob.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { bytesToHex, recoverMessageAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  encryptBackupBlob,
  decryptBackupBlob,
  encryptBackupBlobWithKey,
  decryptBackupBlobWithKey,
} from './backupBlob'
import { prfSecretToAesKey } from './prf'
import { deriveKeyPair, clearKeyCache, hasCachedKeyPair } from '~/services/DmCryptoService'
import {
  selectDmPasswordBlob,
  selectDmPrfBlob,
  assertDmPublicKeyMatchesServer,
  DmKeyMismatchError,
  tryReencryptDmBlobForRotation,
  type WalletBlobRetrievePayload,
} from './dmKeyResolution'

const ORIGINAL_DM_SEED = new Uint8Array(32).fill(0x11)
const ROTATED_FALLBACK_KEY = new Uint8Array(32).fill(0x22)
const PRF_SECRET = new Uint8Array(32).fill(0x33)
const VAULT_PASSWORD = 'SuperSecurePassphrase!99'
const TOKEN_ID = 777
const USERNAME = 'alice'

const ORIGINAL_ADDR = privateKeyToAccount(bytesToHex(ORIGINAL_DM_SEED)).address
const ROTATED_ADDR = privateKeyToAccount(bytesToHex(ROTATED_FALLBACK_KEY)).address

async function deriveFromSeed(seed: Uint8Array, tokenId: number, username: string) {
  const acct = privateKeyToAccount(bytesToHex(seed))
  const dmSign = (msg: string): Promise<string> =>
    acct.signMessage({ message: msg }).then(sig => sig as string)
  return deriveKeyPair(dmSign, tokenId, username)
}

describe('dmKeyResolution — real crypto parity & mismatch guards', () => {
  beforeEach(() => {
    clearKeyCache(TOKEN_ID)
  })

  it('Post-rotation password vs PRF parity: both paths derive the exact same DM key pair unaffected by rotated WalletBlob.blob', async () => {
    const aesKey = await prfSecretToAesKey(PRF_SECRET)
    const dmBlobObj = await encryptBackupBlob(ORIGINAL_DM_SEED, VAULT_PASSWORD, ORIGINAL_ADDR)
    const dmPrfBlobObj = await encryptBackupBlobWithKey(ORIGINAL_DM_SEED, aesKey, ORIGINAL_ADDR)
    const rotatedBlobObj = await encryptBackupBlob(ROTATED_FALLBACK_KEY, VAULT_PASSWORD, ROTATED_ADDR)

    const retrievePayload: WalletBlobRetrievePayload = {
      blob: JSON.stringify(rotatedBlobObj),
      prfBlob: null,
      dmBlob: JSON.stringify(dmBlobObj),
      dmPrfBlob: JSON.stringify(dmPrfBlobObj),
    }

    // Password path
    const selectedPw = selectDmPasswordBlob(retrievePayload)
    expect(selectedPw).not.toBeNull()
    expect(selectedPw!.usedLegacyBlob).toBe(false)
    const pwSeed = await decryptBackupBlob(selectedPw!.blob, VAULT_PASSWORD)
    clearKeyCache(TOKEN_ID)
    const pwKeyPair = await deriveFromSeed(pwSeed, TOKEN_ID, USERNAME)

    // PRF path
    const selectedPrf = selectDmPrfBlob(retrievePayload)
    expect(selectedPrf).not.toBeNull()
    const prfSeed = await decryptBackupBlobWithKey(selectedPrf!, aesKey)
    clearKeyCache(TOKEN_ID)
    const prfKeyPair = await deriveFromSeed(prfSeed, TOKEN_ID, USERNAME)

    // Parity check: exact same DM key pair
    expect(pwKeyPair.publicKeyHex).toBe(prfKeyPair.publicKeyHex)
    expect(Array.from(pwKeyPair.privateKey)).toEqual(Array.from(prfKeyPair.privateKey))

    // Confirm it is NOT the rotated fallback key's DM identity
    clearKeyCache(TOKEN_ID)
    const rotatedKeyPair = await deriveFromSeed(ROTATED_FALLBACK_KEY, TOKEN_ID, USERNAME)
    expect(pwKeyPair.publicKeyHex).not.toBe(rotatedKeyPair.publicKeyHex)
  }, 30_000)

  it('Legacy fallback parity: when dmBlob and dmPrfBlob are null, password (blob) and PRF (prfBlob) derive the exact same DM key pair', async () => {
    const aesKey = await prfSecretToAesKey(PRF_SECRET)
    const legacyBlobObj = await encryptBackupBlob(ORIGINAL_DM_SEED, VAULT_PASSWORD, ORIGINAL_ADDR)
    const legacyPrfBlobObj = await encryptBackupBlobWithKey(ORIGINAL_DM_SEED, aesKey, ORIGINAL_ADDR)

    const retrievePayload: WalletBlobRetrievePayload = {
      blob: JSON.stringify(legacyBlobObj),
      prfBlob: JSON.stringify(legacyPrfBlobObj),
      dmBlob: null,
      dmPrfBlob: null,
    }

    const selectedPw = selectDmPasswordBlob(retrievePayload)
    expect(selectedPw).not.toBeNull()
    expect(selectedPw!.usedLegacyBlob).toBe(true)
    const pwSeed = await decryptBackupBlob(selectedPw!.blob, VAULT_PASSWORD)
    clearKeyCache(TOKEN_ID)
    const pwKeyPair = await deriveFromSeed(pwSeed, TOKEN_ID, USERNAME)

    const selectedPrf = selectDmPrfBlob(retrievePayload)
    expect(selectedPrf).not.toBeNull()
    const prfSeed = await decryptBackupBlobWithKey(selectedPrf!, aesKey)
    clearKeyCache(TOKEN_ID)
    const prfKeyPair = await deriveFromSeed(prfSeed, TOKEN_ID, USERNAME)

    expect(pwKeyPair.publicKeyHex).toBe(prfKeyPair.publicKeyHex)
    expect(Array.from(pwKeyPair.privateKey)).toEqual(Array.from(prfKeyPair.privateKey))
  }, 30_000)

  it('Public-key mismatch guard: rejects with DM_KEY_MISMATCH, clears cache, and blocks overwriting dmPrfBlob/prfBlob', async () => {
    const originalKeyPair = await deriveFromSeed(ORIGINAL_DM_SEED, TOKEN_ID, USERNAME)
    clearKeyCache(TOKEN_ID)

    // Simulate unlocking with a different (rotated) key while server still has originalKeyPair.publicKeyHex
    const wrongKeyPair = await deriveFromSeed(ROTATED_FALLBACK_KEY, TOKEN_ID, USERNAME)
    expect(hasCachedKeyPair(TOKEN_ID)).toBe(true)

    const maybeEnrollPrf = vi.fn()
    let caught: unknown
    try {
      assertDmPublicKeyMatchesServer({
        tokenId: TOKEN_ID,
        derivedPublicKeyHex: wrongKeyPair.publicKeyHex,
        serverPublicKey: originalKeyPair.publicKeyHex,
      })
      await maybeEnrollPrf()
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(DmKeyMismatchError)
    expect((caught as DmKeyMismatchError).code).toBe('DM_KEY_MISMATCH')
    expect(hasCachedKeyPair(TOKEN_ID)).toBe(false)
    expect(maybeEnrollPrf).not.toHaveBeenCalled()
  })

  it('Integration regression: unmigrated user rotates before ever opening DM, then first DM unlock via password and PRF both match and recover initial owner address', async () => {
    const aesKey = await prfSecretToAesKey(PRF_SECRET)

    // Initial onboarding state (unmigrated: dmBlob=null, dmPrfBlob=null)
    const initialBlobJson = JSON.stringify(
      await encryptBackupBlob(ORIGINAL_DM_SEED, VAULT_PASSWORD, ORIGINAL_ADDR),
    )
    const initialPrfBlobJson = JSON.stringify(
      await encryptBackupBlobWithKey(ORIGINAL_DM_SEED, aesKey, ORIGINAL_ADDR),
    )

    // User rotates recovery key BEFORE ever opening DM.
    // Atomic PUT /api/wallet/blob state transition:
    //   blob      -> new rotated key
    //   dmBlob    -> preserved initial blob
    //   dmPrfBlob -> preserved initial prfBlob
    const rotatedBlobJson = JSON.stringify(
      await encryptBackupBlob(ROTATED_FALLBACK_KEY, VAULT_PASSWORD, ROTATED_ADDR),
    )
    const postRotationPayload: WalletBlobRetrievePayload = {
      blob: rotatedBlobJson,
      prfBlob: initialPrfBlobJson,
      dmBlob: initialBlobJson,
      dmPrfBlob: initialPrfBlobJson,
    }

    // 1. First DM open via password path
    const selectedPw = selectDmPasswordBlob(postRotationPayload)
    expect(selectedPw).not.toBeNull()
    expect(selectedPw!.usedLegacyBlob).toBe(false)
    const pwSeed = await decryptBackupBlob(selectedPw!.blob, VAULT_PASSWORD)
    clearKeyCache(TOKEN_ID)
    const pwDerived = await deriveFromSeed(pwSeed, TOKEN_ID, USERNAME)

    // 2. First DM open via PRF path
    const selectedPrf = selectDmPrfBlob(postRotationPayload)
    expect(selectedPrf).not.toBeNull()
    const prfSeed = await decryptBackupBlobWithKey(selectedPrf!, aesKey)
    clearKeyCache(TOKEN_ID)
    const prfDerived = await deriveFromSeed(prfSeed, TOKEN_ID, USERNAME)

    // Both unlock paths produce the exact same DM public key
    expect(pwDerived.publicKeyHex).toBe(prfDerived.publicKeyHex)
    expect(Array.from(pwDerived.privateKey)).toEqual(Array.from(prfDerived.privateKey))

    // 3. Initial DM registration (/api/auth/verify-dm equivalent):
    //    rawSignature recovers the ORIGINAL SmartEOA owner address, NOT the rotated key address
    expect(pwDerived.rawSignature).toBeTruthy()
    expect(pwDerived.sigMessage).toBeTruthy()
    const recoveredAddr = await recoverMessageAddress({
      message: pwDerived.sigMessage!,
      signature: pwDerived.rawSignature! as `0x${string}`,
    })
    expect(recoveredAddr.toLowerCase()).toBe(ORIGINAL_ADDR.toLowerCase())
    expect(recoveredAddr.toLowerCase()).not.toBe(ROTATED_ADDR.toLowerCase())
  }, 30_000)

  it('tryReencryptDmBlobForRotation: re-encrypts DM seed under newPassword via currentPassword or prfSecret, and preserves old password non-blockingly on failure/mismatch', async () => {
    const NEW_PASSWORD = 'BrandNewVaultPassword!2026'
    const aesKey = await prfSecretToAesKey(PRF_SECRET)
    const originalDmKeyPair = await deriveFromSeed(ORIGINAL_DM_SEED, TOKEN_ID, USERNAME)
    clearKeyCache(TOKEN_ID)

    const existingBlobs: WalletBlobRetrievePayload = {
      blob: JSON.stringify(await encryptBackupBlob(ORIGINAL_DM_SEED, VAULT_PASSWORD, ORIGINAL_ADDR)),
      prfBlob: JSON.stringify(await encryptBackupBlobWithKey(ORIGINAL_DM_SEED, aesKey, ORIGINAL_ADDR)),
      dmBlob: null,
      dmPrfBlob: null,
    }

    // 1. Re-encrypt using currentPassword
    const pwReencrypt = await tryReencryptDmBlobForRotation({
      existingBlobs,
      newPassword: NEW_PASSWORD,
      ownerAddress: ORIGINAL_ADDR,
      tokenId: TOKEN_ID,
      username: USERNAME,
      currentPassword: VAULT_PASSWORD,
      fetchServerDmPublicKey: async () => originalDmKeyPair.publicKeyHex,
    })
    expect(pwReencrypt.status).toBe('reencrypted')
    expect(pwReencrypt.dmBlob).toBeTruthy()
    const decryptedNew = await decryptBackupBlob(JSON.parse(pwReencrypt.dmBlob!), NEW_PASSWORD)
    clearKeyCache(TOKEN_ID)
    const derivedAfterReencrypt = await deriveFromSeed(decryptedNew, TOKEN_ID, USERNAME)
    expect(derivedAfterReencrypt.publicKeyHex).toBe(originalDmKeyPair.publicKeyHex)

    // 2. Re-encrypt using prfSecret even without currentPassword
    const prfReencrypt = await tryReencryptDmBlobForRotation({
      existingBlobs,
      newPassword: NEW_PASSWORD,
      ownerAddress: ORIGINAL_ADDR,
      tokenId: TOKEN_ID,
      username: USERNAME,
      prfSecret: PRF_SECRET,
      fetchServerDmPublicKey: async () => originalDmKeyPair.publicKeyHex,
    })
    expect(prfReencrypt.status).toBe('reencrypted')

    // 3. Wrong currentPassword (no PRF) -> non-blocking fallback preserving old password
    const wrongPwRes = await tryReencryptDmBlobForRotation({
      existingBlobs,
      newPassword: NEW_PASSWORD,
      ownerAddress: ORIGINAL_ADDR,
      tokenId: TOKEN_ID,
      username: USERNAME,
      currentPassword: 'WrongPassword!123',
      fetchServerDmPublicKey: async () => originalDmKeyPair.publicKeyHex,
    })
    expect(wrongPwRes.status).toBe('preserved_old_password')
    expect(wrongPwRes.dmBlob).toBeUndefined()

    // 4. Server public-key mismatch -> refuses destructive re-encrypt
    const mismatchRes = await tryReencryptDmBlobForRotation({
      existingBlobs,
      newPassword: NEW_PASSWORD,
      ownerAddress: ORIGINAL_ADDR,
      tokenId: TOKEN_ID,
      username: USERNAME,
      currentPassword: VAULT_PASSWORD,
      fetchServerDmPublicKey: async () => '0x' + 'ff'.repeat(32),
    })
    expect(mismatchRes.status).toBe('preserved_old_password')
    expect(mismatchRes.dmBlob).toBeUndefined()
  }, 30_000)
})
