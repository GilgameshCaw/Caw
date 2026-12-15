//src/services/ActionProcessor/index.ts
import { ActionType as PrismaActionType } from '@prisma/client'
import { prisma } from '../../prismaClient'
import { Service } from '../../Service'
import Redis from 'ioredis'
import { z } from 'zod'
import { createOrFindAction, ensureActionExists } from './actionCreation'
import { processDomainEffects, resolveActionUsers } from './domainProcessor'
import type { RawAction } from './types'
import { StaleTokenError } from '../UserService'
import { CawNotFoundError } from './actionHandlers'
import { CAW_ACTIONS_ADDRESS, CAW_ACTIONS_ERC1271_ADDRESS } from '../../abi/addresses'
import { span } from '../../utils/trace'
import getActionType from '../../abi/getActionType'
// Static imports — were previously dynamic (`await import('../StakeLedger')`)
// inside hot-path try/catches. The dynamic form trips
// ERR_UNSUPPORTED_DIR_IMPORT under Node 22 + tsx/cjs because Node's runtime
// resolver doesn't probe `index.ts` for directory imports the way tsx's
// rewriter does for static imports. No circular-import risk: StakeLedger
// only `type`-imports from ActionProcessor/types (erased at compile time).
// Reported by Zin running the standard .nvmrc environment.
import { verifyMultiplier, recordAction } from '../StakeLedger'

const Config = z.object({
  redisUrl: z.string().optional().default('redis://127.0.0.1:6379'),
})

