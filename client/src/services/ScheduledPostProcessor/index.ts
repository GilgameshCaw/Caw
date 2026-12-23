import { prisma } from '../../prismaClient'
import { scheduledPostLogger as logger } from '../../utils/scheduledPostLogger'
import { processHashtagsForCaw } from '../../tools/hashtags'
import { countManager } from '../CountManager'
import SmlTxt from 'smltxt'

// data.text arrives as smltxt-compressed hex (signed bytes); decompress for
// storage/display. Matches the helper in api/routes/actions.ts.
let _smlTxt: SmlTxt | undefined
function smlTxt(): SmlTxt {
  if (!_smlTxt) _smlTxt = SmlTxt.fromPkg()
  return _smlTxt
}
function decompressActionText(textField: unknown): string {
  if (typeof textField !== 'string' || !textField || textField === '0x') return ''
  const hex = textField.startsWith('0x') ? textField.slice(2) : textField
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) return ''
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  try { return smlTxt().decompress(bytes) } catch { return '' }
}

/**
 * Process a single scheduled post
 * Submits the signed action to the TxQueue and creates the optimistic pending caw
 */
async function processScheduledPost(scheduledPost: any): Promise<boolean> {
  logger.log(`Processing scheduled post ${scheduledPost.id} for user ${scheduledPost.userId}`)

  try {
    const signedAction = scheduledPost.signedAction as any

    if (!signedAction || !signedAction.signature) {
      logger.error(`Scheduled post ${scheduledPost.id} has no valid signedAction`)
      await prisma.scheduledCaw.update({
        where: { id: scheduledPost.id },
        data: { status: 'failed' }
      })
      return false
    }

    const { data, domain, types, signature } = signedAction

    // Validate required fields
    if (!data || !signature) {
      logger.error(`Scheduled post ${scheduledPost.id} missing required fields in signedAction`)
      await prisma.scheduledCaw.update({
        where: { id: scheduledPost.id },
        data: { status: 'failed' }
      })
      return false
    }

    // DO NOT MUTATE data.amounts here. Per feedback_validator_amounts_padding,
    // any change to a signed payload between sign-time and submit-time
    // flips the EIP-712 struct hash, breaks ecrecover, and surfaces as a
    // misleading "Session expired or not found" revert. The FE must
    // produce canonical-shaped amounts BEFORE signing.
    //
    // Fail loudly here on a malformed shape rather than silently fixing
    // it. Audit fix 2026-05-09 (Round 5 backend HIGH-1).
    if (data.amounts !== undefined && !Array.isArray(data.amounts)) {
      logger.error(`Scheduled post ${scheduledPost.id} has non-array amounts; rejecting`)
      await prisma.scheduledCaw.update({
        where: { id: scheduledPost.id },
        data: { status: 'failed' }
      })
      return false
    }
    if (Array.isArray(data.amounts)) {
      for (const amt of data.amounts) {
        if (typeof amt !== 'string' || amt === '' || amt === 'NaN' || isNaN(Number(amt))) {
          logger.error(`Scheduled post ${scheduledPost.id} has invalid amount entry: ${JSON.stringify(amt)}; rejecting`)
          await prisma.scheduledCaw.update({
            where: { id: scheduledPost.id },
            data: { status: 'failed' }
          })
          return false
        }
      }
    }

    // Create optimistic pending caw (same logic as actions.ts)
    try {
      logger.log(`Creating optimistic pending caw for user ${data.senderId}, cawonce ${data.cawonce}`)

      // Ensure user exists
      const user = await prisma.user.findUnique({
        where: { tokenId: data.senderId }
      })

      if (!user) {
        // Create user if doesn't exist (id = tokenId)
        await prisma.user.create({
          data: { id: data.senderId, tokenId: data.senderId, username: `user_${data.senderId}` }
        })
      }

      // data.text is smltxt-compressed hex (the signed bytes); decompress for
      // storage and URL extraction. The on-chain submission still uses the
      // original compressed data.text — the signature was over those bytes.
      const plaintext = decompressActionText(data.text)

      // Extract image URLs if present
      const imageUrlRegex = /(https?:\/\/[^\s]+\/uploads\/images\/[^\s]+\.(jpg|jpeg|png|gif|webp))/gi
      const imageUrls = plaintext.match(imageUrlRegex) || []
      const videoUrlRegex = /video:(https?:\/\/[^\s]+\/uploads\/videos\/[^\s]+\.(mp4|webm|mov|avi|mkv|ogg|ogv))/gi
      const videoMatches = [...plaintext.matchAll(videoUrlRegex)]
      const videoUrls = videoMatches.map((match: RegExpMatchArray) => match[1])

      // Remove URLs from text content
      let textContent = plaintext
      imageUrls.forEach((url: string) => {
        textContent = textContent.replace(url, '').trim()
      })
      videoMatches.forEach((match: RegExpMatchArray) => {
        textContent = textContent.replace(match[0], '').trim()
      })
      textContent = textContent.replace(/\n{3,}/g, '\n\n').trim()

      // For replies, find the parent caw ID. Receiver fields are 0/null for
      // top-level posts; for thread chunks 1..N they reference chunk 0.
      let originalCawId: number | undefined
      if (data.receiverId && data.receiverCawonce != null) {
        const parentCaw = await prisma.caw.findFirst({
          where: {
            userId: data.receiverId,
            cawonce: data.receiverCawonce,
          },
        })
        if (parentCaw) {
          originalCawId = parentCaw.id
          logger.log(`Found parent caw ID ${originalCawId} for reply`)
        }
      }

      // Replies (CAW with a parent) get a Reply record + commentCount bump.
      // Quotes are RECAW with parent, but ScheduledPostProcessor only handles CAW.
      const isReply = !!originalCawId

      // Atomic block — Caw upsert, Reply upsert, and CountManager increments
      // must succeed or fail together so counts never drift from records.
      // Mirrors the optimistic creation logic in /api/actions and /api/actions/batch.
      const { caw, replyWasNew, cawWasNew } = await prisma.$transaction(async (tx) => {
        const existingCaw = await tx.caw.findUnique({
          where: { userId_cawonce: { userId: data.senderId, cawonce: data.cawonce } },
        })
        const cawWasNew = !existingCaw

        const caw = await tx.caw.upsert({
          where: {
            userId_cawonce: { userId: data.senderId, cawonce: data.cawonce },
          },
          update: {
            status: 'PENDING',
            // Store originalCawId on the Caw row so the feed can group thread
            // replies under their parent. /api/actions and /api/actions/batch
            // both do this unconditionally; only the CountManager call below
            // skips it for replies (to avoid double-bumping recawCount).
            originalCawId: originalCawId || null,
            updatedAt: new Date(),
          },
          create: {
            userId: data.senderId,
            cawonce: data.cawonce,
            content: textContent,
            action: 'CAW',
            status: 'PENDING',
            originalCawId: originalCawId || null,
            imageData: imageUrls.length > 0 ? `urls:${imageUrls.join('|||')}` : scheduledPost.imageData || null,
            hasImage: imageUrls.length > 0 || scheduledPost.hasImage,
            videoData: videoUrls.length > 0 ? videoUrls.join('|||') : null,
            hasVideo: videoUrls.length > 0,
          },
        })

        // CountManager: bump user.cawCount for new pending posts. For replies
        // we pass originalCawId=null because reply commentCount is handled
        // below, not via onCawCreated (which would bump recawCount).
        if (cawWasNew) {
          await countManager.onCawCreated(tx, {
            id: caw.id,
            userId: data.senderId,
            action: 'CAW',
            originalCawId: null,
            status: 'PENDING',
          })
        }

        // Reply record + commentCount bump for replies
        let replyWasNew = false
        if (isReply && originalCawId) {
          const existingReply = await tx.reply.findUnique({
            where: {
              userId_cawId_replyCawId: {
                userId: data.senderId,
                cawId: originalCawId,
                replyCawId: caw.id,
              },
            },
          })
          replyWasNew = !existingReply
          await tx.reply.upsert({
            where: {
              userId_cawId_replyCawId: {
                userId: data.senderId,
                cawId: originalCawId,
                replyCawId: caw.id,
              },
            },
            update: { pending: true },
            create: {
              userId: data.senderId,
              cawId: originalCawId,
              replyCawId: caw.id,
              pending: true,
            },
          })
          if (replyWasNew) {
            await countManager.onReplyCreated(tx, {
              cawId: originalCawId,
              replyCawId: caw.id,
              pending: true,
            })
          }
        }

        return { caw, replyWasNew, cawWasNew }
      })

      logger.log(`Created pending caw: ID=${caw.id}, userId=${caw.userId}, cawonce=${caw.cawonce}, isReply=${isReply}, cawWasNew=${cawWasNew}, replyWasNew=${replyWasNew}`)

      // Process hashtags
      try {
        await processHashtagsForCaw(caw.id, textContent)
        logger.log(`Processed hashtags for caw ${caw.id}`)
      } catch (err) {
        logger.error(`Failed to process hashtags for caw ${caw.id}`, err)
      }

      // Create the transaction queue entry
      const txQueueEntry = await prisma.txQueue.create({
        data: {
          senderId: data.senderId,
          // Without this, the row lands with cawonce: NULL, which the
          // partial unique index TxQueue_senderId_cawonce_active_unique
          // (see migration 20260429100000) explicitly excludes via its
          // own `AND "cawonce" IS NOT NULL` clause -- so a NULL-cawonce
          // row is silently invisible to the duplicate-submission guard
          // that every other action path (e.g. api/routes/actions.ts's
          // insert) relies on. A processor restart or polling race
          // while a scheduled post is in flight could then insert a
          // second TxQueue row for the same underlying signed action,
          // with no DB-level protection to catch it.
          cawonce: data.cawonce,
          payload: { data, domain, types },
          signedTx: signature
        }
      })

      logger.log(`Created TxQueue entry ${txQueueEntry.id} for scheduled post ${scheduledPost.id}`)

      // Update scheduled post status to published with the caw ID
      await prisma.scheduledCaw.update({
        where: { id: scheduledPost.id },
        data: {
          status: 'published',
          publishedId: caw.id
        }
      })

      logger.log(`Scheduled post ${scheduledPost.id} successfully published as caw ${caw.id}`)
      return true
    } catch (cawErr) {
      logger.error(`Failed to create caw for scheduled post ${scheduledPost.id}`, cawErr)
      await prisma.scheduledCaw.update({
        where: { id: scheduledPost.id },
        data: { status: 'failed' }
      })
      return false
    }
  } catch (err) {
    logger.error(`Error processing scheduled post ${scheduledPost.id}`, err)
    await prisma.scheduledCaw.update({
      where: { id: scheduledPost.id },
      data: { status: 'failed' }
    })
    return false
  }
}

