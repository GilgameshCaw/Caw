/**
 * groupParticipants.test.ts
 *
 * Real-crypto regression suite covering departed/removed group members:
 *   1. Past DM decryption after member leaves
 *   2. Past DM decryption after owner removes member
 *   3. Past encrypted attachment (image/video) decryption from departed member
 *   4. New DM send / edit / live-incoming never includes departed member
 *   5. Active members list UI excludes departed member
 *   6. Past DM sender name/displayName resolution for departed member
 *   7. Member re-join restores active status without duplicates
 *   8. 1:1 DM preserves legacy otherParticipants shape & decryption
 */

import { describe, it, expect, beforeAll } from 'vitest'
import { bytesToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  deriveKeyPair,
  clearKeyCache,
  encryptForRecipients,
  decrypt,
  computeSharedSecretForPeer,
  generateRandomAesKey,
  sealKeyForRecipients,
  unsealAttachmentKey,
  encryptBinary,
  decryptBinary,
} from '~/services/DmCryptoService'
import {
  buildGroupParticipants,
  buildGroupContext,
  resolveSenderParticipant,
  resolveHistoricalSenderKey,
  type RawConversationParticipant,
} from './groupParticipants'

interface TestIdentity {
  userId: number
  username: string
  displayName: string
  privateKey: Uint8Array
  publicKeyHex: string
}

async function createIdentity(userId: number, username: string, displayName: string, fillByte: number): Promise<TestIdentity> {
  const seed = new Uint8Array(32).fill(fillByte)
  const acct = privateKeyToAccount(bytesToHex(seed))
  const sign = (msg: string): Promise<string> =>
    acct.signMessage({ message: msg }).then(s => s as string)
  clearKeyCache(userId)
  const kp = await deriveKeyPair(sign, userId, username)
  const privateKeyCopy = new Uint8Array(kp.privateKey)
  clearKeyCache(userId)
  return {
    userId,
    username,
    displayName,
    privateKey: privateKeyCopy,
    publicKeyHex: kp.publicKeyHex,
  }
}

function toRawParticipant(
  id: TestIdentity,
  opts: { leftAt?: string | null; role?: 'OWNER' | 'MEMBER' } = {},
): RawConversationParticipant {
  return {
    userId: id.userId,
    leftAt: opts.leftAt ?? null,
    role: opts.role ?? 'MEMBER',
    identity: {
      publicKey: id.publicKeyHex,
      user: {
        username: id.username,
        displayName: id.displayName,
        avatarUrl: `https://example.com/${id.username}.png`,
      },
    },
  }
}