export const actionProcessorService: Service = {
  name: 'ActionProcessor',

  validateConfig(cfg) {
    const res = Config.safeParse(cfg)
    return res.success ? [] : res.error.errors.map(e => new Error(e.message))
  },

  start(_cfg, ctx) {
    const { redisUrl } = Config.parse(_cfg)
    const redis = new Redis(redisUrl)
    let stopRequested = false

    // ActionProcessor is event-driven (Redis pub/sub). We heartbeat on each
    // message processed AND via a periodic idle ping so the watchdog knows
    // we're still listening during quiet periods.
    ctx.declareLoop('listen', 2 * 60_000) // Any quiet period over 2 min is suspicious
    const idleHeartbeat = setInterval(() => {
      if (!stopRequested) ctx.heartbeat('listen')
    }, 30_000)

    const started = (async () => {
      await prisma.$connect()
      ctx.heartbeat('listen') // Mark alive after connect

      // Resume from last processed action's rawEventId instead of reprocessing everything on restart
      const lastAction = await prisma.action.findFirst({
        orderBy: { id: 'desc' },
        select: { rawEventId: true }
      })
      let lastId = lastAction?.rawEventId ?? 0
      console.log(`[ActionProcessor] Resuming from lastId=${lastId}`)

      // Serialize all event processing (backlog, live catch-up, retries).
      // ioredis fires the 'message' handler per message without awaiting the
      // previous invocation, so a burst of messages would run handleRawEvent()
      // concurrently — and they race on StakeLedger's shared in-memory
      // s.multiplier (read-modify-write), which can corrupt the running ledger
      // and reorder RewardMultiplierSnapshot rows. Chaining onto a single
      // promise tail forces strict FIFO, one event in flight at a time.
      // (zinsanjp Issue 2.) The tail starts blocked until the backlog drain
      // below has finished, so nothing queued by an early message overlaps it.
      let releaseBacklog: () => void = () => {}
      let processChain: Promise<void> = new Promise<void>(resolve => { releaseBacklog = resolve })

      // Debounced block-boundary verify for the live path. Unlike the backlog,
      // we can't peek the next event's block number, so we can't tell mid-block
      // events from the last one. Instead we defer verifyMultiplier() until the
      // event stream goes quiet for VERIFY_DEBOUNCE_MS — by which point every
      // ActionsProcessed event sharing a block has been applied, and the chain
      // value we read matches our fully-advanced running state. Same-block
      // bursts arrive far closer together than this window. (zinsanjp Issue 1.)
      const VERIFY_DEBOUNCE_MS = 750
      let verifyTimer: NodeJS.Timeout | null = null
      const scheduleVerify = () => {
        if (verifyTimer) clearTimeout(verifyTimer)
        verifyTimer = setTimeout(() => {
          verifyTimer = null
          if (stopRequested) return
          // Run the check on the processing chain, never beside it: a timer
          // that fires while a catch-up chunk is still being applied would
          // compare a mid-block running state against the chain's
          // block-final value and report a false DIVERGENCE. Skip it while
          // stored rows are still waiting; the catch-up that applies them
          // schedules the check again once it has drained.
          processChain = processChain.then(async () => {
            if (stopRequested) return
            const waiting = await prisma.rawEvent.findFirst({
              where: { id: { gt: lastId }, contractAddress: { in: LIVE_CONTRACTS } },
              select: { id: true },
            })
            if (waiting) return
            await runVerifyMultiplier()
          }).catch(err => {
            console.error('[ActionProcessor] Verify pass error:', err)
          })
        }, VERIFY_DEBOUNCE_MS)
      }

      // Live path: a 'raws' message is only a wake-up signal. Redis pub/sub
      // does not buffer, so a publish can be missed (the window before
      // SUBSCRIBE takes effect, a dropped subscriber connection, a publish
      // that failed after the row was stored). Processing only the id named
      // in the message left every missed row behind for good: the next
      // message moves lastId past it, and the restart cursor (newest Action's
      // rawEventId) is past it too. Instead, read every stored row after
      // lastId in id order, the same way the backlog does.
      const LIVE_CONTRACTS = [CAW_ACTIONS_ADDRESS as string]
      if (CAW_ACTIONS_ERC1271_ADDRESS) LIVE_CONTRACTS.push(CAW_ACTIONS_ERC1271_ADDRESS as string)
      const LIVE_CHUNK = 1000
      const catchUpLive = async () => {
        let applied = false
        try {
          while (!stopRequested) {
            const rows = await prisma.rawEvent.findMany({
              where: { id: { gt: lastId }, contractAddress: { in: LIVE_CONTRACTS } },
              orderBy: { id: 'asc' },
              take: LIVE_CHUNK,
            })
            if (rows.length === 0) return
            for (const raw of rows) {
              if (stopRequested) return
              try {
                // Defer the multiplier check until the catch-up has drained
                // (see scheduleVerify), not per event or per chunk: a chunk
                // boundary can fall in the middle of a block.
                await handleRawEvent(raw, /* skipVerify */ true)
              } catch (err) {
                if (err instanceof StaleTokenError) {
                  console.warn(`[ActionProcessor] Skipping stale event ${raw.id}: ${(err as Error).message}`)
                } else {
                  console.error(`[ActionProcessor] Failed to process event ${raw.id} (queued for retry):`, err)
                  if (!(await noteFailedEvent(raw.id, err))) {
                    // Not durably registered: keep lastId before this row so
                    // the next pass (next message or the 60s timer) retries it.
                    console.error(`[ActionProcessor] Could not register event ${raw.id} for retry; holding the live cursor at ${lastId}`)
                    return
                  }
                }
              }
              lastId = raw.id
              applied = true
              ctx.heartbeat('listen')
            }
            if (rows.length < LIVE_CHUNK) return
          }
        } finally {
          if (applied) scheduleVerify()
        }
      }
      // Coalesce wake-ups: one queued catch-up already reads every row stored
      // after lastId, so a burst of messages (or duplicate publishes) must not
      // queue one empty query each. The flag is cleared when the queued pass
      // starts, so a message that arrives while it runs still queues exactly
      // one more pass for rows stored after its query.
      let catchUpQueued = false
      const enqueueCatchUp = () => {
        if (catchUpQueued) return
        catchUpQueued = true
        processChain = processChain.then(async () => {
          catchUpQueued = false
          if (!stopRequested) await catchUpLive()
        }).catch(err => {
          // A rejection here would poison the chain tail for all subsequent
          // events. Log and reset so the next message starts a clean link.
          console.error('[ActionProcessor] Live event chain error:', err)
        })
      }

      redis.on('message', (_channel, msg) => {
        const rawEventId = Number(msg)
        // ignore duplicates or out‑of‑order
        if (rawEventId <= lastId) return
        enqueueCatchUp()
      })

      // Subscribe BEFORE draining the backlog so a row stored while the
      // backlog runs still produces a message; it waits on the blocked chain.
      await redis.subscribe('raws')

      // True while the newest applied backlog row skipped its check (the
      // last row of a full chunk). If the next query then comes back empty,
      // no row of the backlog is ever treated as a boundary, so the check
      // is scheduled once after the backlog instead.
      let backlogVerifyPending = false
      try {
        // Page through the backlog in chunks so restart after a large gap doesn't
        // load everything into memory at once. At 1M raw events this would OOM.
        const BACKLOG_CHUNK = 1000
        let holdBacklog = false
        while (!stopRequested && !holdBacklog) {
          const backlog = await prisma.rawEvent.findMany({
            where: {
              id: { gt: lastId },
              contractAddress: CAW_ACTIONS_ADDRESS
            },
            orderBy: { id: 'asc' },
            take: BACKLOG_CHUNK,
          })
          if (backlog.length === 0) break
          const startOfChunk = lastId
          for (let i = 0; i < backlog.length; i++) {
            const raw = backlog[i]
            if (stopRequested) break
            // Only verify the reward multiplier at a block boundary: when the
            // next event in the backlog belongs to a different block. Verifying
            // mid-block reads a chain value that already reflects later
            // same-block events our running state hasn't applied yet →
            // false-positive DIVERGENCE. (zinsanjp, cross-node confirmed.)
            // The last row of a FULL chunk is not a boundary: the block can
            // continue in the next chunk, so leave the check to the next
            // boundary (or to the catch-up's drained check after the backlog).
            const next = backlog[i + 1]
            const atBlockBoundary = next
              ? next.blockNumber !== raw.blockNumber
              : backlog.length < BACKLOG_CHUNK
            try {
              await handleRawEvent(raw, /* skipVerify */ !atBlockBoundary)
              lastId = raw.id
              backlogVerifyPending = !atBlockBoundary
            } catch (err) {
              if (err instanceof StaleTokenError) {
                console.warn(`[ActionProcessor] Skipping stale event ${raw.id}: ${err.message}`)
                lastId = raw.id
              } else {
                // Do NOT stop the backlog here. A single failing event used to
                // `break` (874c1f4). Record it in the persistent retry
                // registry, advance past it, and let the retry loop (below)
                // bring it back with backoff. Nothing halts, nothing is
                // silently dropped.
                console.error(`[ActionProcessor] Failed to process backlog event ${raw.id} (queued for retry):`, err)
                if (!(await noteFailedEvent(raw.id, err))) {
                  // Not durably registered: stop the backlog with lastId
                  // still before this row. The live catch-up that runs after
                  // the backlog resumes from here and retries it.
                  console.error(`[ActionProcessor] Could not register backlog event ${raw.id} for retry; holding the cursor at ${lastId}`)
                  holdBacklog = true
                  break
                }
                lastId = raw.id
              }
            }
            ctx.heartbeat('listen')
          }
          // Defensive: lastId always advances above, but keep the guard so a
          // future edit can't turn this into a tight re-fetch loop.
          if (!holdBacklog && lastId === startOfChunk) {
            console.warn('[ActionProcessor] Backlog stuck — no events processed in chunk, bailing out')
            break
          }
        }
      } finally {
        releaseBacklog()
      }
      // Pick up anything stored while the backlog was draining.
      enqueueCatchUp()
      // A backlog that ended on a full chunk never reached a boundary. Queue
      // the check behind the catch-up; scheduleVerify() skips it while rows
      // are still waiting, and the catch-up that applies them schedules it again.
      if (backlogVerifyPending) scheduleVerify()

      // Retry loop for the failed-event registry. Chained onto processChain
      // so a retry never runs concurrently with a live event (StakeLedger's
      // in-memory state is not safe under concurrent handleRawEvent calls).
      // Each entry backs off exponentially from RETRY_BASE_MS up to
      // RETRY_MAX_MS; after RETRY_LOUD_AFTER attempts it is logged as an
      // error on every pass so an operator sees it, but it keeps retrying
      // and never blocks other events. The same pass also runs a catch-up,
      // so a row whose publish was lost is picked up within a minute even
      // if no later message arrives.
      retryTimer = setInterval(() => {
        if (stopRequested) return
        enqueueCatchUp()
        processChain = processChain.then(async () => {
          if (stopRequested) return
          const touched = await retryFailedEvents()
          if (touched) scheduleVerify()
        }).catch(err => {
          console.error('[ActionProcessor] Retry pass error:', err)
        })
      }, RETRY_INTERVAL_MS)

    })()

    return {
      started,
      async stop() {
        stopRequested = true
        clearInterval(idleHeartbeat)
        if (retryTimer) clearInterval(retryTimer)
        await prisma.$disconnect()
      },
      stats: async () => {
        const failed = await loadFailedEvents()
        const n = Object.keys(failed).length
        return `actions: ${await prisma.action.count()}${n > 0 ? `, failed-events awaiting retry: ${n}` : ''}`
      },
    }
  }
}

