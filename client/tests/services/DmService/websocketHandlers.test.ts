import http from 'http'
import { expect } from 'chai'
import { Server as SocketIOServer } from 'socket.io'
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client'
import {
  registerSocketHandlers,
  joinUserConversationsForSocket,
  type DmWsDbDeps,
  type DmWsSocketLike,
} from '../../../src/services/DmService/websocketHandlers'

let socketSeq = 0

function makeMockSocket() {
  const handlers = new Map<string, (...args: any[]) => any>()
  const joined: string[] = []
  const left: string[] = []
  const emitted: Array<{ room: string; event: string; data: any }> = []

  const socket: DmWsSocketLike = {
    id: `sock-${++socketSeq}`,
    userId: 42,
    username: 'alice',
    on(event, listener) {
      handlers.set(event, listener)
      return socket
    },
    join(room) {
      joined.push(room)
    },
    leave(room) {
      left.push(room)
    },
    to(room) {
      return {
        emit(event, data) {
          emitted.push({ room, event, data })
        },
      }
    },
  }

  return { socket, handlers, joined, left, emitted }
}

function makeMockDb(overrides?: {
  findUnique?: (args: any) => Promise<any>
  findManyParticipants?: (args: any) => Promise<Array<{ conversationId: string }>>
  findManyMessages?: (args: any) => Promise<Array<{ id: string; conversationId: string; senderId: number }>>
  createManyReceipts?: (args: any) => Promise<any>
}): DmWsDbDeps {
  return {
    conversationParticipant: {
      findUnique: overrides?.findUnique ?? (async () => ({ conversationId: 'dm:1:2', userId: 42 })),
      findMany: overrides?.findManyParticipants ?? (async () => []),
    },
    message: {
      findMany: overrides?.findManyMessages ?? (async () => []),
    },
    messageReceipt: {
      createMany: overrides?.createManyReceipts ?? (async () => ({ count: 0 })),
    },
  }
}

