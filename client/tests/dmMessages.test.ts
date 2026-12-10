import { expect } from 'chai'
import express from 'express'
import http from 'http'
import fs from 'fs'
import path from 'path'
import {
  isActiveConversationParticipant,
  guardAndCreateShadowBlockedMessage,
  type ConversationSummary,
  type DmRateResult,
} from '../src/api/util/dmMessageGuards'

interface HarnessDeps {
  findConversation: (id: string) => Promise<ConversationSummary | null>
  isBlockedEitherDirection: (a: number, b: number) => Promise<boolean>
  findReplyTarget: (id: string) => Promise<{ conversationId: string } | null>
  checkDmRate: (senderId: number, recipientId: number) => Promise<DmRateResult>
  createMessage: (data: any) => Promise<any>
  sendGroupMessage: (args: any) => Promise<any>
}

async function withDmMessagesServer(
  deps: HarnessDeps,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express()
  app.use(express.json())
  app.post('/api/dm/messages', async (req, res) => {
    const { conversationId, senderId, encryptedPayload, recipientPayloads, contentType, replyToMessageId } = req.body
    const senderNum = Number(senderId)
    const conv = await deps.findConversation(conversationId)
    if (!isActiveConversationParticipant(conv, senderNum)) {
      return res.status(403).json({ error: 'Not a participant in this conversation' })
    }
    if (conv!.type === 'GROUP') {
      const msg = await deps.sendGroupMessage({ conversationId, senderId: senderNum, recipientPayloads })
      return res.json(msg)
    }
    const peer = conv!.participants.find((p) => p.userId !== senderNum)
    const isShadowBlocked = peer ? await deps.isBlockedEitherDirection(senderNum, peer.userId) : false
    if (isShadowBlocked && peer) {
      const outcome = await guardAndCreateShadowBlockedMessage(
        {
          conversationId,
          senderId: senderNum,
          peerUserId: peer.userId,
          encryptedPayload,
          contentType,
          replyToMessageId,
          verifiedSender: false,
        },
        {
          findReplyTarget: deps.findReplyTarget,
          checkDmRate: deps.checkDmRate,
          createMessage: deps.createMessage,
        },
      )
      if (outcome.status === 429) {
        res.set('Retry-After', outcome.retryAfter)
      }
      return res.status(outcome.status).json(outcome.body)
    }
    return res.status(200).json({ ok: true })
  })

  let server!: http.Server
  let baseUrl = ''
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })

  try {
    await fn(baseUrl)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  }
}

async function postDm(baseUrl: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/dm/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, headers: res.headers, json: await res.json() }
}