// ---------------------------------------------------------------------------
// Failed-event retry registry.
//
// A RawEvent whose processing throws (RPC hiccup, transient DB error, or a
// genuinely poisoned payload) must neither halt the indexer nor be dropped.
// The registry is a small JSON document in ChainData (durable, no migration)
// keyed by rawEvent id, holding the attempt count and the next retry time.
// handleRawEvent is safe to re-run for the same RawEvent: createOrFindAction
// finds the existing Action row, the domain checks skip effects already
// applied, and StakeLedger.recordAction ignores (block, logIndex) pairs at or
// below its cursor.
//
// Known limitation, unchanged from before: a retried event's stake-ledger
// effects land out of block order and are skipped by recordAction's cursor,
// so the ledger can drift until the daily reconciler corrects it. The old
// `continue` behaviour had the same property; the old `break` behaviour lost
// the events entirely.
// ---------------------------------------------------------------------------

const FAILED_EVENTS_KEY = 'action-processor:failed-raw-events'
const RETRY_INTERVAL_MS = 60_000
const RETRY_BASE_MS = 60_000
const RETRY_MAX_MS = 60 * 60_000
const RETRY_LOUD_AFTER = 5
let retryTimer: NodeJS.Timeout | null = null

type FailedEventEntry = { attempts: number; nextRetryAt: number; lastError: string; firstFailedAt: number }
type FailedEventRegistry = Record<string, FailedEventEntry>

