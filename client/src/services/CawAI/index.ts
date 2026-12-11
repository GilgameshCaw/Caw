// CawAI/index.ts
//
// Service entrypoint. Designed to be runnable two ways:
//
//   1. As a long-running Node process (VPS / Fly / dev box):
//        node -r ts-node/register client/src/services/CawAI/index.ts
//      Worker stays up, loops every cfg.pollIntervalMs.
//
//   2. As a Lambda handler (recommended for the reference operator
//      deployment): one Lambda invocation == one polling pass. The
//      EventBridge rule fires every 15 min and the handler exits
//      after processing pending mentions. State persists via S3 (or
//      EFS) at the path passed to BudgetTracker.
//
// The Service-interface export keeps it compatible with runServices.ts
// if an operator chooses to bundle it with the rest of the backend on
// one machine. The default recommendation is to run it OUT-OF-PROCESS
// from production for prompt-injection isolation — even though the
// LLM has no tools, the operator's Anthropic key still sits in the
// bot's env, and minimizing its blast radius is good hygiene.

import { Service, HeartbeatContext } from '../../Service'
import { loadConfig, CawAIConfig } from './config'
import { fetchNewMentions, markReplied, Cursor, loadCursor, saveCursor } from './mentionWatcher'
import { generateReply, clampReply, embedQuery } from './claude'
import { postReply } from './reply'
import { BudgetTracker } from './budget'
import { RagIndex } from './rag/search'

const SERVICE_NAME = 'CawAI'

// S3 cursor persistence for Lambda deployments where /tmp is ephemeral.
// Gated on cfg.s3Bucket being set — if absent, falls back to the
// local file path in mentionWatcher.ts.

async function loadCursorFromS3(cfg: CawAIConfig): Promise<Cursor> {
  if (!cfg.s3Bucket || !cfg.s3CursorKey) return loadCursor()
  try {
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3')
    const s3 = new S3Client({})
    const resp = await s3.send(new GetObjectCommand({
      Bucket: cfg.s3Bucket,
      Key: cfg.s3CursorKey,
    }))
    const body = await resp.Body?.transformToString('utf8')
    if (body) return JSON.parse(body) as Cursor
  } catch {
    // Object doesn't exist yet (first run) or S3 error — start fresh.
  }
  return { lastSeenNotificationId: 0 }
}

async function saveCursorToS3(cfg: CawAIConfig, cursor: Cursor): Promise<void> {
  if (!cfg.s3Bucket || !cfg.s3CursorKey) {
    await saveCursor(cursor)
    return
  }
  try {
    const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3')
    const s3 = new S3Client({})
    await s3.send(new PutObjectCommand({
      Bucket: cfg.s3Bucket,
      Key: cfg.s3CursorKey,
      Body: JSON.stringify(cursor),
      ContentType: 'application/json',
    }))
  } catch (e) {
    console.error('[CawAI] failed to save cursor to S3:', e)
    // Fall through — don't crash the whole pass on a cursor save failure.
  }
}

export interface RunOnceDeps {
  fetchNewMentions?: typeof fetchNewMentions
  embedQuery?: typeof embedQuery
  generateReply?: typeof generateReply
  postReply?: typeof postReply
  markReplied?: typeof markReplied
  persistCursor?: (cursor: Cursor) => Promise<void>
  failureCounts?: Map<number, number>
  maxRetriesPerMention?: number
}

const MAX_FAILURE_COUNT_ENTRIES = 500

