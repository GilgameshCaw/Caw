import { PrismaClient } from '@prisma/client'
import { countManager } from '../services/CountManager'
import { decompressActionText } from './decompressActionText'
import { createNotificationWithGroup } from '../services/NotificationService'
import { sanitizeFailureReason } from './sanitizeFailureReason'
import { readRecawUndoSnapshot, dropRecawUndoSnapshot } from './recawUndoSnapshot'

/**
 * THE single choke point for marking a TxQueue row as failed.
 *
 * ALL code that transitions a TxQueue row to 'failed' MUST go through this
 * helper — it atomically updates the row AND creates the ACTION_FAILED
 * notification so the two can never drift out of sync.
 *
 * Do NOT call `prisma.txQueue.update` (or `updateMany`) directly with
 * `status: 'failed'` anywhere. If grep finds `status: 'failed'` writes on
 * TxQueue outside this helper, that's a bug — fix it by routing through here.
 *
 * The `actionData` argument is usually `(entry.payload as any).data` from a
 * TxQueue row. If you don't have the payload at the call site (e.g. a bulk
 * timeout sweep), read it from the DB first so the notification can carry
 * the retry payload.
 *
 * This helper accepts a PrismaClient as its first arg so it can be called
 * from services that manage their own Prisma instance (DataCleaner) as well
 * as from the shared prismaClient (ValidatorService, API routes).
 */
export async function markTxQueueFailed(
  prisma: PrismaClient,
  txQueueId: number,
  rawReason: string,
  senderId: number,
  actionData: any
): Promise<void> {
  // Keep the raw reason for internal branch checks (e.g. "Cawonce already used"),
  // but store + surface a SANITIZED, user-friendly version so raw ethers/RPC noise
  // like `provider destroyed; cancelled request (…UNSUPPORTED_OPERATION…)` never
  // reaches the DB or a notification. This is the server-side choke point.
  const rawForChecks = rawReason ?? ''
  const reason = sanitizeFailureReason(rawReason)

  // Read the batchId BEFORE the update so we know whether this row is part
  // of a batched-sig group. When N rows share a batchId they all fail
  // together (one batch sig → one on-chain revert → N rows marked failed),
  // and emitting N notifications floods the user. Coalesce them via a
  // shared groupKey + a "first-row wins" check below.
  const row = await prisma.txQueue.findUnique({
    where: { id: txQueueId },
    select: { batchId: true },
  })
  const batchId = row?.batchId ?? null

  await prisma.txQueue.update({
    where: { id: txQueueId },
    data: { status: 'failed', reason }
  })
  await cleanupOptimisticRows(prisma, senderId, actionData, reason, txQueueId, rawForChecks.includes('Cawonce already used'))

  // Don't notify for "Cawonce already used" — the action already succeeded
  // on-chain. This happens when the validator detects a revert but the tx
  // actually landed, or when a retry collides with the original. Check the RAW
  // reason (the sanitized one rewrites this phrase).
  if (rawForChecks.includes('Cawonce already used')) return

  // Batched failure: only the FIRST row in the group emits a notification.
  // Subsequent rows in the same batch silently fail (their state is still
  // updated above; only the user-facing notification is skipped).
  if (batchId != null) {
    const groupKey = `action_failed_batch_${batchId}`
    const existing = await prisma.notification.findFirst({
      where: { userId: senderId, type: 'ACTION_FAILED', groupKey },
      select: { id: true },
    })
    if (existing) return
    await createActionFailedNotification(prisma, senderId, txQueueId, actionData, reason, groupKey)
    return
  }

  await createActionFailedNotification(prisma, senderId, txQueueId, actionData, reason)
}

/**
 * When a TxQueue row fails, the optimistic Follow / Like / Caw / Reply rows
 * that were created on submission need to be marked FAILED (or deleted) so
 * the UI stops showing ghost "pending" state. This was previously scattered
 * across several ad-hoc cleanup sites in the validator; consolidating it
 * here means every failure path gets consistent cleanup, including paths
 * that previously forgot to do it (DataCleaner timeout, safety-net sweep).
 */