async function readFailedEvents(): Promise<FailedEventRegistry> {
  const row = await prisma.chainData.findUnique({ where: { key: FAILED_EVENTS_KEY } })
  const v = row?.value
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as FailedEventRegistry) : {}
}

async function loadFailedEvents(): Promise<FailedEventRegistry> {
  try {
    return await readFailedEvents()
  } catch (err: any) {
    console.warn('[ActionProcessor] Could not load failed-event registry:', err?.message ?? err)
    return {}
  }
}

/** Returns false when the registry could not be written. */
async function saveFailedEvents(reg: FailedEventRegistry): Promise<boolean> {
  try {
    await prisma.chainData.upsert({
      where: { key: FAILED_EVENTS_KEY },
      update: { value: reg },
      create: { key: FAILED_EVENTS_KEY, value: reg },
    })
    return true
  } catch (err: any) {
    console.warn('[ActionProcessor] Could not save failed-event registry:', err?.message ?? err)
    return false
  }
}

/**
 * Record a failed event in the durable retry registry. Returns true only
 * when the entry was written. Callers must not move their cursor past the
 * event otherwise: nothing else would ever bring it back.
 */
async function noteFailedEvent(rawEventId: number, err: unknown): Promise<boolean> {
  let reg: FailedEventRegistry
  try {
    // Strict read: a registry we could not read must not be overwritten
    // with a fresh one holding only this entry.
    reg = await readFailedEvents()
  } catch (loadErr: any) {
    console.warn('[ActionProcessor] Could not load failed-event registry:', loadErr?.message ?? loadErr)
    return false
  }
  const prev = reg[String(rawEventId)]
  const attempts = (prev?.attempts ?? 0) + 1
  const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS)
  reg[String(rawEventId)] = {
    attempts,
    nextRetryAt: Date.now() + delay,
    lastError: String((err as any)?.message ?? err).slice(0, 300),
    firstFailedAt: prev?.firstFailedAt ?? Date.now(),
  }
  return await saveFailedEvents(reg)
}

