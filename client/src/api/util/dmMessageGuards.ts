/**
 * Participant authorization and shadow-block boundary guards for POST /api/dm/messages.
 *
 * Kept in a standalone module with injectable dependencies so unit tests can
 * exercise the exact production logic without connecting to PostgreSQL or Redis.
 */

export interface ConversationParticipantSummary {
  userId: number
  leftAt?: Date | null
}

export interface ConversationSummary {
  type: string
  participants: ConversationParticipantSummary[]
}

export type DmRateResult =
  | { allowed: true; warm: boolean; limit: number }
  | { allowed: false; warm: boolean; limit: number; resetSeconds: number }

/**
 * Returns true iff `conv` exists and `senderId` is an active participant
 * (for GROUP conversations, `leftAt` must be null/undefined).
 *
 * Callers return a uniform 403 for both missing conversations and non-participants
 * to prevent 1:1 DM existence oracles.
 */
export function isActiveConversationParticipant(
  conv: ConversationSummary | null | undefined,
  senderId: number,
): boolean {
  if (!conv) return false
  return conv.participants.some(
    (p) => p.userId === senderId && (conv.type !== 'GROUP' || !p.leftAt),
  )
}

export interface ShadowBlockedMessageDeps {
  findReplyTarget: (id: string) => Promise<{ conversationId: string } | null>
  checkDmRate: (senderId: number, recipientId: number) => Promise<DmRateResult>
  createMessage: (data: {
    conversationId: string
    senderId: number
    encryptedPayload: string
    contentType: string
    shadowBlocked: true
    replyToMessageId: string | null
    senderSig: string | null
    verifiedSender: boolean | null
  }) => Promise<any>
}

export type ShadowBlockedOutcome =
  | { status: 200; body: any }
  | { status: 400; body: { error: string } }
  | {
      status: 429
      retryAfter: string
      body: {
        error: 'DM_RATE_LIMIT'
        limit: number
        warm: boolean
        resetSeconds: number
        message: string
      }
    }

export async function guardAndCreateShadowBlockedMessage(
  params: {
    conversationId: string
    senderId: number
    peerUserId: number
    encryptedPayload: string
    contentType?: string
    replyToMessageId?: string | null
    senderSig?: string | null
    verifiedSender: boolean | null
  },
  deps: ShadowBlockedMessageDeps,
): Promise<ShadowBlockedOutcome> {
  if (params.replyToMessageId) {
    const replyTarget = await deps.findReplyTarget(params.replyToMessageId)
    if (!replyTarget || replyTarget.conversationId !== params.conversationId) {
      return {
        status: 400,
        body: { error: 'Reply target not found in this conversation' },
      }
    }
  }

  const rate = await deps.checkDmRate(params.senderId, params.peerUserId)
  if (!rate.allowed) {
    return {
      status: 429,
      retryAfter: String(rate.resetSeconds),
      body: {
        error: 'DM_RATE_LIMIT',
        limit: rate.limit,
        warm: rate.warm,
        resetSeconds: rate.resetSeconds,
        message: rate.warm
          ? `You're sending DMs too quickly. Try again in ${Math.ceil(rate.resetSeconds / 60)} minutes.`
          : `New conversations are rate-limited to ${rate.limit}/hour. Reach out via a public reply if it's urgent.`,
      },
    }
  }

  const message = await deps.createMessage({
    conversationId: params.conversationId,
    senderId: params.senderId,
    encryptedPayload: params.encryptedPayload,
    contentType: params.contentType || 'text',
    shadowBlocked: true,
    replyToMessageId: params.replyToMessageId || null,
    senderSig: params.senderSig || null,
    verifiedSender: params.verifiedSender,
  })
  return { status: 200, body: message }
}