async function cleanupOptimisticRows(
  prisma: PrismaClient,
  senderId: number,
  actionData: any,
  reason: string,
  txQueueId?: number,
  cawonceAlreadyUsed = false
): Promise<void> {
  const actionType = typeof actionData?.actionType === 'number'
    ? actionData.actionType
    : Number(actionData?.actionType ?? -1)
  const cawonce = typeof actionData?.cawonce === 'number' ? actionData.cawonce : null

  try {
    // CAW (0) / RECAW (3): mark the Caw row as FAILED so the feed shows it
    // with a failure indicator rather than lingering as "pending forever".
    if ((actionType === 0 || actionType === 3) && cawonce != null) {
      await prisma.caw.updateMany({
        where: { userId: senderId, cawonce, status: 'PENDING' },
        data: { status: 'FAILED', reason: reason.slice(0, 200) }
      })
      // If this Caw originated from a ScheduledCaw, the scheduled record is
      // currently sitting at status='published' (the processor flips it the
      // moment it queues the tx, before broadcast). Demote it to 'failed' so
      // the user sees it in the Failed tab on /scheduled instead of Published.
      await prisma.scheduledCaw.updateMany({
        where: { userId: senderId, cawonce, status: 'published' },
        data: { status: 'failed' },
      })
    }

    // FOLLOW (4) failed: mark the pending Follow row as FAILED so the UI
    // reverts the optimistic follow-button state, and decrement the
    // optimistic followingCount/followerCount we bumped at submit time.
    if (actionType === 4 && actionData?.receiverId != null) {
      const pending = await prisma.follow.findUnique({
        where: {
          followerId_followingId: {
            followerId: senderId,
            followingId: actionData.receiverId,
          }
        }
      })
      await prisma.follow.updateMany({
        where: {
          followerId: senderId,
          followingId: actionData.receiverId,
          status: 'PENDING',
          action: 'FOLLOW',
        },
        data: { status: 'FAILED' }
      })
      if (pending && pending.status === 'PENDING' && pending.action === 'FOLLOW') {
        await countManager.onStatusChanged(prisma, 'follow', pending.id, 'PENDING', 'FAILED', {
          followerId: senderId,
          followingId: actionData.receiverId,
        })
      }
    }

    // UNFOLLOW (5) failed: flip the pending-undo Follow row back to a
    // confirmed FOLLOW and restore the optimistic count decrements.
    if (actionType === 5 && actionData?.receiverId != null) {
      const pending = await prisma.follow.findUnique({
        where: {
          followerId_followingId: {
            followerId: senderId,
            followingId: actionData.receiverId,
          }
        }
      })
      if (pending && pending.status === 'PENDING' && pending.action === 'UNFOLLOW') {
        await prisma.follow.update({
          where: { id: pending.id },
          data: { status: 'SUCCESS', action: 'FOLLOW' }
        })
        await countManager.onStatusChanged(prisma, 'follow', pending.id, 'PENDING', 'SUCCESS-undo', {
          followerId: senderId,
          followingId: actionData.receiverId,
        })
      }
    }

    // LIKE (1) failed: delete the pending Like row and decrement the
    // optimistic likeCount we bumped at submit time.
    if (actionType === 1 && actionData?.receiverId != null && actionData?.receiverCawonce != null) {
      const targetCaw = await prisma.caw.findFirst({
        where: { userId: actionData.receiverId, cawonce: actionData.receiverCawonce },
        select: { id: true }
      })
      if (targetCaw) {
        const deleted = await prisma.like.deleteMany({
          where: { userId: senderId, cawId: targetCaw.id, pending: true, action: 'LIKE' }
        })
        if (deleted.count > 0) {
          // Decrement the likeCount we optimistically incremented on submit
          // Use CountManager's onStatusChanged for each removed pending like
          for (let i = 0; i < deleted.count; i++) {
            await countManager.onStatusChanged(prisma, 'like', 0, 'PENDING', 'FAILED', {
              cawId: targetCaw.id, userId: senderId,
            })
          }
        }
      }
    }

    // UNLIKE (2) failed: flip the pending-undo Like row back to a confirmed
    // LIKE and restore the optimistic count decrements.
    if (actionType === 2 && actionData?.receiverId != null && actionData?.receiverCawonce != null) {
      const targetCaw = await prisma.caw.findFirst({
        where: { userId: actionData.receiverId, cawonce: actionData.receiverCawonce },
        select: { id: true }
      })
      if (targetCaw) {
        const pending = await prisma.like.findUnique({
          where: { userId_cawId: { userId: senderId, cawId: targetCaw.id } }
        })
        if (pending && pending.pending && pending.action === 'UNLIKE') {
          await prisma.like.update({
            where: { userId_cawId: { userId: senderId, cawId: targetCaw.id } },
            data: { pending: false, action: 'LIKE' }
          })
          await countManager.onStatusChanged(prisma, 'like', pending.id, 'PENDING', 'SUCCESS-undo', {
            cawId: targetCaw.id, userId: senderId,
          })
        }
      }
    }

    // OTHER actions (actionType 7): the signed `text` is smltxt-compressed
    // hex bytes (the on-chain payload). The OTHER-subtype prefix lives in
    // the *decompressed* plaintext, NOT in the compressed bytes. Earlier
    // versions of this code tested actionData.text.startsWith('tip:') /
    // 'vote:' / 'pi:' etc. against the compressed hex, which never matched
    // — every OTHER-subtype failure left a phantom optimistic row behind
    // (pending Tip / Vote / PinnedCaw forever). Audit fix 2026-05-09
    // (Round 6 cross-layer agent CL-1).
    if (actionType === 7 && typeof actionData?.text === 'string') {
      const text: string = decompressActionText(actionData.text)

      // TIP (tip: prefix): the pending Tip row should be removed.
      if (text.startsWith('tip:') && cawonce != null) {
        await prisma.tip.deleteMany({
          where: { senderId, cawonce, pending: true }
        })
      }

      // VOTE (vote: prefix): drop the pending Vote row the optimistic
      // API path wrote. The cawonce on a Vote row is the OTHER action's
      // cawonce — the same cawonce we have here — so this scopes exactly
      // to the failed submission and won't touch a confirmed prior vote
      // by the same user.
      if (text.startsWith('vote:') && cawonce != null) {
        await prisma.vote.deleteMany({
          where: { voterId: senderId, cawonce, pending: true }
        })
      }

      // PIN / UNPIN (pi: / xpi: prefix). Symmetric rollback:
      //   pi:  optimistic insert wrote a pending row → delete it.
      //   xpi: optimistic write only set pendingUnpin=true on an EXISTING
      //        confirmed row → flip it back to false. The original pin
      //        survives the failed unpin attempt.
      // The pin/unpin action text carries the portable per-user cawonce
      // (not a node-local id), so resolve it to this node's local caw id
      // before touching PinnedCaw. On the origin node the target caw is
      // always local, so this resolves; if it somehow doesn't, there's no
      // optimistic row to roll back anyway.
      // DELETE POST (hide:caw:{cawonce}): POST /api/actions flipped the
      // caw to HIDDEN and lowered cawCount before submitting. If the hide
      // never lands on chain, the post is still live on chain and on every
      // other node, so put it back here. hide:recaw: is undone from the copy
      // POST /api/actions kept before deleting the repost (see
      // undoFailedRecawDelete). "Cawonce already used" means the action
      // most likely did land, so the hide stands; the indexer confirms it.
      if (text.startsWith('hide:caw:') && !cawonceAlreadyUsed) {
        const targetCawonce = parseInt(text.slice('hide:caw:'.length), 10)
        if (!isNaN(targetCawonce) && targetCawonce >= 0) {
          await undoFailedHide(prisma, senderId, targetCawonce, cawonce, txQueueId)
        }
      }
      if (text.startsWith('hide:recaw:') && !cawonceAlreadyUsed && cawonce != null) {
        await undoFailedRecawDelete(prisma, senderId, cawonce, text, txQueueId)
      }

      if (text.startsWith('pi:')) {
        const targetCawonce = parseInt(text.replace('pi:', '').trim())
        if (!isNaN(targetCawonce) && targetCawonce >= 0) {
          const targetCaw = await prisma.caw.findUnique({
            where: { userId_cawonce: { userId: senderId, cawonce: targetCawonce } },
            select: { id: true },
          })
          if (targetCaw) {
            await prisma.pinnedCaw.deleteMany({
              where: { userId: senderId, cawId: targetCaw.id, pending: true }
            })
          }
        }
      } else if (text.startsWith('xpi:')) {
        const targetCawonce = parseInt(text.replace('xpi:', '').trim())
        if (!isNaN(targetCawonce) && targetCawonce >= 0) {
          const targetCaw = await prisma.caw.findUnique({
            where: { userId_cawonce: { userId: senderId, cawonce: targetCawonce } },
            select: { id: true },
          })
          if (targetCaw) {
            await prisma.pinnedCaw.updateMany({
              where: { userId: senderId, cawId: targetCaw.id, pendingUnpin: true },
              data: { pendingUnpin: false }
            })
          }
        }
      }
    }
  } catch (err: any) {
    console.warn(`[markTxQueueFailed] Optimistic cleanup failed for sender ${senderId}:`, err.message)
  }
}

