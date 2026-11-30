// /api/moderation/* — actions performed by moderators (or admins).
//
// Every mutation here writes a ModeratorAction row so admins can audit
// "who hid which caw, when, why" without grep-archaeology of server
// logs. The actor is whichever wallet-bound tokenId holds the role
// (req.moderatorActorTokenId), or NULL when the request was authorized
// via the legacy admin password cookie.
//
// On-chain hide:caw flow (action.text='hide:caw:<cawonce>') is the
// caw owner's self-service path. Moderation is the override — same
// status flip, but anyone with role≥MODERATOR can do it on someone
// else's caw.

import { Router } from 'express'
import { prisma } from '../../prismaClient'
import { requireModerator } from '../middleware/auth'
import { countManager } from '../../services/CountManager'
import { recomputePinnedCount } from '../../utils/pinnedCount'

const router = Router()

const MAX_INT4 = 2_147_483_647

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_INT4) return null
  return id
}

/**
 * POST /api/moderation/caws/:id/hide
 * Hide a caw. Idempotent for caws already hidden by a moderator — re-hiding
 * a moderator-hidden caw is a no-op on status/counts but still writes an audit
 * row. Refuses non-SUCCESS caws (PENDING/FAILED) and author-deleted caws so
 * a subsequent unhide cannot promote unconfirmed posts or resurrect an
 * author's own deletion.
 */
router.post('/caws/:id/hide', requireModerator, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id)
    if (id === null) {
      return res.status(400).json({ error: 'Invalid caw id' })
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null

    const caw = await prisma.caw.findUnique({
      where: { id },
      select: { id: true, userId: true, status: true, action: true },
    })
    if (!caw) return res.status(404).json({ error: 'Caw not found' })

    if (caw.status === 'HIDDEN') {
      // Only allow idempotent re-hide if a moderator hid this caw. Writing a
      // hide_caw row for an author-deleted caw would later allow /unhide to
      // resurrect the author's own deletion. Acquire a row-level lock on the
      // Caw row first via conditional updateMany so concurrent /unhide calls
      // serialize on the same row under PostgreSQL Read Committed isolation.
      const rehid = await prisma.$transaction(async (tx) => {
        const locked = await tx.caw.updateMany({
          where: { id, status: 'HIDDEN' },
          data: { status: 'HIDDEN' },
        })
        if (locked.count === 0) return 'changed' as const

        const lastAction = await tx.moderatorAction.findFirst({
          where: { targetCawId: id, type: { in: ['hide_caw', 'unhide_caw'] } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { type: true },
        })
        if (lastAction?.type !== 'hide_caw') return 'author_hidden' as const

        await tx.moderatorAction.create({
          data: {
            actorTokenId: req.moderatorActorTokenId ?? null,
            type: 'hide_caw',
            targetCawId: id,
            targetUserId: caw.userId,
            reason,
          },
        })
        return 'ok' as const
      })

      if (rehid === 'author_hidden') {
        return res.status(409).json({ error: 'Caw was already hidden by its author' })
      }
      if (rehid === 'changed') {
        return res.status(409).json({ error: 'Caw status changed concurrently' })
      }
      return res.json({ success: true })
    }

    if (caw.status !== 'SUCCESS') {
      return res.status(409).json({ error: `Cannot hide caw with status ${caw.status}` })
    }

    // Callback form — see admin-users.ts for why we don't use the array form.
    const transitioned = await prisma.$transaction(async (tx) => {
      const updated = await tx.caw.updateMany({
        where: { id, status: 'SUCCESS' },
        data: { status: 'HIDDEN' },
      })
      if (updated.count === 0) return false

      // Release any profile pin slot for this caw (same as on-chain handleHideAction)
      // so the author's 3/3 pin cap isn't deadlocked on an invisible post.
      const deletedPin = await tx.pinnedCaw.deleteMany({
        where: { userId: caw.userId, cawId: id },
      })
      if (deletedPin.count > 0) {
        await recomputePinnedCount(tx, caw.userId)
      }

      const isReply = (await tx.reply.findFirst({
        where: { replyCawId: id },
        select: { id: true },
      })) !== null
      await countManager.onCawHidden(tx, {
        userId: caw.userId,
        action: caw.action,
        isReply,
      })

      await tx.moderatorAction.create({
        data: {
          actorTokenId: req.moderatorActorTokenId ?? null,
          type: 'hide_caw',
          targetCawId: id,
          targetUserId: caw.userId,
          reason,
        },
      })
      return true
    })

    if (!transitioned) {
      return res.status(409).json({ error: 'Caw status changed concurrently' })
    }

    return res.json({ success: true })
  } catch (err: any) {
    console.error('POST /api/moderation/caws/:id/hide error:', err)
    return res.status(500).json({ error: 'Failed to hide caw' })
  }
})

