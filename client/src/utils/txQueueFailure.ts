import type { Prisma, PrismaClient } from '@prisma/client'
import { countManager } from '../services/CountManager'
import { decompressActionText } from './decompressActionText'
import { createNotificationWithGroup } from '../services/NotificationService'
import { sanitizeFailureReason } from './sanitizeFailureReason'

/**
 * THE single choke point for marking a TxQueue row as failed.
 *
 * ALL code that transitions a TxQueue row to 'failed' MUST go through this
 * helper. It commits the queue status and optimistic cleanup together before
 * attempting to create the ACTION_FAILED notification.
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

  // Grouped failures share a notification. Keep the queue status and its
  // UI state together so a cleanup error leaves both eligible for retry.
  const batchId = await prisma.$transaction(async tx => {
    const row = await tx.txQueue.update({
      where: { id: txQueueId },
      data: { status: 'failed', reason },
      select: { batchId: true },
    })
    await cleanupOptimisticRows(tx, senderId, actionData, reason)
    return row.batchId
  })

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
  prisma: Prisma.TransactionClient,
  senderId: number,
  actionData: any,
  reason: string
): Promise<void> {
  const actionType = typeof actionData?.actionType === 'number'
    ? actionData.actionType
    : Number(actionData?.actionType ?? -1)
  const cawonce = typeof actionData?.cawonce === 'number' ? actionData.cawonce : null

  try {
    // CAW (0) / RECAW (3): mark the Caw row as FAILED so the feed shows it
    // with a failure indicator rather than lingering as "pending forever".
    if ((actionType === 0 || actionType === 3) && cawonce != null) {
      // Fetch-then-update was previously two separate queries (a findMany
      // followed by a single bulk updateMany), leaving a TOCTOU window: two
      // concurrent calls to markTxQueueFailed for the same senderId/cawonce
      // could both read the same PENDING rows before either write landed,
      // then each call onStatusChanged for the same row -- double-
      // decrementing user.cawCount/recawCount. The transaction below reads
      // the candidate rows, then claims each one individually with a
      // status: 'PENDING' guarded updateMany and keeps only the rows where
      // that update actually affected one row. Exactly one concurrent
      // caller can ever win that per-row guard, so pendingCaws ends up
      // holding only rows this call transitioned -- the onStatusChanged
      // loop below fires at most once per row across concurrent callers.
      const pendingCaws = await prisma.$transaction(async (tx) => {
        const rows = await tx.caw.findMany({
          where: { userId: senderId, cawonce, status: 'PENDING' },
          select: { id: true, userId: true, action: true, originalCawId: true },
        })
        if (rows.length === 0) return rows

        // Claim each row individually via a status-guarded updateMany and
        // check its affected count. This is deliberately NOT a single bulk
        // updateMany re-filtered by matching `reason` afterward -- two
        // concurrent callers racing the same PENDING row often share the
        // same reason text (they're usually reacting to the same
        // underlying on-chain revert), so a reason-based re-filter can't
        // tell which caller actually won the write and would let both
        // callers' onStatusChanged fire for the same row. Per-row count
        // === 1 is the only signal that can't be spoofed by matching text:
        // exactly one concurrent updateMany can ever flip a given row out
        // of 'PENDING'.
        const claimed: typeof rows = []
        for (const r of rows) {
          const result = await tx.caw.updateMany({
            where: { id: r.id, status: 'PENDING' },
            data: { status: 'FAILED', reason: reason.slice(0, 200) }
          })
          if (result.count === 1) claimed.push(r)
        }
        return claimed
      })

      // If this Caw originated from a ScheduledCaw, the scheduled record is
      // currently sitting at status='published' (the processor flips it the
      // moment it queues the tx, before broadcast). Demote it to 'failed' so
      // the user sees it in the Failed tab on /scheduled instead of Published.
      await prisma.scheduledCaw.updateMany({
        where: { userId: senderId, cawonce, status: 'published' },
        data: { status: 'failed' },
      })

      for (const pendingCaw of pendingCaws) {
        // Caw.originalCawId is set for BOTH quotes and replies (see
        // actionHandlers.ts's upsert) -- CountManager's rollback only
        // wants it for quotes, where it also decrements the parent's
        // recawCount. A reply's parent gets commentCount bumped instead
        // (via Reply, not Caw.recawCount), so passing originalCawId
        // through unconditionally here would incorrectly decrement a
        // reply's parent's recawCount on failure. Check for a Reply row
        // pointing at this caw, same distinction actionHandlers.ts's
        // isReplyNotQuote already makes at creation time.
        const replyRecord = pendingCaw.originalCawId != null
          ? await prisma.reply.findFirst({ where: { replyCawId: pendingCaw.id }, select: { id: true } })
          : null
        const isReply = replyRecord != null

        await countManager.onStatusChanged(prisma, 'caw', pendingCaw.id, 'PENDING', 'FAILED', {
          userId: pendingCaw.userId,
          action: pendingCaw.action,
          originalCawId: isReply ? null : pendingCaw.originalCawId,
          isReply,
        })
      }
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
    throw err
  }
}

/**
 * Create an ACTION_FAILED notification for the sender of a failed action.
 * Terminal failures only — callers must already have filtered out transient
 * waiting_for_deposit cases. The notification carries enough of the original
 * action payload to reconstruct it for a one-click retry from the UI.
 *
 * Call `markTxQueueFailed` to commit queue status and optimistic cleanup
 * before attempting this notification.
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