describe('POST /api/dm/messages participant check and shadow-block guards (A-1)', () => {
  it('1) rejects non-participant C sending to dm:A:B with 403 without calling block/rate/create', async () => {
    let blockCalls = 0
    let rateCalls = 0
    let createCalls = 0

    await withDmMessagesServer(
      {
        findConversation: async () => ({
          type: 'DM',
          participants: [{ userId: 10 }, { userId: 20 }],
        }),
        isBlockedEitherDirection: async () => { blockCalls++; return true },
        findReplyTarget: async () => null,
        checkDmRate: async () => { rateCalls++; return { allowed: true, warm: false, limit: 10, resetSeconds: 60 } },
        createMessage: async (d) => { createCalls++; return d },
        sendGroupMessage: async () => ({}),
      },
      async (baseUrl) => {
        const res = await postDm(baseUrl, {
          conversationId: 'dm:10:20',
          senderId: 30,
          encryptedPayload: '0xdeadbeef',
        })
        expect(res.status).to.equal(403)
        expect(res.json.error).to.equal('Not a participant in this conversation')
        expect(blockCalls).to.equal(0)
        expect(rateCalls).to.equal(0)
        expect(createCalls).to.equal(0)
      },
    )
  })

  it('2) returns uniform 403 for non-existent conversation ID (closes existence oracle)', async () => {
    await withDmMessagesServer(
      {
        findConversation: async () => null,
        isBlockedEitherDirection: async () => false,
        findReplyTarget: async () => null,
        checkDmRate: async () => ({ allowed: true, warm: false, limit: 10, resetSeconds: 60 }),
        createMessage: async (d) => d,
        sendGroupMessage: async () => ({}),
      },
      async (baseUrl) => {
        const res = await postDm(baseUrl, {
          conversationId: 'dm:100:200',
          senderId: 100,
          encryptedPayload: '0xdeadbeef',
        })
        expect(res.status).to.equal(403)
        expect(res.json.error).to.equal('Not a participant in this conversation')
      },
    )
  })

  it('3) rejects non-participant and departed (leftAt != null) member on GROUP conversation with 403 without calling sendGroupMessage', async () => {
    let groupSendCalls = 0

    await withDmMessagesServer(
      {
        findConversation: async () => ({
          type: 'GROUP',
          participants: [
            { userId: 10, leftAt: null },
            { userId: 20, leftAt: new Date('2026-01-01T00:00:00Z') },
          ],
        }),
        isBlockedEitherDirection: async () => false,
        findReplyTarget: async () => null,
        checkDmRate: async () => ({ allowed: true, warm: false, limit: 10, resetSeconds: 60 }),
        createMessage: async (d) => d,
        sendGroupMessage: async () => { groupSendCalls++; return { id: 'g1' } },
      },
      async (baseUrl) => {
        const nonMember = await postDm(baseUrl, {
          conversationId: 'grp:1',
          senderId: 99,
          recipientPayloads: { '10': '0x01' },
        })
        expect(nonMember.status).to.equal(403)

        const departed = await postDm(baseUrl, {
          conversationId: 'grp:1',
          senderId: 20,
          recipientPayloads: { '10': '0x01' },
        })
        expect(departed.status).to.equal(403)
        expect(groupSendCalls).to.equal(0)
      },
    )
  })

  it('4) rejects cross-conversation replyToMessageId on shadow-blocked path with 400 without creating message', async () => {
    let createCalls = 0

    await withDmMessagesServer(
      {
        findConversation: async () => ({
          type: 'DM',
          participants: [{ userId: 10 }, { userId: 20 }],
        }),
        isBlockedEitherDirection: async () => true,
        findReplyTarget: async () => ({ conversationId: 'dm:99:100' }),
        checkDmRate: async () => ({ allowed: true, warm: false, limit: 10, resetSeconds: 60 }),
        createMessage: async (d) => { createCalls++; return d },
        sendGroupMessage: async () => ({}),
      },
      async (baseUrl) => {
        const res = await postDm(baseUrl, {
          conversationId: 'dm:10:20',
          senderId: 10,
          encryptedPayload: '0xdeadbeef',
          replyToMessageId: 'msg-from-other-conv',
        })
        expect(res.status).to.equal(400)
        expect(res.json.error).to.equal('Reply target not found in this conversation')
        expect(createCalls).to.equal(0)
      },
    )
  })

  it('5) enforces checkDmRate on shadow-blocked path (429 with Retry-After) and allows valid shadow-blocked send with 200', async () => {
    let allowRate = false
    let createCalls = 0

    await withDmMessagesServer(
      {
        findConversation: async () => ({
          type: 'DM',
          participants: [{ userId: 10 }, { userId: 20 }],
        }),
        isBlockedEitherDirection: async () => true,
        findReplyTarget: async () => ({ conversationId: 'dm:10:20' }),
        checkDmRate: async () => ({ allowed: allowRate, warm: false, limit: 10, resetSeconds: 1800 }),
        createMessage: async (d) => { createCalls++; return { id: 'msg-1', ...d } },
        sendGroupMessage: async () => ({}),
      },
      async (baseUrl) => {
        // Rate limit exceeded -> 429 DM_RATE_LIMIT + Retry-After, no DB write
        const limited = await postDm(baseUrl, {
          conversationId: 'dm:10:20',
          senderId: 10,
          encryptedPayload: '0xdeadbeef',
          replyToMessageId: 'msg-same-conv',
        })
        expect(limited.status).to.equal(429)
        expect(limited.headers.get('retry-after')).to.equal('1800')
        expect(limited.json.error).to.equal('DM_RATE_LIMIT')
        expect(createCalls).to.equal(0)

        // Within rate limit and valid reply target -> 200 with shadowBlocked: true
        allowRate = true
        const allowed = await postDm(baseUrl, {
          conversationId: 'dm:10:20',
          senderId: 10,
          encryptedPayload: '0xdeadbeef',
          replyToMessageId: 'msg-same-conv',
        })
        expect(allowed.status).to.equal(200)
        expect(allowed.json.shadowBlocked).to.equal(true)
        expect(createCalls).to.equal(1)
      },
    )
  })

  it('6) verifies routes/dm.ts wires isActiveConversationParticipant and guardAndCreateShadowBlockedMessage', () => {
    const dmSrc = fs.readFileSync(path.resolve(__dirname, '../src/api/routes/dm.ts'), 'utf8')
    expect(dmSrc).to.include('isActiveConversationParticipant(conv, senderNum)')
    expect(dmSrc).to.include('guardAndCreateShadowBlockedMessage(')
  })

  describe('actual routes/dm.ts POST /messages handler wiring', () => {
    let savedNetworkId: string | undefined
    let origRedisConnect: any
    let RedisClass: any
    let dmRouter: any
    let prismaRef: any

    before(async () => {
      savedNetworkId = process.env.NETWORK_ID
      process.env.NETWORK_ID = process.env.NETWORK_ID || '1'
      // Prevent ioredis opened by transitive imports (sessionStore / dmRateLimit)
      // from dialing 127.0.0.1:6379 or keeping the event loop alive without --exit.
      RedisClass = (await import('ioredis')).default
      origRedisConnect = RedisClass.prototype.connect
      RedisClass.prototype.connect = async function () { return undefined }

      const dmMod = await import('../src/api/routes/dm')
      const prismaMod = await import('../src/prismaClient')
      dmRouter = dmMod.default
      prismaRef = prismaMod.prisma
    })

    after(() => {
      if (RedisClass && origRedisConnect) {
        RedisClass.prototype.connect = origRedisConnect
      }
      if (savedNetworkId === undefined) delete process.env.NETWORK_ID
      else process.env.NETWORK_ID = savedNetworkId
    })

    function getPostMessagesHandler(router: any): (req: any, res: any) => Promise<any> {
      const layer = router.stack.find(
        (l: any) => l.route?.path === '/messages' && l.route?.methods?.post,
      )
      if (!layer) throw new Error('POST /messages route not found on dmRouter')
      const routeStack = layer.route.stack
      return routeStack[routeStack.length - 1].handle
    }

    function makeMockRes() {
      let statusCode = 200
      let body: any = undefined
      const headers: Record<string, string> = {}
      const res: any = {
        status(code: number) {
          statusCode = code
          return res
        },
        json(payload: any) {
          body = payload
          return res
        },
        set(k: string, v: string) {
          headers[k.toLowerCase()] = v
          return res
        },
      }
      return { res, getStatus: () => statusCode, getBody: () => body, headers }
    }

    it('7) blocks non-participant senderId=3 on existing dm:1:2 with 403 via actual POST /messages handler without calling prisma.message.create', async () => {
      const handler = getPostMessagesHandler(dmRouter)

      const origFindUnique = prismaRef.conversation.findUnique
      const origCreate = prismaRef.message.create
      let createCalls = 0

      prismaRef.conversation.findUnique = async () => ({
        type: 'DM',
        participants: [{ userId: 1, leftAt: null }, { userId: 2, leftAt: null }],
      })
      prismaRef.message.create = async () => {
        createCalls++
        return {}
      }

      try {
        const mockRes = makeMockRes()
        await handler(
          {
            body: {
              conversationId: 'dm:1:2',
              senderId: 3,
              encryptedPayload: '0xdeadbeef',
            },
          },
          mockRes.res,
        )
        expect(mockRes.getStatus()).to.equal(403)
        expect(mockRes.getBody()).to.deep.equal({ error: 'Not a participant in this conversation' })
        expect(createCalls).to.equal(0)
      } finally {
        prismaRef.conversation.findUnique = origFindUnique
        prismaRef.message.create = origCreate
      }
    })

    it('8) returns identical 403 for non-existent dm:100:200 via actual POST /messages handler', async () => {
      const handler = getPostMessagesHandler(dmRouter)

      const origFindUnique = prismaRef.conversation.findUnique
      const origCreate = prismaRef.message.create
      let createCalls = 0

      prismaRef.conversation.findUnique = async () => null
      prismaRef.message.create = async () => {
        createCalls++
        return {}
      }

      try {
        const mockRes = makeMockRes()
        await handler(
          {
            body: {
              conversationId: 'dm:100:200',
              senderId: 3,
              encryptedPayload: '0xdeadbeef',
            },
          },
          mockRes.res,
        )
        expect(mockRes.getStatus()).to.equal(403)
        expect(mockRes.getBody()).to.deep.equal({ error: 'Not a participant in this conversation' })
        expect(createCalls).to.equal(0)
      } finally {
        prismaRef.conversation.findUnique = origFindUnique
        prismaRef.message.create = origCreate
      }
    })
  })
})