// A row claimed as 'processing' whose tick never finished (the process
// stopped mid-post, or a DB error also kept the 'failed' fallback from
// landing) is otherwise stuck for good: due-post selection reads only
// 'pending', the Scheduled page has no tab for 'processing', and
// DELETE /api/scheduled/:id refuses any row that is not 'pending'.
// No single post takes anywhere near this long once claimed.
const STALE_PROCESSING_MS = 10 * 60_000

/**
 * Return scheduled posts stuck in 'processing' to a state the worker and the
 * user can act on. If the dead tick already created the TxQueue entry, the
 * action was submitted, so finish the bookkeeping instead of queuing it a
 * second time: 'published', or 'failed' / 'cancelled' when that entry has
 * already failed or was cancelled (markTxQueueFailed only demotes a
 * 'published' row, so it skipped this one). Otherwise put the row back to
 * 'pending'.
 *
 * A scheduled post in 'processing' does not reserve its cawonce, so another
 * action by the same user may have taken it meanwhile. The entry only counts
 * as this post's when it carries this post's signature (a cancelled entry
 * has its signature blanked, so it is matched on the signed text instead).
 * When a live entry of another action holds the cawonce, this post can no
 * longer be sent and is marked 'failed'; another action's failed or
 * cancelled entry does not hold it.
 */
