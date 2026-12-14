/**
 * groupParticipants.ts
 *
 * Pure helpers separating active group members (membership UI, new-message
 * encryption recipients, edit recipients, live-message authorization) from
 * historical participants (past message decryption, historical attachment
 * decryption, and past sender name/avatar resolution).
 */

export interface GroupMemberKey {
  userId: number
  publicKey: string
}

export interface GroupParticipantUser {
  username: string
  displayName?: string
  image?: string
  avatarUrl?: string | null
  defaultAvatarId?: number | null
  address?: string
  tokenId: number
}

export interface GroupParticipantLike {
  userId: number
  publicKey?: string | null
  role?: 'OWNER' | 'MEMBER'
  identity: {
    user: GroupParticipantUser
  }
}

export interface RawConversationParticipant {
  userId: number
  leftAt?: string | Date | null
  role?: string | null
  identity?: {
    publicKey?: string | null
    user?: {
      username?: string | null
      displayName?: string
      image?: string
      avatarUrl?: string | null
      defaultAvatarId?: number | null
      address?: string
    }
  }
}

export interface GroupContextShape {
  isGroup: boolean
  /** Active members only — used for sendMessage, editMessage, and live addIncomingMessage. */
  members: GroupMemberKey[]
  /** All historical + active members — used ONLY for decrypting stored history & loadOlderMessages. */
  decryptMembers?: GroupMemberKey[]
}

function normalizePublicKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toUiParticipant(p: RawConversationParticipant): GroupParticipantLike {
  return {
    userId: p.userId,
    publicKey: normalizePublicKey(p.identity?.publicKey),
    role: (p.role as 'OWNER' | 'MEMBER') ?? 'MEMBER',
    identity: {
      user: {
        username: p.identity?.user?.username || 'Unknown',
        displayName: p.identity?.user?.displayName,
        image: p.identity?.user?.avatarUrl ?? p.identity?.user?.image,
        avatarUrl: p.identity?.user?.avatarUrl ?? null,
        defaultAvatarId: p.identity?.user?.defaultAvatarId ?? null,
        address: p.identity?.user?.address,
        tokenId: p.userId,
      },
    },
  }
}

/**
 * Build separated `activeParticipants` (leftAt == null) and `allParticipants`
 * (including departed/removed members) for group conversations. For 1:1 DMs,
 * preserves the legacy `otherParticipants` shape for both.
 */
export function buildGroupParticipants(
  rawParticipants: RawConversationParticipant[],
  isGroup: boolean,
  otherParticipants: RawConversationParticipant[],
): {
  activeParticipants: GroupParticipantLike[]
  allParticipants: GroupParticipantLike[]
} {
  if (!isGroup) {
    const mapped = otherParticipants.map(toUiParticipant)
    return { activeParticipants: mapped, allParticipants: mapped }
  }

  // Active members: leftAt == null only, deduplicated by userId (latest wins).
  const activeById = new Map<number, RawConversationParticipant>()
  for (const p of rawParticipants) {
    if (p.leftAt == null) {
      activeById.set(p.userId, p)
    }
  }

  // All historical + active members: deduplicated by userId, preferring an
  // active (leftAt == null) record if a member re-joined.
  const allById = new Map<number, RawConversationParticipant>()
  for (const p of rawParticipants) {
    const existing = allById.get(p.userId)
    if (!existing) {
      allById.set(p.userId, p)
    } else if (p.leftAt == null || existing.leftAt != null) {
      allById.set(p.userId, p)
    }
  }

  return {
    activeParticipants: [...activeById.values()].map(toUiParticipant),
    allParticipants: [...allById.values()].map(toUiParticipant),
  }
}

/**
 * Build DmMessagesGroupContext with strict separation between active `members`
 * (encryption/send/edit/live-auth) and historical `decryptMembers` (history decrypt).
 */
export function buildGroupContext(
  conversation:
    | {
        type: 'DM' | 'GROUP'
        participants: GroupParticipantLike[]
        allParticipants?: GroupParticipantLike[]
      }
    | undefined,
): GroupContextShape | undefined {
  if (!conversation || conversation.type !== 'GROUP') return undefined

  const members: GroupMemberKey[] = conversation.participants
    .map(p => ({ userId: p.userId, publicKey: normalizePublicKey(p.publicKey) }))
    .filter((p): p is GroupMemberKey => p.publicKey !== null)

  const decryptSource = conversation.allParticipants ?? conversation.participants
  const decryptMembers: GroupMemberKey[] = decryptSource
    .map(p => ({ userId: p.userId, publicKey: normalizePublicKey(p.publicKey) }))
    .filter((p): p is GroupMemberKey => p.publicKey !== null)

  return { isGroup: true, members, decryptMembers }
}

/**
 * Resolve sender metadata (name, avatar, publicKey) for historical messages and
 * encrypted attachments, falling back to `participants` if `allParticipants` is absent.
 */
export function resolveSenderParticipant(
  conversation:
    | {
        participants: GroupParticipantLike[]
        allParticipants?: GroupParticipantLike[]
      }
    | undefined,
  senderId: number,
): GroupParticipantLike | undefined {
  if (!conversation) return undefined
  const pool = conversation.allParticipants ?? conversation.participants
  return pool.find(p => p.userId === senderId)
}

/**
 * Resolve sender public key for decrypting stored group message history
 * (initial load and loadOlderMessages ONLY).
 */
export function resolveHistoricalSenderKey(
  groupContext: GroupContextShape | undefined,
  senderId: number,
): GroupMemberKey | undefined {
  if (!groupContext) return undefined
  const pool = groupContext.decryptMembers ?? groupContext.members
  return pool.find(m => m.userId === senderId)
}