/** One retry pass. Returns true when at least one event was re-processed. */
async function retryFailedEvents(): Promise<boolean> {
  const reg = await loadFailedEvents()
  const ids = Object.keys(reg)
  if (ids.length === 0) return false
  const now = Date.now()
  let touched = false
  let changed = false
  for (const id of ids) {
    const entry = reg[id]
    if (entry.nextRetryAt > now) continue
    const rawEventId = Number(id)
    const raw = await prisma.rawEvent.findUnique({ where: { id: rawEventId } })
    if (!raw) {
      console.warn(`[ActionProcessor] Retry: RawEvent ${rawEventId} no longer exists; dropping from registry`)
      delete reg[id]
      changed = true
      continue
    }
    try {
      await handleRawEvent(raw, /* skipVerify */ true)
      console.log(`[ActionProcessor] Retry succeeded for event ${rawEventId} after ${entry.attempts} failed attempt(s)`)
      delete reg[id]
      touched = true
      changed = true
    } catch (err) {
      if (err instanceof StaleTokenError) {
        console.warn(`[ActionProcessor] Retry: event ${rawEventId} is stale; dropping from registry: ${err.message}`)
        delete reg[id]
        changed = true
        continue
      }
      const attempts = entry.attempts + 1
      const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS)
      reg[id] = {
        attempts,
        nextRetryAt: now + delay,
        lastError: String((err as any)?.message ?? err).slice(0, 300),
        firstFailedAt: entry.firstFailedAt,
      }
      changed = true
      const level = attempts >= RETRY_LOUD_AFTER ? console.error : console.warn
      level(
        `[ActionProcessor] Retry ${attempts} failed for event ${rawEventId}` +
        `${attempts >= RETRY_LOUD_AFTER ? ' — NEEDS OPERATOR ATTENTION (still retrying)' : ''}` +
        `; next attempt in ${Math.round(delay / 1000)}s: ${reg[id].lastError}`,
      )
    }
  }
  if (changed) await saveFailedEvents(reg)
  return touched
}



/**
 * handleRawEvent
 * @description process one rawEvent into actions and domain rows
 */
async function handleRawEvent(raw: { id: number, chainId: number, data: any, blockNumber: bigint, logIndex: number, transactionHash: string, topics: any, createdAt: Date }, skipVerify = false) {
  const list = Array.isArray(raw.data) ? raw.data : [raw.data];
  // ActionsProcessed event signature: (uint32 indexed networkId, uint32
  // indexed validatorId, uint16 actionCount, bytes32 batchHash). We only
  // need validatorId for ledger attribution (validator tip recipient).
  // topics[0] = sig hash, topics[1] = networkId, topics[2] = validatorId.
  const topics = Array.isArray(raw.topics) ? raw.topics : []
  let validatorId = 0
  if (topics[2]) {
    try { validatorId = Number(BigInt(String(topics[2]))) } catch {}
  }
  let actionIndex = 0
  for (const rawAction of list) {
    if (!filterAction(rawAction)) {
      actionIndex++
      continue
    }
    await handleRawAction(raw, rawAction, validatorId, actionIndex);
    actionIndex++
  }

  // After all actions in this ActionsProcessed event are applied, ask
  // chain for rewardMultiplier() once and assert equality with our
  // running state. Outside any DB tx — the RPC must not extend a tx
  // timeout. Best-effort: a transient RPC failure logs a warn and
  // skips the check; the daily reconciler is the deeper safety net.
  //
  // skipVerify defers the check to a block boundary. A single block can
  // carry multiple ActionsProcessed events (separate RawEvents, distinct
  // logIndex), and on-chain rewardMultiplier() already reflects EVERY
  // action in the block. Verifying after each individual event would read
  // a chain value that's ahead of our running s.multiplier and report a
  // false-positive DIVERGENCE. The caller is responsible for invoking
  // runVerifyMultiplier() once the block is fully drained.
  if (skipVerify) return
  await runVerifyMultiplier()
}