export async function runOnce(
  cfg: CawAIConfig,
  rag: RagIndex,
  budget: BudgetTracker,
  cursor: Cursor,
  deps: RunOnceDeps = {},
): Promise<Cursor> {
  const _fetchNewMentions = deps.fetchNewMentions ?? fetchNewMentions
  const _embedQuery = deps.embedQuery ?? embedQuery
  const _generateReply = deps.generateReply ?? generateReply
  const _postReply = deps.postReply ?? postReply
  const _markReplied = deps.markReplied ?? markReplied
  const _persistCursor = deps.persistCursor ?? saveCursor
  const failureCounts = deps.failureCounts ?? new Map<number, number>()
  const maxRetriesPerMention = deps.maxRetriesPerMention ?? 3

  function recordFailureOrSkip(notificationId: number, reason: string): 'retry' | 'skip' {
    const count = (failureCounts.get(notificationId) ?? 0) + 1
    if (count >= maxRetriesPerMention) {
      failureCounts.delete(notificationId)
      console.error(
        `[CawAI] poison-pill mention notificationId=${notificationId} failed ${count} times (${reason}) — skipping and advancing cursor`,
      )
      return 'skip'
    }
    if (!failureCounts.has(notificationId) && failureCounts.size >= MAX_FAILURE_COUNT_ENTRIES) {
      const oldestKey = failureCounts.keys().next().value
      if (oldestKey !== undefined) failureCounts.delete(oldestKey)
    }
    failureCounts.set(notificationId, count)
    return 'retry'
  }

  if (!budget.hasBudget()) {
    console.log(`[CawAI] daily budget exhausted (cap=$${cfg.dailyUsdBudget}) — skipping pass`)
    return cursor
  }

  let advancedId = cursor.lastSeenNotificationId
  let hasUnprocessedOrFailed = false

  const { mentions, newCursor } = await _fetchNewMentions(cfg, cursor)
  if (mentions.length === 0) {
    console.log(`[CawAI] no new mentions`)
    if (newCursor.lastSeenNotificationId > advancedId) {
      await _persistCursor(newCursor)
      return newCursor
    }
    return cursor
  }
  console.log(`[CawAI] processing ${mentions.length} new mentions`)

  for (const m of mentions) {
    if (!budget.hasBudget()) {
      console.log(`[CawAI] budget exhausted mid-batch — stopping`)
      hasUnprocessedOrFailed = true
      break
    }

    // Embed the mention text using Voyage (input_type='query') so the
    // RAG retrieval finds contextually relevant chunks.
    let queryEmbedding: number[] = []
    try {
      queryEmbedding = await _embedQuery(m.cawText)
    } catch (e) {
      console.warn(`[CawAI] embed query failed for cawId=${m.cawId}: ${(e as Error).message} — proceeding with empty context`)
    }

    const retrieved = await rag.search(queryEmbedding, 8)
    const context = rag.formatForPrompt(retrieved)

    let gen: Awaited<ReturnType<typeof generateReply>>
    try {
      gen = await _generateReply(cfg, {
        userContent: m.cawText,
        authorHandle: m.authorUsername,
        retrievedContext: context,
      })
    } catch (e) {
      const msg = (e as Error).message
      console.warn(`[CawAI] generateReply failed for cawId=${m.cawId}: ${msg}`)
      if (recordFailureOrSkip(m.notificationId, `generateReply: ${msg}`) === 'skip') {
        if (!hasUnprocessedOrFailed && m.notificationId > advancedId) {
          advancedId = m.notificationId
          await _persistCursor({ lastSeenNotificationId: advancedId })
        }
        continue
      }
      hasUnprocessedOrFailed = true
      break
    }

    await budget.record(gen.usdCost)

    if (!gen.text || gen.text.trim().length === 0) {
      console.warn(`[CawAI] empty model output for cawId=${m.cawId} — skipping`)
      failureCounts.delete(m.notificationId)
      if (!hasUnprocessedOrFailed && m.notificationId > advancedId) {
        advancedId = m.notificationId
        await _persistCursor({ lastSeenNotificationId: advancedId })
      }
      continue
    }

    const finalText = clampReply(gen.text, cfg.maxReplyChars, cfg.aiMarker)

    let result: Awaited<ReturnType<typeof postReply>>
    try {
      result = await _postReply(cfg, {
        parentCawId: m.cawId,
        text: finalText,
      })
    } catch (e) {
      const msg = (e as Error).message
      console.warn(`[CawAI] postReply threw for cawId=${m.cawId}: ${msg}`)
      if (recordFailureOrSkip(m.notificationId, `postReply threw: ${msg}`) === 'skip') {
        if (!hasUnprocessedOrFailed && m.notificationId > advancedId) {
          advancedId = m.notificationId
          await _persistCursor({ lastSeenNotificationId: advancedId })
        }
        continue
      }
      hasUnprocessedOrFailed = true
      break
    }

    if (result.ok) {
      failureCounts.delete(m.notificationId)
      await _markReplied(cfg, [m.notificationId])
      console.log(`[CawAI] replied to cawId=${m.cawId} as cawId=${result.cawId}`)
      if (!hasUnprocessedOrFailed && m.notificationId > advancedId) {
        advancedId = m.notificationId
        await _persistCursor({ lastSeenNotificationId: advancedId })
      }
    } else {
      console.warn(`[CawAI] postReply failed for cawId=${m.cawId}: ${result.error}`)
      if (recordFailureOrSkip(m.notificationId, `postReply: ${result.error}`) === 'skip') {
        if (!hasUnprocessedOrFailed && m.notificationId > advancedId) {
          advancedId = m.notificationId
          await _persistCursor({ lastSeenNotificationId: advancedId })
        }
        continue
      }
      hasUnprocessedOrFailed = true
      break
    }
  }

  if (!hasUnprocessedOrFailed && newCursor.lastSeenNotificationId > advancedId) {
    advancedId = newCursor.lastSeenNotificationId
    await _persistCursor({ lastSeenNotificationId: advancedId })
  }

  return { lastSeenNotificationId: advancedId }
}

