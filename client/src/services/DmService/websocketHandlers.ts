// src/services/DmService/websocketHandlers.ts
// Socket.IO event handlers for DM WebSocket connections.
// Kept free of top-level prismaClient / sessionStore imports so unit tests
// can run offline without opening DB or Redis handles.

export interface DmWsDbDeps {
  conversationParticipant: {
    findUnique: (args: any) => Promise<any>
    findMany: (args: any) => Promise<Array<{ conversationId: string }>>
  }
  message: {
    findMany: (args: any) => Promise<Array<{ id: string; conversationId: string; senderId: number }>>
  }
  messageReceipt: {
    createMany: (args: any) => Promise<any>
  }
}

export interface DmWsSocketLike {
  id: string
  userId?: number
  username?: string
  on: (event: string, listener: (...args: any[]) => any) => any
  join: (room: string) => any
  leave: (room: string) => any
  to: (room: string) => { emit: (event: string, data: any) => any }
}

export interface RegisterSocketHandlersDeps {
  db: DmWsDbDeps
  consumeToken: (
    socketId: string,
    event: 'typing' | 'markRead',
    maxTokens: number,
    refillPerSec: number
  ) => boolean
  emitToUser: (userId: number, event: string, data: any) => void
  onDisconnect?: () => void
}

export async function joinUserConversationsForSocket(
  socket: Pick<DmWsSocketLike, 'userId' | 'join'>,
  db: Pick<DmWsDbDeps, 'conversationParticipant'>
): Promise<void> {
  if (!socket.userId) return

  try {
    const conversations = await db.conversationParticipant.findMany({
      where: { userId: socket.userId },
      select: { conversationId: true }
    })

    for (const { conversationId } of conversations) {
      socket.join(`conversation:${conversationId}`)
    }
  } catch (err) {
    console.error('[DM-WS] joinUserConversations error:', err)
  }
}

export function registerSocketHandlers(
  socket: DmWsSocketLike,
  deps: RegisterSocketHandlersDeps
): void {
  socket.on('join-conversation', async (conversationId: unknown) => {
    if (typeof conversationId !== 'string' || !conversationId) return

    try {
      const participant = await deps.db.conversationParticipant.findUnique({
        where: {
          conversationId_userId: {
            conversationId,
            userId: socket.userId!
          }
        }
      })

      if (participant) {
        socket.join(`conversation:${conversationId}`)
      }
    } catch (err) {
      console.error('[DM-WS] join-conversation error:', err)
    }
  })

  socket.on('leave-conversation', (conversationId: unknown) => {
    if (typeof conversationId !== 'string' || !conversationId) return
    socket.leave(`conversation:${conversationId}`)
  })

  socket.on('typing', (data: any) => {
    // M-2: 5-token bucket, refill 1/sec
    if (!deps.consumeToken(socket.id, 'typing', 5, 1)) return
    if (
      !data ||
      typeof data !== 'object' ||
      typeof data.conversationId !== 'string' ||
      !data.conversationId ||
      typeof data.isTyping !== 'boolean'
    ) return

    try {
      socket.to(`conversation:${data.conversationId}`).emit('user-typing', {
        userId: socket.userId,
        username: socket.username,
        isTyping: data.isTyping
      })
    } catch (err) {
      console.error('[DM-WS] typing error:', err)
    }
  })

  socket.on('mark-read', async (data: any) => {
    try {
      // M-2: 10-token bucket, refill 1/sec (charge before payload validation
      // so malformed-payload floods still consume tokens, matching typing)
      if (!deps.consumeToken(socket.id, 'markRead', 10, 1)) return

      // L-2: hard cap on array length & runtime payload validation
      if (
        !data ||
        typeof data !== 'object' ||
        !Array.isArray(data.messageIds) ||
        data.messageIds.length === 0 ||
        data.messageIds.length > 100
      ) return

      if (!data.messageIds.every((id: unknown) => typeof id === 'string' && id.length > 0)) return

      // H-2: verify each messageId belongs to a conversation where
      // socket.userId is a participant; silently drop non-member ids.
      const rawMessages = await deps.db.message.findMany({
        where: { id: { in: data.messageIds } },
        select: { id: true, conversationId: true, senderId: true }
      })

      if (rawMessages.length === 0) return

      const convIds = [...new Set(rawMessages.map(m => m.conversationId))]
      const memberships = await deps.db.conversationParticipant.findMany({
        where: { conversationId: { in: convIds }, userId: socket.userId! },
        select: { conversationId: true }
      })
      const memberConvIds = new Set(memberships.map(p => p.conversationId))

      const allowedMessages = rawMessages.filter(m => memberConvIds.has(m.conversationId))
      if (allowedMessages.length === 0) return

      const allowedIds = allowedMessages.map(m => m.id)

      await deps.db.messageReceipt.createMany({
        data: allowedIds.map(messageId => ({
          messageId,
          userId: socket.userId!,
          readAt: new Date()
        })),
        skipDuplicates: true
      })

      for (const message of allowedMessages) {
        deps.emitToUser(message.senderId, 'message-read', {
          messageIds: allowedIds,
          readBy: socket.userId,
          conversationId: message.conversationId
        })
      }
    } catch (err) {
      console.error('[DM-WS] mark-read error:', err)
    }
  })

  socket.on('disconnect', () => {
    deps.onDisconnect?.()
  })
}
