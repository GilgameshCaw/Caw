import { describe, it, expect, beforeEach } from 'vitest'
import { secp256k1 } from '@noble/curves/secp256k1'
import {
  KDF_VERSION_V1,
  KDF_VERSION_V2,
  KDF_VERSION_V3,
  buildDmAad,
  readKdfVersion,
  computeSharedSecretForPeer,
  encrypt,
  decrypt,
  decryptAutoVersion,
  encryptForRecipients,
  clearInMemoryKeyCache,
} from './DmCryptoService'

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(Buffer.from(b64, 'base64'))
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function makeKeypair(seedByte: number) {
  const priv = new Uint8Array(32).fill(seedByte)
  const pubHex = bytesToHex(secp256k1.getPublicKey(priv, true))
  return { priv, pubHex }
}

describe('DmCryptoService AES-GCM V3 AAD & directional separation', () => {
  const alice = makeKeypair(0x11)
  const bob = makeKeypair(0x22)
  const charlie = makeKeypair(0x33)

  const ALICE_ID = 101
  const BOB_ID = 202
  const CHARLIE_ID = 303

  beforeEach(() => {
    clearInMemoryKeyCache()
  })

  it('1. V3 1:1 DM: both sender (A) and recipient (B) decrypt with (conversationId, senderId=A, recipientId=B) and leading byte is 0x03', async () => {
    const aad = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })
    const keyAB = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V3)
    const cipher = await encrypt('hello bob', keyAB, KDF_VERSION_V3, aad)

    const raw = base64ToBytes(cipher)
    expect(raw[0]).toBe(KDF_VERSION_V3)
    expect(readKdfVersion(cipher)).toBe(KDF_VERSION_V3)

    // Sender perspective (Alice)
    expect(await decrypt(cipher, keyAB, aad)).toBe('hello bob')

    // Recipient perspective (Bob)
    clearInMemoryKeyCache()
    const plainBob = await decryptAutoVersion(cipher, bob.priv, ALICE_ID, alice.pubHex, aad)
    expect(plainBob).toBe('hello bob')
  })

  it('2. V3 Self-DM: senderId === recipientId encrypts and decrypts cleanly', async () => {
    const aad = buildDmAad({ conversationId: 'conv-self', senderId: ALICE_ID, recipientId: ALICE_ID })
    const selfKey = await computeSharedSecretForPeer(alice.priv, ALICE_ID, alice.pubHex, KDF_VERSION_V3)
    const cipher = await encrypt('note to self', selfKey, KDF_VERSION_V3, aad)

    expect(readKdfVersion(cipher)).toBe(KDF_VERSION_V3)
    expect(await decrypt(cipher, selfKey, aad)).toBe('note to self')
    expect(await decryptAutoVersion(cipher, alice.priv, ALICE_ID, alice.pubHex, aad)).toBe('note to self')
  })

  it('3. V3 Group DM: encryptForRecipients seals per-member V3 ciphertexts decryptable by all members including sender', async () => {
    const members = [
      { userId: ALICE_ID, publicKey: alice.pubHex },
      { userId: BOB_ID, publicKey: bob.pubHex },
      { userId: CHARLIE_ID, publicKey: charlie.pubHex },
    ]
    const payloads = await encryptForRecipients('group secret', alice.priv, members, {
      conversationId: 'conv-group',
      senderId: ALICE_ID,
    })

    for (const [uid, kp] of [
      [ALICE_ID, alice],
      [BOB_ID, bob],
      [CHARLIE_ID, charlie],
    ] as const) {
      clearInMemoryKeyCache()
      expect(readKdfVersion(payloads[uid])).toBe(KDF_VERSION_V3)
      const aad = buildDmAad({ conversationId: 'conv-group', senderId: ALICE_ID, recipientId: uid })
      const plain = await decryptAutoVersion(payloads[uid], kp.priv, ALICE_ID, alice.pubHex, aad)
      expect(plain).toBe('group secret')
    }
  })

  it('4. Rejects reflection attack (swapping senderId and recipientId)', async () => {
    const aadAB = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })
    const aadBA = buildDmAad({ conversationId: 'conv-ab', senderId: BOB_ID, recipientId: ALICE_ID })

    const keyAB = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V3)
    const cipher = await encrypt('from alice', keyAB, KDF_VERSION_V3, aadAB)

    clearInMemoryKeyCache()
    await expect(
      decryptAutoVersion(cipher, bob.priv, ALICE_ID, alice.pubHex, aadBA)
    ).rejects.toThrow()
  })

  it('5. Rejects cross-conversation transplant (different conversationId in AAD)', async () => {
    const aadConv1 = buildDmAad({ conversationId: 'conv-1', senderId: ALICE_ID, recipientId: BOB_ID })
    const aadConv2 = buildDmAad({ conversationId: 'conv-2', senderId: ALICE_ID, recipientId: BOB_ID })

    const keyAB = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V3)
    const cipher = await encrypt('conv 1 only', keyAB, KDF_VERSION_V3, aadConv1)

    await expect(decrypt(cipher, keyAB, aadConv2)).rejects.toThrow()
  })

  it('6. Rejects group recipient substitution (decrypting member B slot with member C recipientId)', async () => {
    const members = [
      { userId: ALICE_ID, publicKey: alice.pubHex },
      { userId: BOB_ID, publicKey: bob.pubHex },
      { userId: CHARLIE_ID, publicKey: charlie.pubHex },
    ]
    const payloads = await encryptForRecipients('for group', alice.priv, members, {
      conversationId: 'conv-group',
      senderId: ALICE_ID,
    })

    clearInMemoryKeyCache()
    const wrongRecipientAad = buildDmAad({
      conversationId: 'conv-group',
      senderId: ALICE_ID,
      recipientId: CHARLIE_ID,
    })
    await expect(
      decryptAutoVersion(payloads[BOB_ID], bob.priv, ALICE_ID, alice.pubHex, wrongRecipientAad)
    ).rejects.toThrow()
  })

  it('7. Fails closed when AAD is omitted on V3 encrypt or V3 decrypt', async () => {
    const keyAB = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V3)

    await expect(encrypt('no aad', keyAB, KDF_VERSION_V3)).rejects.toThrow(/AAD is required/)

    const aad = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })
    const cipher = await encrypt('with aad', keyAB, KDF_VERSION_V3, aad)

    await expect(decrypt(cipher, keyAB)).rejects.toThrow(/AAD is required/)
  })

  it('8. Rejects version-byte downgrade attack (rewriting 0x03 -> 0x02 to bypass AAD)', async () => {
    const aad = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })
    const keyAB = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V3)
    const cipherV3 = await encrypt('cannot downgrade', keyAB, KDF_VERSION_V3, aad)

    const tampered = base64ToBytes(cipherV3)
    tampered[0] = KDF_VERSION_V2
    const downgradedB64 = bytesToBase64(tampered)

    // Even without passing AAD, AES-GCM tag verification fails because ciphertext was authenticated with AAD
    await expect(decrypt(downgradedB64, keyAB)).rejects.toThrow()
  })

  it('9. Preserves backward-compatible decryption for V1 (0x01), V2 (0x02), and legacy (no version byte) ciphertexts with or without AAD', async () => {
    const dummyAad = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })

    // V1
    const keyV1 = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V1)
    const cipherV1 = await encrypt('v1 message', keyV1, KDF_VERSION_V1)
    expect(readKdfVersion(cipherV1)).toBe(KDF_VERSION_V1)
    expect(await decrypt(cipherV1, keyV1)).toBe('v1 message')
    expect(await decrypt(cipherV1, keyV1, dummyAad)).toBe('v1 message')

    // V2
    const keyV2 = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V2)
    const cipherV2 = await encrypt('v2 message', keyV2, KDF_VERSION_V2)
    expect(readKdfVersion(cipherV2)).toBe(KDF_VERSION_V2)
    expect(await decrypt(cipherV2, keyV2)).toBe('v2 message')
    expect(await decrypt(cipherV2, keyV2, dummyAad)).toBe('v2 message')

    // Legacy (no version byte, first byte != 0x01/0x02/0x03)
    const iv = new Uint8Array(12).fill(0x55)
    const encoded = new TextEncoder().encode('legacy message')
    const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keyV1, encoded)
    const legacyBytes = new Uint8Array(iv.length + ctBuf.byteLength)
    legacyBytes.set(iv, 0)
    legacyBytes.set(new Uint8Array(ctBuf), iv.length)
    const cipherLegacy = bytesToBase64(legacyBytes)
    expect(readKdfVersion(cipherLegacy)).toBeNull()
    expect(await decrypt(cipherLegacy, keyV1)).toBe('legacy message')
    expect(await decrypt(cipherLegacy, keyV1, dummyAad)).toBe('legacy message')
  })

  it('10. Rejects tampered ciphertext or IV (single bit flip)', async () => {
    const aad = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })
    const keyAB = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V3)
    const cipher = await encrypt('integrity check', keyAB, KDF_VERSION_V3, aad)

    // Flip 1 bit in IV (byte 2)
    const ivFlipped = base64ToBytes(cipher)
    ivFlipped[2] ^= 0x01
    await expect(decrypt(bytesToBase64(ivFlipped), keyAB, aad)).rejects.toThrow()

    // Flip 1 bit in ciphertext/tag (last byte)
    const ctFlipped = base64ToBytes(cipher)
    ctFlipped[ctFlipped.length - 1] ^= 0x01
    await expect(decrypt(bytesToBase64(ctFlipped), keyAB, aad)).rejects.toThrow()
  })

  it('11. Safely decrypts a legacy (no version byte) ciphertext whose 12-byte IV starts with 0x03', async () => {
    const aad = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })
    const keyV1 = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V1)

    const iv = new Uint8Array(12).fill(0x42)
    iv[0] = KDF_VERSION_V3 // 0x03 collision with V3 version byte
    const encoded = new TextEncoder().encode('legacy 0x03 iv message')
    const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keyV1, encoded)

    const legacyBytes = new Uint8Array(iv.length + ctBuf.byteLength)
    legacyBytes.set(iv, 0)
    legacyBytes.set(new Uint8Array(ctBuf), iv.length)
    const legacy0x03B64 = bytesToBase64(legacyBytes)

    expect(await decrypt(legacy0x03B64, keyV1, aad)).toBe('legacy 0x03 iv message')
  })

  it('12. Rejects version-byte stripping attack (removing leading 0x03 to force legacy AAD-less path)', async () => {
    const aad = buildDmAad({ conversationId: 'conv-ab', senderId: ALICE_ID, recipientId: BOB_ID })
    const keyAB = await computeSharedSecretForPeer(alice.priv, BOB_ID, bob.pubHex, KDF_VERSION_V3)
    const cipherV3 = await encrypt('cannot strip version byte', keyAB, KDF_VERSION_V3, aad)

    const stripped = base64ToBytes(cipherV3).slice(1)
    const strippedB64 = bytesToBase64(stripped)

    await expect(decrypt(strippedB64, keyAB)).rejects.toThrow()
    await expect(decrypt(strippedB64, keyAB, aad)).rejects.toThrow()
  })
})
