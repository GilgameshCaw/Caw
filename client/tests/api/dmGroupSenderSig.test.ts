import assert from 'node:assert/strict'
import http from 'node:http'
import Module from 'node:module'
import express from 'express'
import { ethers } from 'ethers'
import { canonicalizeDmSenderEnvelope } from '../../src/api/dmSenderSig'

describe('group DM senderSig and verifiedSender persistence', () => {
  const CONV_ID = 'conv-group-1'
  const SENDER_ID = 10
  const MEMBER_B_ID = 20
  const TIMESTAMP = 1733875200000

  const senderSk = new ethers.SigningKey('0x' + '11'.repeat(32))
  const senderPubKeyHex = senderSk.compressedPublicKey.slice(2)
  const attackerSk = new ethers.SigningKey('0x' + '22'.repeat(32))

  function signGroupEnvelope(
    sk: ethers.SigningKey,
    selfCiphertext: string,
    overrides?: { conversationId?: string; senderId?: number; recipientId?: number; contentType?: string; timestamp?: number }
  ): string {
    const canonical = canonicalizeDmSenderEnvelope({
      encryptedPayload: selfCiphertext,
      senderId: overrides?.senderId ?? SENDER_ID,
      recipientId: overrides?.recipientId ?? 0,
      conversationId: overrides?.conversationId ?? CONV_ID,
      contentType: overrides?.contentType ?? 'text',
      timestamp: overrides?.timestamp ?? TIMESTAMP,
    })
    const hash = ethers.keccak256(ethers.toUtf8Bytes(canonical))
    return sk.sign(hash).serialized
  }

  let server: http.Server | null = null
  let baseUrl = ''
  let origLoad: any = null
  let savedNetworkId: string | undefined
  const loadedPaths: string[] = []
  let capturedCreateData: any[] = []

  before(async () => {
    savedNetworkId = process.env.NETWORK_ID
    process.env.NETWORK_ID = '1'

    const mockTx = {
      conversationParticipant: {
        findUnique: async ({ where }: any) => {
          const uid = where?.conversationId_userId?.userId
          if (uid === SENDER_ID || uid === MEMBER_B_ID) {
            return { id: `part-${uid}`, conversationId: CONV_ID, userId: uid, role: 'MEMBER', leftAt: null }
          }
          return null
        },
        findMany: async () => [{ userId: SENDER_ID }, { userId: MEMBER_B_ID }],
        updateMany: async () => ({ count: 1 }),
      },
      message: {
        create: async ({ data }: any) => {
          capturedCreateData.push(data)
          return {
            id: `msg-${capturedCreateData.length}`,
            ...data,
            createdAt: new Date(TIMESTAMP),
            sender: { user: { tokenId: SENDER_ID, username: 'alice' } },
          }
        },
      },
      messageRecipientPayload: {
        createMany: async () => ({ count: 2 }),
      },
      conversation: {
        findUnique: async () => ({ id: CONV_ID, type: 'GROUP' }),
        update: async () => ({ id: CONV_ID }),
      },
    }

    const mockPrisma = {
      prisma: {
        dmIdentity: {
          findUnique: async ({ where }: any) => {
            if (where?.userId === SENDER_ID) {
              return { publicKey: senderPubKeyHex }
            }
            return null
          },
        },
        conversation: {
          findUnique: async () => ({
            id: CONV_ID,
            type: 'GROUP',
            participants: [{ userId: SENDER_ID }, { userId: MEMBER_B_ID }],
          }),
        },
        $transaction: async (fn: (tx: any) => Promise<any>) => fn(mockTx),
      },
    }

    class MockRedis {
      on() { return this }
      disconnect() {}
      quit() { return Promise.resolve('OK') }
    }

    const mod = Module as any
    origLoad = mod._load
    mod._load = function patchedLoad(request: string, parent: any, isMain: boolean) {
      if (request === 'ioredis') return MockRedis
      if (request.endsWith('/prismaClient') || request === '../../prismaClient') return mockPrisma
      if (request === '../middleware/auth') {
        return { requireAuth: () => (_req: any, _res: any, next: any) => next() }
      }
      if (request === '../../services/DmService') return { default: {} }
      if (request === '../../services/DmService/websocket') {
        return { __esModule: true, default: { broadcastMessage: () => {} } }
      }
      if (request === '../shared/blockUtils') {
        return { isBlockedEitherDirection: async () => false, getBlockedUserIds: async () => new Set() }
      }
      if (request === '../../services/DmRelayService') {
        return {
          relayDmToPeers: async () => {},
          relayDmIdentityToPeers: async () => {},
          canonicalizeIdentityEnvelope: () => '',
        }
      }
      if (request === '../../services/InstanceRegistryService/envelopeCrypto') {
        return { recoverAddressFromCanonical: () => '' }
      }
      if (request === '../../services/InstanceRegistryService') {
        return { getPeers: async () => [] }
      }
      if (request === '../dmRateLimit') {
        return { checkDmRate: async () => ({ allowed: true }) }
      }
      return origLoad.call(this, request, parent, isMain)
    }

    const groupServicePath = require.resolve('../../src/services/DmService/groupService')
    const dmRoutePath = require.resolve('../../src/api/routes/dm')
    loadedPaths.push(groupServicePath, dmRoutePath)
    delete require.cache[groupServicePath]
    delete require.cache[dmRoutePath]

    const dmRouter = require(dmRoutePath).default
    const app = express()
    app.use(express.json())
    app.use('/api/dm', dmRouter)

    server = http.createServer(app)
    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server')
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  after(async () => {
    if (origLoad) {
      ;(Module as any)._load = origLoad
      origLoad = null
    }
    for (const p of loadedPaths) {
      delete require.cache[p]
    }
    if (savedNetworkId === undefined) delete process.env.NETWORK_ID
    else process.env.NETWORK_ID = savedNetworkId

    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()))
      })
      server = null
    }
  })

  beforeEach(() => {
    capturedCreateData = []
  })

  async function postGroupMessage(body: Record<string, unknown>) {
    const res = await fetch(`${baseUrl}/api/dm/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = await res.json()
    return { status: res.status, body: json }
  }

  it('persists verifiedSender: true and senderSig for a valid group senderSig', async () => {
    const recipientPayloads = {
      [SENDER_ID]: 'ciphertext-for-self',
      [MEMBER_B_ID]: 'ciphertext-for-member-b',
    }
    const senderSig = signGroupEnvelope(senderSk, recipientPayloads[SENDER_ID])

    const res = await postGroupMessage({
      conversationId: CONV_ID,
      senderId: SENDER_ID,
      recipientPayloads,
      contentType: 'text',
      senderSig,
      timestamp: TIMESTAMP,
    })

    assert.equal(res.status, 200)
    assert.equal(capturedCreateData.length, 1)
    assert.equal(capturedCreateData[0].senderSig, senderSig)
    assert.equal(capturedCreateData[0].verifiedSender, true)
  })

  it('persists verifiedSender: false and senderSig for a forged or invalid senderSig', async () => {
    const recipientPayloads = {
      [SENDER_ID]: 'ciphertext-for-self',
      [MEMBER_B_ID]: 'ciphertext-for-member-b',
    }
    const forgedSig = signGroupEnvelope(attackerSk, recipientPayloads[SENDER_ID])

    const res = await postGroupMessage({
      conversationId: CONV_ID,
      senderId: SENDER_ID,
      recipientPayloads,
      contentType: 'text',
      senderSig: forgedSig,
      timestamp: TIMESTAMP,
    })

    assert.equal(res.status, 200)
    assert.equal(capturedCreateData.length, 1)
    assert.equal(capturedCreateData[0].senderSig, forgedSig)
    assert.equal(capturedCreateData[0].verifiedSender, false)
  })

  it('persists senderSig: null and verifiedSender: null when senderSig is omitted', async () => {
    const recipientPayloads = {
      [SENDER_ID]: 'ciphertext-for-self',
      [MEMBER_B_ID]: 'ciphertext-for-member-b',
    }

    const res = await postGroupMessage({
      conversationId: CONV_ID,
      senderId: SENDER_ID,
      recipientPayloads,
      contentType: 'text',
      timestamp: TIMESTAMP,
    })

    assert.equal(res.status, 200)
    assert.equal(capturedCreateData.length, 1)
    assert.equal(capturedCreateData[0].senderSig, null)
    assert.equal(capturedCreateData[0].verifiedSender, null)
  })
})