describe('groupParticipants — departed member decryption & active-member isolation', () => {
  let alice: TestIdentity // remaining owner
  let bob: TestIdentity   // departed/removed member
  let carol: TestIdentity // remaining member

  beforeAll(async () => {
    alice = await createIdentity(101, 'alice', 'Alice Owner', 0x11)
    bob = await createIdentity(102, 'bob', 'Bob Departed', 0x22)
    carol = await createIdentity(103, 'carol', 'Carol Active', 0x33)
  })

  it('1. decrypts past group DM sent by a member who later left (leftAt set)', async () => {
    // Before Bob leaves, Bob encrypts a group message for Alice, Bob, Carol.
    const initialMembers = [
      { userId: alice.userId, publicKey: alice.publicKeyHex },
      { userId: bob.userId, publicKey: bob.publicKeyHex },
      { userId: carol.userId, publicKey: carol.publicKeyHex },
    ]
    const recipientPayloads = await encryptForRecipients(
      'Hello from Bob before leaving',
      bob.privateKey,
      initialMembers,
    )

    // Bob leaves the group (leftAt populated).
    const rawParticipants = [
      toRawParticipant(alice, { role: 'OWNER' }),
      toRawParticipant(bob, { leftAt: '2026-12-14T10:00:00.000Z' }),
      toRawParticipant(carol),
    ]
    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])
    const groupCtx = buildGroupContext({
      type: 'GROUP',
      participants: activeParticipants,
      allParticipants,
    })

    // Alice resolves Bob's key via historical decryptMembers and decrypts Bob's past DM.
    clearKeyCache()
    const senderKey = resolveHistoricalSenderKey(groupCtx, bob.userId)
    expect(senderKey?.publicKey).toBe(bob.publicKeyHex)
    const pairKey = await computeSharedSecretForPeer(alice.privateKey, senderKey!.userId, senderKey!.publicKey)
    const plaintext = await decrypt(recipientPayloads[alice.userId], pairKey)
    expect(plaintext).toBe('Hello from Bob before leaving')
  })

  it('2. decrypts past group DM sent by a member removed by the owner (leftAt set)', async () => {
    const initialMembers = [
      { userId: alice.userId, publicKey: alice.publicKeyHex },
      { userId: bob.userId, publicKey: bob.publicKeyHex },
      { userId: carol.userId, publicKey: carol.publicKeyHex },
    ]
    const recipientPayloads = await encryptForRecipients(
      'Message before owner removal',
      bob.privateKey,
      initialMembers,
    )

    const rawParticipants = [
      toRawParticipant(alice, { role: 'OWNER' }),
      toRawParticipant(bob, { leftAt: '2026-12-14T11:00:00.000Z' }),
      toRawParticipant(carol),
    ]
    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])
    const groupCtx = buildGroupContext({
      type: 'GROUP',
      participants: activeParticipants,
      allParticipants,
    })

    clearKeyCache()
    const senderKey = resolveHistoricalSenderKey(groupCtx, bob.userId)
    expect(senderKey).toBeDefined()
    const pairKey = await computeSharedSecretForPeer(carol.privateKey, senderKey!.userId, senderKey!.publicKey)
    const plaintext = await decrypt(recipientPayloads[carol.userId], pairKey)
    expect(plaintext).toBe('Message before owner removal')
  })

  it('3. resolves senderPublicKey from allParticipants and decrypts past encrypted attachment from departed member', async () => {
    const { raw: rawAttachmentKey, key: attachmentKey } = await generateRandomAesKey()
    const rawMedia = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const encryptedMedia = await encryptBinary(rawMedia, attachmentKey)

    // Bob seals attachmentKey for Alice and Carol
    clearKeyCache()
    const sealedKeys = await sealKeyForRecipients(rawAttachmentKey, bob.privateKey, [
      { userId: alice.userId, publicKey: alice.publicKeyHex },
      { userId: carol.userId, publicKey: carol.publicKeyHex },
    ])
    const sealedForAlice = sealedKeys[alice.userId]

    // Bob leaves
    const rawParticipants = [
      toRawParticipant(alice, { role: 'OWNER' }),
      toRawParticipant(bob, { leftAt: '2026-12-14T10:00:00.000Z' }),
      toRawParticipant(carol),
    ]
    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])
    const conv = { participants: activeParticipants, allParticipants }

    // Alice resolves Bob's senderPublicKey via resolveSenderParticipant (allParticipants)
    clearKeyCache()
    const sender = resolveSenderParticipant(conv, bob.userId)
    expect(sender?.publicKey).toBe(bob.publicKeyHex)

    const aliceBobKey = await computeSharedSecretForPeer(alice.privateKey, bob.userId, sender!.publicKey!)
    const unsealedKey = await unsealAttachmentKey(sealedForAlice, aliceBobKey)
    const decryptedMedia = await decryptBinary(encryptedMedia, unsealedKey)
    expect(Array.from(decryptedMedia)).toEqual(Array.from(rawMedia))
  })

  it('4. excludes departed member from groupContext.members so new sends/edits/live-incoming never include departed user', async () => {
    const rawParticipants = [
      toRawParticipant(alice, { role: 'OWNER' }),
      toRawParticipant(bob, { leftAt: '2026-12-14T10:00:00.000Z' }),
      toRawParticipant(carol),
    ]
    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])
    const groupCtx = buildGroupContext({
      type: 'GROUP',
      participants: activeParticipants,
      allParticipants,
    })!

    // Active members list used for sendMessage, editMessage, and live addIncomingMessage
    expect(groupCtx.members.map(m => m.userId)).toEqual([alice.userId, carol.userId])
    expect(groupCtx.members.find(m => m.userId === bob.userId)).toBeUndefined()

    // New send / edit encrypts ONLY for active groupCtx.members
    const newPayloads = await encryptForRecipients('Secret after Bob left', alice.privateKey, groupCtx.members)
    expect(newPayloads[alice.userId]).toBeTruthy()
    expect(newPayloads[carol.userId]).toBeTruthy()
    expect(newPayloads[bob.userId]).toBeUndefined()
  })

  it('5. activeParticipants (conversation.participants for members list UI) excludes departed members', () => {
    const rawParticipants = [
      toRawParticipant(alice, { role: 'OWNER' }),
      toRawParticipant(bob, { leftAt: '2026-12-14T10:00:00.000Z' }),
      toRawParticipant(carol),
    ]
    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])

    expect(activeParticipants.map(p => p.userId)).toEqual([alice.userId, carol.userId])
    expect(allParticipants.map(p => p.userId)).toEqual([alice.userId, bob.userId, carol.userId])
  })

  it('6. resolves departed member username and displayName for past messages', () => {
    const rawParticipants = [
      toRawParticipant(alice, { role: 'OWNER' }),
      toRawParticipant(bob, { leftAt: '2026-12-14T10:00:00.000Z' }),
      toRawParticipant(carol),
    ]
    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])
    const sender = resolveSenderParticipant({ participants: activeParticipants, allParticipants }, bob.userId)

    expect(sender?.identity.user.username).toBe('bob')
    expect(sender?.identity.user.displayName).toBe('Bob Departed')
  })

  it('7. handles member re-join (leftAt: null) as active without duplicating records', () => {
    const rawParticipants = [
      toRawParticipant(alice, { role: 'OWNER' }),
      toRawParticipant(bob, { leftAt: '2026-12-14T10:00:00.000Z' }),
      toRawParticipant(bob, { leftAt: null }), // Bob re-joined
      toRawParticipant(carol),
    ]
    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])
    const groupCtx = buildGroupContext({
      type: 'GROUP',
      participants: activeParticipants,
      allParticipants,
    })!

    expect(activeParticipants.map(p => p.userId)).toEqual([alice.userId, bob.userId, carol.userId])
    expect(allParticipants.map(p => p.userId)).toEqual([alice.userId, bob.userId, carol.userId])
    expect(groupCtx.members.map(m => m.userId)).toEqual([alice.userId, bob.userId, carol.userId])
  })

  it('8. preserves legacy otherParticipants shape and undefined groupContext for 1:1 DMs', () => {
    const rawParticipants = [toRawParticipant(alice), toRawParticipant(bob)]
    const otherParticipants = [toRawParticipant(bob)]
    const { activeParticipants, allParticipants } = buildGroupParticipants(
      rawParticipants,
      false,
      otherParticipants,
    )

    expect(activeParticipants.map(p => p.userId)).toEqual([bob.userId])
    expect(allParticipants).toEqual(activeParticipants)
    expect(
      buildGroupContext({
        type: 'DM',
        participants: activeParticipants,
        allParticipants,
      }),
    ).toBeUndefined()
  })

  it('9. excludes departed members with empty, whitespace-only, or null publicKey without throwing', () => {
    const rawParticipants: RawConversationParticipant[] = [
      toRawParticipant(alice, { role: 'OWNER' }),
      {
        userId: 201,
        leftAt: '2026-12-14T10:00:00.000Z',
        role: 'MEMBER',
        identity: { publicKey: '', user: { username: 'empty_pk' } },
      },
      {
        userId: 202,
        leftAt: '2026-12-14T10:00:00.000Z',
        role: 'MEMBER',
        identity: { publicKey: '   ', user: { username: 'ws_pk' } },
      },
      {
        userId: 203,
        leftAt: '2026-12-14T10:00:00.000Z',
        role: 'MEMBER',
        identity: { publicKey: null, user: { username: 'null_pk' } },
      },
    ]

    const { activeParticipants, allParticipants } = buildGroupParticipants(rawParticipants, true, [])
    const groupCtx = buildGroupContext({
      type: 'GROUP',
      participants: activeParticipants,
      allParticipants,
    })!

    expect(groupCtx.members.map(m => m.userId)).toEqual([alice.userId])
    expect(groupCtx.decryptMembers?.map(m => m.userId)).toEqual([alice.userId])
    expect(resolveHistoricalSenderKey(groupCtx, 201)).toBeUndefined()
    expect(resolveHistoricalSenderKey(groupCtx, 202)).toBeUndefined()
    expect(resolveHistoricalSenderKey(groupCtx, 203)).toBeUndefined()
    // Sender metadata is still safely resolved for UI display
    expect(resolveSenderParticipant({ participants: activeParticipants, allParticipants }, 201)?.identity.user.username).toBe('empty_pk')
  })
})