/**
 * Undo the optimistic hide of a failed hide:caw: action, unless something
 * else explains why the caw is HIDDEN. Re-publishing a post the author
 * really deleted (or a moderator hid) is worse than leaving it hidden, so
 * the caw is left alone when any of these holds:
 *   - the latest moderator action on it is hide_caw;
 *   - a hide:caw: for it is already confirmed on chain (an Action row);
 *   - another hide:caw: for it is still queued or in flight.
 */
/** How many of the sender's newest OTHER actions are checked for an earlier confirmed hide. */
export const CONFIRMED_HIDE_SCAN_LIMIT = 200

/** Another hide still queued or in flight for the same text (the failed row itself excluded). */
async function hideStillInFlight(
  db: any,
  senderId: number,
  text: string,
  failedTxQueueId?: number,
): Promise<boolean> {
  const inFlight = await db.txQueue.findMany({
    where: {
      senderId,
      status: { notIn: ['failed', 'done', 'completed'] },
      ...(failedTxQueueId != null ? { id: { not: failedTxQueueId } } : {}),
    },
    select: { payload: true },
  })
  return inFlight.some((r: any) => decompressActionText(r.payload?.data?.text) === text)
}

/** Row lock on a Caw, so writers that touch it (a moderator hide, the indexer's hide or repost) wait for us. */
async function lockCaw(tx: any, cawId: number): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Caw" WHERE id = ${cawId} FOR UPDATE`
}

