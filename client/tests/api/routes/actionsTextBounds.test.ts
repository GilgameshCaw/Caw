import { expect } from 'chai'
import { ethers } from 'ethers'
import express from 'express'
import type http from 'http'
import Redis from 'ioredis'
import SmlTxt from 'smltxt'

// Track top-level ioredis clients instantiated by imported modules so Mocha
// exits naturally without --exit.
const trackedRedisClients = new Set<Redis>()
const originalRedisConnect = Redis.prototype.connect
Redis.prototype.connect = function (this: Redis, ...args: any[]) {
  if (!trackedRedisClients.has(this)) {
    trackedRedisClients.add(this)
    this.on('error', () => {})
  }
  return originalRedisConnect.apply(this, args as [])
}

const DOMAIN = {
  name: 'CawActions',
  version: '1',
  chainId: 84532,
  verifyingContract: '0x0000000000000000000000000000000000000001',
}

const TYPES = {
  ActionData: [
    { name: 'actionType', type: 'uint8' },
    { name: 'senderId', type: 'uint32' },
    { name: 'receiverId', type: 'uint32' },
    { name: 'receiverCawonce', type: 'uint32' },
    { name: 'networkId', type: 'uint32' },
    { name: 'cawonce', type: 'uint32' },
    { name: 'recipients', type: 'uint32[]' },
    { name: 'amounts', type: 'uint64[]' },
    { name: 'text', type: 'bytes' },
  ],
}

describe('POST /api/actions & /api/actions/batch text bounds and post-auth decompression', () => {
  let server: http.Server
  let baseUrl: string
  let prismaRef: any
  let savedUserFindUnique: any
  let savedSessionKeyFindUnique: any
  let savedDecompress: any
  let userFindUniqueCalls = 0
  let decompressCalls = 0

  before(async () => {
    savedDecompress = SmlTxt.prototype.decompress
    SmlTxt.prototype.decompress = function (this: SmlTxt, ...args: any[]) {
      decompressCalls++
      return savedDecompress.apply(this, args as [Uint8Array])
    }

    const prismaMod = await import('../../../src/prismaClient')
    prismaRef = prismaMod.prisma
    savedUserFindUnique = prismaRef.user.findUnique
    prismaRef.user.findUnique = async ({ where }: any) => {
      userFindUniqueCalls++
      if (where?.tokenId === 10) {
        return {
          tokenId: 10,
          username: 'alice',
          address: '0x00000000000000000000000000000000000000aa',
        }
      }
      return null
    }
    savedSessionKeyFindUnique = prismaRef.sessionKey.findUnique
    prismaRef.sessionKey.findUnique = async () => ({
      revokedAt: new Date('2026-01-01T00:00:00Z'),
      expiry: 0,
      scopeBitmap: 0,
    })

    const { default: actionsRouter } = await import('../../../src/api/routes/actions')
    const app = express()
    app.use(express.json({ limit: '6mb' }))
    app.use('/api/actions', actionsRouter)

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  beforeEach(() => {
    userFindUniqueCalls = 0
    decompressCalls = 0
  })

  after(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    }
    if (prismaRef && savedUserFindUnique) {
      prismaRef.user.findUnique = savedUserFindUnique
    }
    if (prismaRef && savedSessionKeyFindUnique) {
      prismaRef.sessionKey.findUnique = savedSessionKeyFindUnique
    }
    if (savedDecompress) {
      SmlTxt.prototype.decompress = savedDecompress
    }
    for (const client of trackedRedisClients) {
      client.disconnect()
    }
    trackedRedisClients.clear()
    Redis.prototype.connect = originalRedisConnect
  })

  it('POST /api/actions rejects 421-byte compressed hex with 400 before any Prisma lookup or smltxt.decompress', async () => {
    const oversizedHex = '0x' + 'ab'.repeat(421)
    const res = await fetch(`${baseUrl}/api/actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          actionType: 1,
          senderId: 10,
          receiverId: 0,
          receiverCawonce: 0,
          networkId: 1,
          cawonce: 1,
          recipients: [],
          amounts: [],
          text: oversizedHex,
        },
        domain: DOMAIN,
        types: TYPES,
        signature: '0x' + '11'.repeat(65),
      }),
    })

    expect(res.status).to.equal(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).to.include('421 > 420')
    expect(userFindUniqueCalls).to.equal(0)
    expect(decompressCalls).to.equal(0)
  })

  it('POST /api/actions/batch rejects batch when 2nd action has 421-byte hex with 400 before DB or smltxt.decompress', async () => {
    const oversizedHex = '0x' + 'cd'.repeat(421)
    const res = await fetch(`${baseUrl}/api/actions/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actions: [
          {
            data: {
              actionType: 1,
              senderId: 10,
              receiverId: 0,
              receiverCawonce: 0,
              networkId: 1,
              cawonce: 1,
              recipients: [],
              amounts: [],
              text: '0x01020304',
            },
            signature: '0x' + '11'.repeat(65),
          },
          {
            data: {
              actionType: 1,
              senderId: 10,
              receiverId: 0,
              receiverCawonce: 0,
              networkId: 1,
              cawonce: 2,
              recipients: [],
              amounts: [],
              text: oversizedHex,
            },
            signature: '0x' + '22'.repeat(65),
          },
        ],
      }),
    })

    expect(res.status).to.equal(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).to.include('421 > 420')
    expect(userFindUniqueCalls).to.equal(0)
    expect(decompressCalls).to.equal(0)
  })

  it('POST /api/actions returns 403 for unauthorized signer without ever calling smltxt.decompress', async () => {
    const unauthorizedWallet = ethers.Wallet.createRandom()
    const actionData = {
      actionType: 0,
      senderId: 10,
      receiverId: 0,
      receiverCawonce: 0,
      networkId: 1,
      cawonce: 1,
      recipients: [],
      amounts: [],
      text: '0x01020304',
    }
    const signature = await unauthorizedWallet.signTypedData(DOMAIN, TYPES, actionData)

    const res = await fetch(`${baseUrl}/api/actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: actionData,
        domain: DOMAIN,
        types: TYPES,
        signature,
      }),
    })

    expect(res.status).to.equal(403)
    expect(userFindUniqueCalls).to.equal(1)
    expect(decompressCalls).to.equal(0)
  })
})