/**
 * runVerifyMultiplier
 * @description Best-effort wrapper around StakeLedger.verifyMultiplier that
 * swallows transient RPC failures. Pulled out of handleRawEvent so the
 * block-boundary call sites (backlog look-ahead + subscription debounce)
 * can invoke it directly.
 */
async function runVerifyMultiplier(): Promise<void> {
  try {
    await verifyMultiplier()
  } catch (err) {
    console.warn('[ActionProcessor] StakeLedger verifyMultiplier failed:', err)
  }
}


async function handleRawAction(raw: { id: number, chainId: number, blockNumber: bigint, logIndex: number, transactionHash: string, createdAt: Date }, rawAction: RawAction, validatorId: number, actionIndex: number): Promise<void> {
  const rawId = raw.id
  const chainId = raw.chainId
  await span('actionprocessor.handle', {
    'action.type': getActionType(Number(rawAction.actionType)),
    'action.sender': Number(rawAction.senderId),
    'raw_event.id': rawId,
  }, async () => {
    // Resolve users BEFORE opening any transaction. Prisma's default 5s tx
    // timeout was tripping when a batch of N actions opened N parallel
    // transactions and each called findOrCreateUser inside — Postgres
    // row-locks on the same user serialized them past 5s. User creation is
    // idempotent, so it doesn't need tx semantics anyway.
    let resolved
    try {
      resolved = await resolveActionUsers(rawAction)
    } catch (err: any) {
      if (err instanceof StaleTokenError) {
        console.warn(`[ActionProcessor] Skipping stale action (sender=${rawAction.senderId}): ${err.message}`)
        return
      }
      console.error('[ActionProcessor] Failed to resolve action users:', err)
      return
    }

    // Tx1: persist the Action row. This MUST land independently of domain
    // processing — the Action row is the local mirror of an on-chain fact
    // and is the evidence ValidatorService.resolveCawonceUsed uses to tell
    // "we already processed this cawonce" from "a different action collided
    // on this cawonce." If we let domain failures roll back the Action row
    // (the previous behavior), the next time the same sender tries to use
    // the same cawonce we can't tell those cases apart and surface a
    // spurious "Cawonce already used" to the user.
    let action
    let shouldProcessDomain
    try {
      const result = await prisma.$transaction(async (tx) => {
        return await createOrFindAction(tx, rawId, chainId, rawAction, {
          txHash: raw.transactionHash,
          blockNumber: Number(raw.blockNumber),
          validatorId,
        })
      }, { timeout: 30_000 })
      action = result.action
      shouldProcessDomain = result.shouldProcessDomain
    } catch (err: any) {
      // P2002 from createOrFindAction: another worker created this Action
      // row first. Recover by treating it as "exists, may need domain
      // processing" — the existence-check path inside createOrFindAction
      // would have done the same on a fresh call.
      if (err.message?.includes('Action already exists (race condition)')) {
        const existing = await prisma.action.findFirst({
          where: { chainId, senderId: rawAction.senderId, cawonce: rawAction.cawonce },
        })
        if (!existing) {
          console.error('[ActionProcessor] Race-condition recovery failed: Action vanished after P2002')
          return
        }
        action = existing
        shouldProcessDomain = true
      } else {
        console.error('[ActionProcessor] Failed to persist Action row:', err)
        return
      }
    }

    if (!shouldProcessDomain) return

    // Tx2: domain side effects (Like/Follow/Reply/Tip rows, count bumps,
    // hashtags, notifications). If this throws — most often
    // CawNotFoundError because the target caw isn't yet indexed locally —
    // the rollback is contained to domain rows. The Action row from Tx1
    // stays put, and a future re-run (manual rescan, or anything that
    // re-feeds this rawId) will re-enter via createOrFindAction's
    // existing-action path and call processDomainEffects again because
    // checkDomainObjectExists will return false.
    //
    // Deadlock retry: concurrent indexer workers updating shared count
    // columns (User followingCount/followerCount, Caw likeCount, etc.) can
    // deadlock when two transactions acquire row locks in opposite orders.
    // Postgres surfaces this as SQLSTATE 40P01 → Prisma error code P2034.
    // We retry the whole Tx2 a small number of times with jittered backoff
    // so a transient deadlock victim still lands its domain rows instead of
    // leaving an Action row without its Like/Follow/etc.
    try {
      let lastErr: any = null
      const MAX_TX2_RETRIES = 3
      for (let attempt = 0; attempt <= MAX_TX2_RETRIES; attempt++) {
        try {
          await prisma.$transaction(async (tx) => {
            const validAction = await ensureActionExists(tx, rawId, action)
            await processDomainEffects(tx, validAction, rawAction, resolved)
          }, { timeout: 30_000 })
          lastErr = null
          break
        } catch (err: any) {
          // P2034 is Prisma's wrapper for postgres 40P01 (deadlock_detected).
          // The error message also contains "deadlock detected" on raw paths,
          // so match either to be safe.
          const isDeadlock = err?.code === 'P2034'
            || /deadlock detected/i.test(err?.message || '')
          if (isDeadlock && attempt < MAX_TX2_RETRIES) {
            const backoffMs = 20 + Math.floor(Math.random() * 80) * (attempt + 1)
            console.warn(`[ActionProcessor] Tx2 deadlock (attempt ${attempt + 1}/${MAX_TX2_RETRIES + 1}), retrying in ${backoffMs}ms`)
            await new Promise(r => setTimeout(r, backoffMs))
            lastErr = err
            continue
          }
          lastErr = err
          throw err
        }
      }
      if (lastErr) throw lastErr
    } catch (err: any) {
      if (err instanceof CawNotFoundError) {
        // Like/reply/tip targets a caw we don't have indexed — most often
        // because the local node started after the original caw, was
        // running a different networkId at the time, or the target caw
        // hasn't been processed yet (its own RawEvent is later in the
        // backlog or also failed domain processing on a prior pass).
        // Action row is recorded; the side-effect didn't land. Quiet warn.
        console.warn(`[ActionProcessor] Domain processing skipped for unknown caw (user=${err.userId} cawonce=${err.cawonce}, type=${getActionType(Number(rawAction.actionType))})`)
        return
      }
      console.error('[ActionProcessor] Domain processing failed (Action row persisted):', err)
    }

    // Tx3: StakeLedger snapshot. Independent commit per
    // feedback_two_tx_split_pattern — a ledger bug must NOT roll back
    // the domain rows from Tx2. Ledger writes are append-only mirror
    // facts and tolerate replay; the (blockNumber, logIndex,
    // actionIndex) primary key dedupes RewardMultiplierSnapshot. On
    // ledger failure we log and continue — the per-event multiplier
    // checksum in handleRawEvent will halt the writer if state has
    // drifted.
    try {
      const postCommit = await prisma.$transaction(async (tx) => {
        return await recordAction(tx, {
          rawAction,
          validatorId,
          blockNumber: raw.blockNumber,
          blockTimestamp: raw.createdAt,
          txHash: raw.transactionHash,
          logIndex: raw.logIndex,
          actionIndex,
        })
      }, { timeout: 30_000 })
      // Apply in-memory mutation strictly AFTER the DB transaction commits
      // successfully. NEVER move this inside the $transaction callback: memory
      // must never lead the DB (orphan mutation on rollback / double count on
      // Prisma deadlock retry).
      postCommit?.()
    } catch (err: any) {
      console.error('[ActionProcessor] StakeLedger snapshot failed (domain rows committed):', err?.message ?? err)
    }
  })
}

// NOTE: Helper functions moved to separate modules:
// - findCawId moved to actionHandlers.ts
// - User creation handled by UserService
// - Domain object checks moved to domainObjectChecks.ts
// - Action creation moved to actionCreation.ts

// allow all actions for now
function filterAction(_a: any): boolean {
  return true
}