async function undoFailedHide(
  prisma: PrismaClient,
  senderId: number,
  targetCawonce: number,
  hideCawonce: number | null,
  failedTxQueueId?: number
): Promise<void> {
  const caw = await prisma.caw.findUnique({
    where: { userId_cawonce: { userId: senderId, cawonce: targetCawonce } },
    select: { id: true, action: true, status: true, createdAt: true },
  })
  if (!caw || caw.status !== 'HIDDEN') return

  const hideText = `hide:caw:${targetCawonce}`
  const isThisHide = (data: any) => decompressActionText(data?.text) === hideText

  // The guards run inside the transaction, after the caw row is locked, so a
  // moderator hide or another hide that lands meanwhile is seen.
  const undone = await prisma.$transaction(async (tx) => {
    await lockCaw(tx, caw.id)

    const lastModeration = await tx.moderatorAction.findFirst({
      where: { targetCawId: caw.id, type: { in: ['hide_caw', 'unhide_caw'] } },
      orderBy: { createdAt: 'desc' },
      select: { type: true },
    })
    if (lastModeration?.type === 'hide_caw') return false

    // This hide landed after all (the unique (chainId, senderId, cawonce) row).
    if (hideCawonce != null) {
      const landed = await tx.action.findFirst({ where: { senderId, cawonce: hideCawonce }, select: { id: true } })
      if (landed) return false
    }
    // An earlier hide of the same post landed. Bounded: only the sender's
    // newest OTHER actions since the post was made.
    const recent = await tx.action.findMany({
      where: { senderId, actionType: 'OTHER', createdAt: { gte: caw.createdAt } },
      orderBy: { createdAt: 'desc' },
      take: CONFIRMED_HIDE_SCAN_LIMIT,
      select: { data: true },
    })
    if (recent.some((a: any) => isThisHide(a.data))) return false

    if (await hideStillInFlight(tx, senderId, hideText, failedTxQueueId)) return false

    const result = await tx.caw.updateMany({
      where: { id: caw.id, status: 'HIDDEN' },
      data: { status: 'SUCCESS' },
    })
    if (result.count === 0) return false
    const isReply = (await tx.reply.findFirst({
      where: { replyCawId: caw.id },
      select: { id: true },
    })) !== null
    await countManager.onCawUnhidden(tx as any, { userId: senderId, action: caw.action, isReply })
    return true
  })
  if (undone) {
    console.log(`[markTxQueueFailed] Undid optimistic hide of caw ${caw.id} (sender ${senderId}, cawonce ${targetCawonce}): the hide failed`)
  }
}

/**
 * Put back the repost(s) POST /api/actions deleted for a hide:recaw: action
 * that then failed on chain. Left alone when:
 *   - the hide is confirmed on chain after all (an Action row at its cawonce);
 *   - another hide:recaw: for the same post is still queued or in flight;
 *   - the sender has reposted that post again since (a RECAW row exists).
 * The copy is keyed by (sender, original post), so whichever undo of that
 * repost lands or fails last is the one that uses or drops it.
 */