/**
 * POST /api/moderation/caws/:id/unhide
 * Reverse a previous hide. Doesn't restore the caw if it was hidden by
 * the author themselves on-chain (those flow through ActionProcessor
 * and we don't want to silently re-publish someone's deleted post).
 * We only unhide HIDDEN caws whose most-recent ModeratorAction is hide_caw.
 */
router.post('/caws/:id/unhide', requireModerator, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id)
    if (id === null) {
      return res.status(400).json({ error: 'Invalid caw id' })
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : null

    const caw = await prisma.caw.findUnique({
      where: { id },
      select: { id: true, userId: true, status: true, action: true },
    })
    if (!caw) return res.status(404).json({ error: 'Caw not found' })

    if (caw.status !== 'HIDDEN') {
      return res.status(409).json({ error: `Cannot unhide caw with status ${caw.status}` })
    }

    class NotModHiddenError extends Error {}

    let result: 'ok' | 'changed' | 'not_mod_hidden'
    try {
      result = await prisma.$transaction(async (tx) => {
        // Acquire a row-level lock on the Caw row first via conditional
        // updateMany so concurrent /hide or /unhide calls serialize on the
        // same row under PostgreSQL Read Committed isolation, then verify
        // lastAction and roll back if this caw was not hidden by a moderator.
        const updated = await tx.caw.updateMany({
          where: { id, status: 'HIDDEN' },
          data: { status: 'SUCCESS' },
        })
        if (updated.count === 0) return 'changed' as const

        const lastAction = await tx.moderatorAction.findFirst({
          where: { targetCawId: id, type: { in: ['hide_caw', 'unhide_caw'] } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { type: true },
        })
        if (lastAction?.type !== 'hide_caw') {
          throw new NotModHiddenError()
        }

        // Mirror countManager.onCawHidden in reverse: only top-level posts and
        // quotes (action !== 'RECAW' and not a reply) decremented user.cawCount.
        // Profile pins removed on hide are intentionally NOT restored here; the
        // author can re-pin if they still want the post pinned.
        if (caw.action !== 'RECAW') {
          const isReply = (await tx.reply.findFirst({
            where: { replyCawId: id },
            select: { id: true },
          })) !== null
          if (!isReply) {
            await tx.user.updateMany({
              where: { tokenId: caw.userId },
              data: { cawCount: { increment: 1 } },
            })
          }
        }

        await tx.moderatorAction.create({
          data: {
            actorTokenId: req.moderatorActorTokenId ?? null,
            type: 'unhide_caw',
            targetCawId: id,
            targetUserId: caw.userId,
            reason,
          },
        })
        return 'ok' as const
      })
    } catch (txErr) {
      if (txErr instanceof NotModHiddenError) {
        result = 'not_mod_hidden'
      } else {
        throw txErr
      }
    }

    if (result === 'not_mod_hidden') {
      return res.status(409).json({ error: 'Caw was not hidden by a moderator; refusing to unhide' })
    }
    if (result === 'changed') {
      return res.status(409).json({ error: 'Caw status changed concurrently' })
    }

    return res.json({ success: true })
  } catch (err: any) {
    console.error('POST /api/moderation/caws/:id/unhide error:', err)
    return res.status(500).json({ error: 'Failed to unhide caw' })
  }
})

/**
 * GET /api/moderation/audit
 * Paginated audit log. Admins-and-up can filter by actor or target.
 * Mostly diagnostic — there's no UI for it yet, but the table exists.
 */
router.get('/audit', requireModerator, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200)
    const offset = parseInt(req.query.offset as string) || 0
    const actorTokenId = req.query.actor ? parseInt(req.query.actor as string) : undefined
    const type = typeof req.query.type === 'string' ? req.query.type : undefined

    const where: any = {}
    if (actorTokenId !== undefined && Number.isFinite(actorTokenId)) where.actorTokenId = actorTokenId
    if (type) where.type = type

    const [rows, total] = await Promise.all([
      prisma.moderatorAction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        include: {
          actor: { select: { tokenId: true, username: true } },
        },
      }),
      prisma.moderatorAction.count({ where }),
    ])

    return res.json({ rows, total })
  } catch (err: any) {
    console.error('GET /api/moderation/audit error:', err)
    return res.status(500).json({ error: 'Failed to fetch audit log' })
  }
})

export default router