async function recoverStaleProcessing(now: Date) {
  const cutoff = new Date(now.getTime() - STALE_PROCESSING_MS)
  const stale = await prisma.scheduledCaw.findMany({
    where: { status: 'processing', updatedAt: { lte: cutoff } },
  })
  for (const row of stale) {
    const signed = row.signedAction as any
    const data = signed?.data
    const senderId = Number(data?.senderId ?? row.userId)
    const cawonce = row.cawonce ?? (data?.cawonce != null ? Number(data.cawonce) : null)
    const entries = cawonce != null
      ? await prisma.txQueue.findMany({
          where: { senderId, cawonce },
          select: { id: true, status: true, signedTx: true, payload: true },
          orderBy: { id: 'asc' },
        })
      : []
    const isOurs = (e: { signedTx: string; payload: any }) =>
      (signed?.signature && e.signedTx === signed.signature) ||
      (e.signedTx === '' && data?.text != null && e.payload?.data?.text === data.text)
    const ours = entries.filter(isOurs)
    const queued = ours.find(e => e.status !== 'failed' && e.status !== 'cancelled') ?? ours[ours.length - 1]

    // Guard on status + updatedAt so a tick that is still working on the row
    // (or an overlapping recovery) is never overwritten.
    const guard = { id: row.id, status: 'processing', updatedAt: row.updatedAt }

    if (queued && cawonce != null) {
      const caw = await prisma.caw.findUnique({
        where: { userId_cawonce: { userId: senderId, cawonce } },
        select: { id: true },
      })
      const status = queued.status === 'failed' ? 'failed'
        : queued.status === 'cancelled' ? 'cancelled'
        : 'published'
      const r = await prisma.scheduledCaw.updateMany({
        where: guard,
        data: { status, publishedId: caw?.id ?? null },
      })
      if (r.count > 0) logger.warn(`Scheduled post ${row.id} was left in processing after its TxQueue entry ${queued.id} (${queued.status}) was created; marked ${status}`)
    } else if (entries.some(e => e.status !== 'failed' && e.status !== 'cancelled')) {
      // Another action holds this cawonce (the unique index ignores failed
      // and cancelled rows, so only a live entry takes the number).
      const taker = entries.find(e => e.status !== 'failed' && e.status !== 'cancelled')!
      const r = await prisma.scheduledCaw.updateMany({
        where: guard,
        data: { status: 'failed' },
      })
      if (r.count > 0) logger.warn(`Scheduled post ${row.id} was left in processing and its cawonce ${cawonce} is now used by another action (TxQueue ${taker.id}); marked failed`)
    } else {
      // No entry, or only another action's failed / cancelled ones: the
      // number is still free, so retry as a post that never got stuck would.
      const r = await prisma.scheduledCaw.updateMany({
        where: guard,
        data: { status: 'pending' },
      })
      if (r.count > 0) logger.warn(`Scheduled post ${row.id} was left in processing without a TxQueue entry; returned to pending for retry`)
    }
  }
}