export const cawAIService: Service = {
  name: SERVICE_NAME,

  validateConfig(_cfg: unknown) {
    try { loadConfig(); return [] }
    catch (e) { return [e as Error] }
  },

  start(_configParam: unknown, ctx: HeartbeatContext) {
    const cfg = loadConfig()
    ctx.declareLoop('poll', cfg.pollIntervalMs * 3)

    let cursor: Cursor = { lastSeenNotificationId: 0 }
    const rag = new RagIndex()
    const budget = new BudgetTracker('./state/cawai-budget.json', cfg.dailyUsdBudget)
    const failureCounts = new Map<number, number>()

    let stopped = false
    let timer: NodeJS.Timeout | null = null

    const started = (async () => {
      await rag.load(cfg.ragIndexPath)
      await budget.load()
      cursor = await loadCursor()
      console.log(`[CawAI] started; profile=${cfg.profileTokenId} poll=${cfg.pollIntervalMs}ms cap=$${cfg.dailyUsdBudget}`)
    })()

    const tick = async () => {
      if (stopped) return
      try {
        cursor = await runOnce(cfg, rag, budget, cursor, { failureCounts })
        ctx.heartbeat('poll')
      } catch (e) {
        console.error(`[CawAI] tick error:`, e)
      } finally {
        if (!stopped) timer = setTimeout(tick, cfg.pollIntervalMs)
      }
    }

    started.then(() => { timer = setTimeout(tick, 1000) })

    return {
      started,
      async stop() {
        stopped = true
        if (timer) clearTimeout(timer)
      },
      async stats() {
        return {
          profileTokenId: cfg.profileTokenId,
          lastSeenNotificationId: cursor.lastSeenNotificationId,
          dailyBudgetRemainingUsd: budget.remaining(),
        }
      },
    }
  },
}

// Lambda handler — `handler(event, context)` shape so an EventBridge
// scheduled rule can trigger one polling pass and exit. Operators
// running on Lambda set the schedule cadence at the EventBridge rule
// level, not via CAW_AI_POLL_INTERVAL_MS.
export async function lambdaHandler(): Promise<{ ok: true }> {
  const cfg = loadConfig()
  const rag = new RagIndex()
  await rag.load(cfg.ragIndexPath)
  const budget = new BudgetTracker('/tmp/cawai-budget.json', cfg.dailyUsdBudget)
  await budget.load()

  // Load cursor from S3 at Lambda cold-start; /tmp is ephemeral.
  const cursor = await loadCursorFromS3(cfg)
  await runOnce(cfg, rag, budget, cursor, {
    persistCursor: (c) => saveCursorToS3(cfg, c),
  })

  return { ok: true }
}