describe('DmWebSocketService payload validation & error guards (M8-1)', () => {
  it('(1) typing ignores malformed payloads without throwing or emitting user-typing', () => {
    const { socket, handlers, emitted } = makeMockSocket()
    registerSocketHandlers(socket, { db: makeMockDb(), consumeToken: () => true, emitToUser: () => {} })
    const onTyping = handlers.get('typing')!

    const invalidPayloads: any[] = [null, undefined, {}, { conversationId: 123 }, { conversationId: '' }]
    for (const payload of invalidPayloads) {
      expect(() => onTyping(payload)).to.not.throw()
    }
    expect(emitted).to.have.lengthOf(0)
  })

  it('(2) typing rejects non-boolean isTyping and emits user-typing for strict boolean true/false', () => {
    const { socket, handlers, emitted } = makeMockSocket()
    registerSocketHandlers(socket, { db: makeMockDb(), consumeToken: () => true, emitToUser: () => {} })
    const onTyping = handlers.get('typing')!

    // Non-boolean isTyping values must be dropped
    for (const badIsTyping of ['false', 'true', undefined, null, {}, 0, 1]) {
      expect(() => onTyping({ conversationId: 'dm:1:2', isTyping: badIsTyping })).to.not.throw()
    }
    expect(emitted).to.have.lengthOf(0)

    // Strict boolean values emit as expected
    onTyping({ conversationId: 'dm:1:2', isTyping: true })
    onTyping({ conversationId: 'dm:1:2', isTyping: false })

    expect(emitted).to.deep.equal([
      {
        room: 'conversation:dm:1:2',
        event: 'user-typing',
        data: { userId: 42, username: 'alice', isTyping: true },
      },
      {
        room: 'conversation:dm:1:2',
        event: 'user-typing',
        data: { userId: 42, username: 'alice', isTyping: false },
      },
    ])
  })

  it('(3) leave-conversation ignores invalid payloads and leaves room on valid conversationId', () => {
    const { socket, handlers, left } = makeMockSocket()
    registerSocketHandlers(socket, { db: makeMockDb(), consumeToken: () => true, emitToUser: () => {} })
    const onLeave = handlers.get('leave-conversation')!

    for (const payload of [null, undefined, 123, '']) {
      expect(() => onLeave(payload)).to.not.throw()
    }
    expect(left).to.have.lengthOf(0)

    onLeave('dm:1:2')
    expect(left).to.deep.equal(['conversation:dm:1:2'])
  })

  it('(4) join-conversation skips Prisma on invalid payloads, joins members only, and catches Prisma errors', async () => {
    let findUniqueCalls = 0
    const { socket, handlers, joined } = makeMockSocket()
    const db = makeMockDb({
      findUnique: async (args: any) => {
        findUniqueCalls++
        const id = args.where.conversationId_userId.conversationId
        if (id === 'dm:member') return { conversationId: id, userId: 42 }
        if (id === 'dm:nonmember') return null
        throw new Error('DB connection failed')
      },
    })
    registerSocketHandlers(socket, { db, consumeToken: () => true, emitToUser: () => {} })
    const onJoin = handlers.get('join-conversation')!

    for (const payload of [null, undefined, 123, '', {}]) {
      await onJoin(payload)
    }
    expect(findUniqueCalls).to.equal(0)
    expect(joined).to.have.lengthOf(0)

    // Member joins room
    await onJoin('dm:member')
    expect(joined).to.deep.equal(['conversation:dm:member'])

    // Non-member does not join room
    await onJoin('dm:nonmember')
    expect(joined).to.deep.equal(['conversation:dm:member'])

    // Prisma throws: resolves cleanly without unhandledRejection
    await onJoin('dm:error')
    expect(findUniqueCalls).to.equal(3)
    expect(joined).to.deep.equal(['conversation:dm:member'])
  })

  it('(5) mark-read consumes token even on invalid payloads, skips Prisma, and catches Prisma errors safely', async () => {
    let messageFindManyCalls = 0
    let consumeCalls = 0
    const { socket, handlers } = makeMockSocket()
    const db = makeMockDb({
      findManyMessages: async () => {
        messageFindManyCalls++
        throw new Error('DB timeout')
      },
    })
    registerSocketHandlers(socket, {
      db,
      consumeToken: () => {
        consumeCalls++
        return true
      },
      emitToUser: () => {},
    })
    const onMarkRead = handlers.get('mark-read')!

    const tooManyIds = Array.from({ length: 101 }, (_, i) => `msg-${i}`)
    const invalidPayloads: any[] = [
      null,
      undefined,
      {},
      { messageIds: 'bad' },
      { messageIds: [] },
      { messageIds: [123] },
      { messageIds: [''] },
      { messageIds: tooManyIds },
    ]
    for (const payload of invalidPayloads) {
      await onMarkRead(payload)
    }
    expect(consumeCalls).to.equal(invalidPayloads.length)
    expect(messageFindManyCalls).to.equal(0)

    // Valid payload where Prisma throws: should resolve cleanly without unhandledRejection
    await onMarkRead({ messageIds: ['msg-1'] })
    expect(consumeCalls).to.equal(invalidPayloads.length + 1)
    expect(messageFindManyCalls).to.equal(1)
  })

  it('(6) mark-read persists receipts & emits message-read for valid payload, accepts 100 ids and rejects 101 ids', async () => {
    const receiptsCreated: any[] = []
    const emittedToUsers: Array<{ userId: number; event: string; data: any }> = []
    let findManyMessagesCalls = 0

    const { socket, handlers } = makeMockSocket()
    const db = makeMockDb({
      findManyMessages: async (args: any) => {
        findManyMessagesCalls++
        const ids: string[] = args.where.id.in
        return ids.map((id) => ({ id, conversationId: 'dm:1:2', senderId: 99 }))
      },
      findManyParticipants: async () => [{ conversationId: 'dm:1:2' }],
      createManyReceipts: async (args: any) => {
        receiptsCreated.push(args.data)
        return { count: args.data.length }
      },
    })
    registerSocketHandlers(socket, {
      db,
      consumeToken: () => true,
      emitToUser: (userId, event, data) => emittedToUsers.push({ userId, event, data }),
    })
    const onMarkRead = handlers.get('mark-read')!

    // Valid single-message payload
    await onMarkRead({ messageIds: ['msg-1'] })
    expect(findManyMessagesCalls).to.equal(1)
    expect(receiptsCreated).to.have.lengthOf(1)
    expect(receiptsCreated[0]).to.have.lengthOf(1)
    expect(emittedToUsers).to.deep.equal([
      {
        userId: 99,
        event: 'message-read',
        data: { messageIds: ['msg-1'], readBy: 42, conversationId: 'dm:1:2' },
      },
    ])

    // Boundary: exactly 100 messageIds is accepted
    const exactly100 = Array.from({ length: 100 }, (_, i) => `msg-${i}`)
    await onMarkRead({ messageIds: exactly100 })
    expect(findManyMessagesCalls).to.equal(2)
    expect(receiptsCreated).to.have.lengthOf(2)
    expect(receiptsCreated[1]).to.have.lengthOf(100)

    // Boundary: 101 messageIds is rejected before DB
    const exactly101 = Array.from({ length: 101 }, (_, i) => `msg-${i}`)
    await onMarkRead({ messageIds: exactly101 })
    expect(findManyMessagesCalls).to.equal(2)
  })

  it('(7) drops both valid and malformed typing and mark-read payloads when consumeToken returns false', async () => {
    let findManyMessagesCalls = 0
    const { socket, handlers, emitted } = makeMockSocket()
    const db = makeMockDb({
      findManyMessages: async () => {
        findManyMessagesCalls++
        return [{ id: 'msg-1', conversationId: 'dm:1:2', senderId: 99 }]
      },
    })
    registerSocketHandlers(socket, {
      db,
      consumeToken: () => false,
      emitToUser: () => {},
    })

    handlers.get('typing')!({ conversationId: 'dm:1:2', isTyping: true })
    handlers.get('typing')!(null)
    await handlers.get('mark-read')!({ messageIds: ['msg-1'] })
    await handlers.get('mark-read')!(null)

    expect(emitted).to.have.lengthOf(0)
    expect(findManyMessagesCalls).to.equal(0)
  })

  it('(8) joinUserConversations catches Prisma errors safely without unhandledRejection', async () => {
    let findManyCalls = 0
    const { socket, joined } = makeMockSocket()
    const db = makeMockDb({
      findManyParticipants: async () => {
        findManyCalls++
        throw new Error('DB unavailable')
      },
    })

    await joinUserConversationsForSocket(socket, db)
    expect(findManyCalls).to.equal(1)
    expect(joined).to.have.lengthOf(0)
  })

  it('(9) real Socket.IO loopback survives malformed typing(null) and still delivers subsequent valid typing', async () => {
    const httpServer = http.createServer()
    const io = new SocketIOServer(httpServer, { transports: ['websocket'] })
    const uncaught: Error[] = []
    const onUncaught = (err: Error) => uncaught.push(err)
    process.on('uncaughtException', onUncaught)

    let client1: ClientSocket | null = null
    let client2: ClientSocket | null = null

    try {
      const db = makeMockDb()
      io.on('connection', (socket: any) => {
        socket.userId = Number(socket.handshake.auth?.userId ?? 1)
        socket.username = String(socket.handshake.auth?.username ?? 'user')
        socket.join('conversation:dm:loopback')
        registerSocketHandlers(socket, {
          db,
          consumeToken: () => true,
          emitToUser: () => {},
        })
      })

      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
      const addr = httpServer.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const url = `http://127.0.0.1:${port}`

      const connectClient = (userId: number, username: string) =>
        new Promise<ClientSocket>((resolve, reject) => {
          const c = ioc(url, { transports: ['websocket'], auth: { userId, username }, reconnection: false })
          c.once('connect', () => resolve(c))
          c.once('connect_error', reject)
        })

      client1 = await connectClient(1, 'alice')
      client2 = await connectClient(2, 'bob')

      const receivedTyping = new Promise<any>((resolve) => {
        client2!.once('user-typing', resolve)
      })

      // Malformed payload first — server must not crash or throw uncaughtException
      client1.emit('typing', null)
      // Followed immediately by a valid typing event — client2 must still receive it
      client1.emit('typing', { conversationId: 'dm:loopback', isTyping: true })

      const payload = await receivedTyping
      expect(uncaught).to.have.lengthOf(0)
      expect(payload).to.deep.equal({
        userId: 1,
        username: 'alice',
        isTyping: true,
      })
    } finally {
      process.off('uncaughtException', onUncaught)
      if (client1) client1.disconnect()
      if (client2) client2.disconnect()
      await new Promise<void>((resolve) => io.close(() => resolve()))
      if (httpServer.listening) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()))
      }
    }
  })
})