/**
 * Find and process all due scheduled posts
 */
async function processDueScheduledPosts() {
  logger.log('Checking for due scheduled posts...')

  try {
    const now = new Date()

    try {
      await recoverStaleProcessing(now)
    } catch (err) {
      logger.error('Failed to recover scheduled posts stuck in processing', err)
    }

    // Find all pending scheduled posts where scheduledAt <= now.
    // Order by threadIndex secondarily so chunk 0 of a thread is processed
    // before chunks 1..N (which reference chunk 0 via receiverId/receiverCawonce
    // and only resolve their parent caw once chunk 0 has been written).
    const dueScheduledPosts = await prisma.scheduledCaw.findMany({
      where: {
        status: 'pending',
        scheduledAt: { lte: now },
      },
      orderBy: [
        { scheduledAt: 'asc' },
        { threadId: 'asc' },
        { threadIndex: 'asc' },
      ],
    })

    if (dueScheduledPosts.length === 0) {
      logger.log('No due scheduled posts found')
      return
    }

    logger.log(`Found ${dueScheduledPosts.length} due scheduled posts to process`)

    let successCount = 0
    let failCount = 0
    // Track threads whose head (or any prior chunk) failed — any later chunk in
    // the same thread can't find its parent caw, so fail it fast rather than
    // running through processScheduledPost only to mis-link or orphan it.
    const failedThreadIds = new Set<string>()

    for (const scheduledPost of dueScheduledPosts) {
      if (scheduledPost.threadId && failedThreadIds.has(scheduledPost.threadId)) {
        // Scoped to status: 'pending' for the same reason as the claim
        // below: an unconditional update() here could clobber a row that
        // a concurrent, overlapping tick has already claimed (processing)
        // and is actively broadcasting on-chain. If that's the case, skip
        // it instead of overwriting -- the owning tick's own
        // processScheduledPost will resolve it to 'published' or 'failed'
        // on its own. Only actually mark 'failed' here if this tick is the
        // one that still finds it 'pending' (i.e. nobody else has touched
        // it yet).
        const skipResult = await prisma.scheduledCaw.updateMany({
          where: { id: scheduledPost.id, status: 'pending' },
          data: { status: 'failed' },
        })
        if (skipResult.count > 0) {
          logger.warn(`Skipping thread chunk ${scheduledPost.id} — earlier chunk in thread ${scheduledPost.threadId} failed`)
          failCount++
        } else {
          logger.log(`Thread chunk ${scheduledPost.id} was already claimed by another worker tick; not overwriting`)
        }
        continue
      }
      // Atomic status claim: pending -> processing. This is the actual
      // concurrency guard. processScheduledPost() never checks or sets
      // status until its own success/failure branches at the end, so two
      // overlapping ticks of this 60s-interval worker (a batch that takes
      // longer than 60s to process, DB/RPC slowness, etc.) could otherwise
      // both findMany the same still-pending row and both broadcast it
      // on-chain. updateMany's WHERE clause re-checks status: 'pending' at
      // the DB level, so only the tick that actually flips the row proceeds
      // -- a second, overlapping tick's updateMany affects 0 rows and is
      // skipped here rather than double-processing.
      //
      // MUST run as its own autocommit statement, not inside an
      // interactive $transaction alongside other work. The safety here
      // relies on this updateMany committing (and releasing its row lock)
      // immediately so a concurrent tick's updateMany sees the committed
      // 'processing' status right away. Wrapping this in a $transaction with
      // other statements would let overlapping ticks both still see
      // 'pending' until the outer transaction commits, reopening the exact
      // race this claim exists to close.
      const claimResult = await prisma.scheduledCaw.updateMany({
        where: { id: scheduledPost.id, status: 'pending' },
        data: { status: 'processing' },
      })
      if (claimResult.count === 0) {
        logger.log(`Scheduled post ${scheduledPost.id} was already claimed by another worker tick; skipping`)
        continue
      }

      const success = await processScheduledPost(scheduledPost)
      if (success) {
        successCount++
      } else {
        failCount++
        if (scheduledPost.threadId) failedThreadIds.add(scheduledPost.threadId)
      }
    }

    logger.log(`Processed ${dueScheduledPosts.length} scheduled posts: ${successCount} succeeded, ${failCount} failed`)
  } catch (err) {
    logger.error('Fatal error during scheduled post processing', err)
  }
}