async function undoFailedRecawDelete(
  prisma: PrismaClient,
  senderId: number,
  hideCawonce: number,
  hideText: string,
  failedTxQueueId?: number
): Promise<void> {
  const target = parseRecawTarget(hideText)
  if (!target) return
  const original = await prisma.caw.findFirst({
    where: { userId: target.receiverId, cawonce: target.receiverCawonce },
    select: { id: true },
  })
  if (!original) return
  const originalCawId = original.id

  // Guards and writes in one transaction, after locking the original post:
  // a repost or hide that lands meanwhile updates that row (recawCount), so
  // it waits for us or we see it.
  const restored = await prisma.$transaction(async (tx) => {
    await lockCaw(tx, originalCawId)

    const rows = await readRecawUndoSnapshot(tx, senderId, originalCawId)
    if (!rows || rows.length === 0) return 0

    // This hide landed after all: the repost is gone on chain too.
    const landed = await tx.action.findFirst({
      where: { senderId, cawonce: hideCawonce },
      select: { id: true },
    })
    if (landed) {
      await dropRecawUndoSnapshot(tx, senderId, originalCawId)
      return 0
    }

    // Another undo of the same repost is on its way: it owns the copy now
    // (the copy is keyed by the post, not by this hide's cawonce).
    if (await hideStillInFlight(tx, senderId, hideText, failedTxQueueId)) return 0

    const reposted = await tx.caw.findFirst({
      where: { userId: senderId, originalCawId, action: 'RECAW' },
      select: { id: true },
    })
    if (reposted) {
      await dropRecawUndoSnapshot(tx, senderId, originalCawId)
      return 0
    }

    // skipDuplicates: a row that came back some other way is left as is,
    // without a P2002 that would abort the transaction.
    const res = await tx.caw.createMany({ data: rows as any, skipDuplicates: true })
    if (res.count > 0) {
      await countManager.onRecawRestored(tx as any, { originalCawId, senderId, amount: res.count })
    }
    await dropRecawUndoSnapshot(tx, senderId, originalCawId)
    return res.count
  })
  if (restored > 0) {
    console.log(`[markTxQueueFailed] Put back ${restored} repost row(s) of caw ${originalCawId} (sender ${senderId}): the undo failed`)
  }
}

/** hide:recaw:{receiverId}:{receiverCawonce} */
function parseRecawTarget(text: string): { receiverId: number; receiverCawonce: number } | null {
  const parts = text.replace('hide:recaw:', '').split(':')
  const receiverId = parseInt(parts[0])
  const receiverCawonce = parseInt(parts[1])
  if (isNaN(receiverId) || isNaN(receiverCawonce)) return null
  return { receiverId, receiverCawonce }
}

/**
 * Create an ACTION_FAILED notification for the sender of a failed action.
 * Terminal failures only — callers must already have filtered out transient
 * waiting_for_deposit cases. The notification carries enough of the original
 * action payload to reconstruct it for a one-click retry from the UI.
 *
 * Normally you call `markTxQueueFailed` instead of this directly; it bundles
 * the update + notify so the two can never drift apart.
 */
export async function createActionFailedNotification(
  prisma: PrismaClient,
  senderId: number,
  txQueueId: number,
  actionData: any,
  reason: string,
  groupKey?: string,
): Promise<void> {
  try {
    // Skip action types that don't make sense to retry from a notification:
    // - withdraw (6): wallet-signed, has its own retry flow in the Staking UI
    // - unlike (2) / unfollow (5): no-op if the target state already matches
    const actionType = typeof actionData?.actionType === 'number'
      ? actionData.actionType
      : Number(actionData?.actionType ?? -1)
    if (actionType === 6 || actionType === 2 || actionType === 5) return

    // ACTION_FAILED is a self-notification: actor = user = sender.
    // Use the group-aware helper so it gets a NotificationGroup row
    // (each ACTION_FAILED row becomes its own singleton group since
    // targetKey is null for this type — failures aren't useful to
    // roll up across attempts).
    await createNotificationWithGroup(prisma, {
      userId: senderId,
      actorId: senderId,
      type: 'ACTION_FAILED',
      groupKey: groupKey,
      actionPayload: {
        actionType,
        receiverId: actionData?.receiverId ?? null,
        receiverCawonce: actionData?.receiverCawonce ?? null,
        text: actionData?.text ?? null,
        recipients: actionData?.recipients ?? null,
        amounts: actionData?.amounts ?? null,
        originalTxQueueId: txQueueId,
        reason,
      } as any,
    })
  } catch (err: any) {
    console.warn(`[markTxQueueFailed] Failed to create ACTION_FAILED notification for tx ${txQueueId}:`, err.message)
  }
}