/**
 * Start the background worker
 * Runs every minute to check for due scheduled posts
 */
function startScheduledPostWorker(heartbeat?: () => void) {
  const date = new Date().toISOString().split('T')[0]
  console.log(`[ScheduledPostProcessor] Starting background worker... Logs will be written to logs/scheduled-posts-${date}.log`)
  logger.log('Starting background worker...')

  const runAndBeat = async () => {
    try {
      await processDueScheduledPosts()
    } finally {
      heartbeat?.()
    }
  }

  // Run immediately on startup
  runAndBeat()

  // Then run every minute
  setInterval(runAndBeat, 60 * 1000) // 1 minute
}

// Export for use as a service
export const scheduledPostProcessorService = {
  name: 'ScheduledPostProcessor',

  validateConfig(cfg: unknown) {
    // No configuration needed for this service
    return []
  },

  start(_cfg: unknown, ctx: import('../../Service').HeartbeatContext) {
    ctx.declareLoop('scheduled-posts', 5 * 60_000) // 5× 1-minute interval
    startScheduledPostWorker(() => ctx.heartbeat('scheduled-posts'))

    return {
      started: Promise.resolve(),
      async stop() {
        logger.log('Stopping ScheduledPostProcessor service...')
        logger.close()
        await prisma.$disconnect()
      },
      stats: async () => {
        const pendingCount = await prisma.scheduledCaw.count({ where: { status: 'pending' } })
        const publishedToday = await prisma.scheduledCaw.count({
          where: {
            status: 'published',
            updatedAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) }
          }
        })
        return `Pending: ${pendingCount}, Published today: ${publishedToday}`
      }
    }
  }
}

// Exported for tests.
export { recoverStaleProcessing, STALE_PROCESSING_MS }
