// Indexes the L2 ledger's OwnerSet event into TokenOwnerSince (see utils/ownerSigned.ts).
// Its own loop and cursor, so it cannot hold up the session/auth loop.
import { Contract, type JsonRpcProvider } from 'ethers'
import { prisma } from '../../prismaClient'
import { CAW_NAMES_L2_ADDRESS } from '../../abi/addresses'
import { recordOwnerSet } from '../../utils/ownerSigned'

const OWNER_SET_ABI = ['event OwnerSet(uint32 tokenId, address newOwner)'] as const

export const SYNC_BLOCK_KEY = 'l2_owner_set_last_synced_block'
export const OWNER_SET_GEN_KEY = 'l2_owner_set_generation'
const CHUNK_SIZE = 2000 // blocks per getLogs call, as in the L2 session loop
// getLogs calls per run; a node far behind the head catches up over several runs.
const MAX_CHUNKS_PER_RUN = 25
const DEFAULT_BUMP_LOCK_TIMEOUT_MS = 3000

export class StaleGenerationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StaleGenerationError'
  }
}

let generation = 0
let stopped = false
let dbGeneration: number | null = null
let dbGenerationPromise: Promise<number> | null = null
let inFlight: Promise<void> | null = null

/**
 * Atomically increment the durable OwnerSet sync generation in PostgreSQL and
 * synchronize the in-memory `dbGeneration` fence token.
 * Concurrent calls within the same in-memory `generation` coalesce onto the
 * in-flight bump so `start()` and the first tick cannot race and double-bump.
 *
 * Uses a bounded `SET LOCAL lock_timeout` inside a transaction so a contended
 * row lock fails fast instead of hanging startup or shutdown indefinitely.
 */
export async function bumpOwnerSetGeneration(opts?: {
  forStop?: boolean
  lockTimeoutMs?: number
}): Promise<number> {
  const forStop = opts?.forStop === true
  const lockTimeoutMs = Math.max(1, Math.trunc(opts?.lockTimeoutMs ?? DEFAULT_BUMP_LOCK_TIMEOUT_MS))
  if (!forStop && dbGenerationPromise) return dbGenerationPromise
  const myGen = generation
  const p = (async () => {
    const runUpsert = async (tx: { $queryRaw: typeof prisma.$queryRaw }) =>
      tx.$queryRaw<Array<{ gen: bigint | number }>>`
        INSERT INTO "ChainData" ("key", "value", "createdAt", "updatedAt")
        VALUES (${OWNER_SET_GEN_KEY}, '{"gen":1}'::json, NOW(), NOW())
        ON CONFLICT ("key") DO UPDATE
        SET
          "value" = jsonb_build_object('gen', COALESCE(("ChainData"."value"->>'gen')::bigint, 0) + 1)::json,
          "updatedAt" = NOW()
        RETURNING ("value"->>'gen')::bigint AS gen
      `

    let rows: Array<{ gen: bigint | number }>
    if (typeof (prisma as any).$transaction === 'function') {
      const timeoutVal = `${lockTimeoutMs}ms`
      rows = await (prisma as any).$transaction(async (tx: any) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', ${timeoutVal}, true)`
        return runUpsert(tx)
      })
    } else {
      rows = await runUpsert(prisma)
    }

    const next = Number(rows[0]?.gen ?? 1)
    if (!forStop && !stopped && myGen === generation) {
      dbGeneration = next
    }
    return next
  })()
  if (!forStop) {
    dbGenerationPromise = p
  }
  try {
    return await p
  } finally {
    if (!forStop && dbGenerationPromise === p) dbGenerationPromise = null
  }
}

/**
 * Advance the in-memory sync generation, clear the stopped latch, and detach
 * any in-flight run. Called on ChainSyncService start alongside
 * `bumpOwnerSetGeneration()` so a stalled RPC or already-admitted DB write
 * from a prior service generation can never write TokenOwnerSince rows,
 * regress the cursor, or trigger recovery callbacks after a restart.
 */
export function resetOwnerSetSync(): void {
  stopped = false
  generation++
  dbGeneration = null
  dbGenerationPromise = null
  inFlight = null
}

/**
 * Immediately latch the OwnerSet sync into the stopped state and invalidate
 * any in-flight generation so no new syncs or DB writes can start while
 * ChainSyncService is shutting down.
 */
export function markOwnerSetSyncStopped(): void {
  stopped = true
  generation++
  dbGeneration = null
  dbGenerationPromise = null
  inFlight = null
}

// Public RPCs drop old history ("pruned history unavailable"). A range that will
// never be answered would hold the cursor for good, so it is skipped (its events
// are lost). Only an error that says "pruned" is skipped; any other is retried.
const isPrunedHistory = (err: any) => /pruned/i.test(String(err?.message ?? err))

async function getCursor(): Promise<number | null> {
  const row = await prisma.chainData.findUnique({ where: { key: SYNC_BLOCK_KEY } })
  const value = row?.value as any
  return typeof value?.block === 'number' ? value.block : null
}

/**
 * Start just before the earliest indexed action: an OwnerSet before every action
 * cannot exclude any. Only once RawEventsGatherer's history fill is done
 * (floor-filled), as it can store a live event first and fill below it later.
 * Both the flag (`raw-events-gatherer:<chainId>:<networkId>:floor-filled`) and
 * the raw event are this L2's, so events of another chain cannot set the start.
 * null: not yet.
 */
async function firstActionBlock(chainId: number): Promise<number | null> {
  const flags = await prisma.chainData.findMany({
    where: { key: { startsWith: `raw-events-gatherer:${chainId}:`, endsWith: ':floor-filled' } },
    select: { value: true },
  })
  if (!flags.some(f => (f.value as any)?.filled === true)) return null
  const first = await prisma.rawEvent.findFirst({ where: { chainId }, orderBy: { blockNumber: 'asc' }, select: { blockNumber: true } })
  return first ? Math.max(0, Number(first.blockNumber) - 1) : null
}

export async function setCursor(block: number, expectedGen: number): Promise<void> {
  const blockBig = BigInt(block)
  const expectedGenBig = BigInt(expectedGen)
  const updated = Number(await prisma.$executeRaw`
    INSERT INTO "ChainData" ("key", "value", "createdAt", "updatedAt")
    SELECT ${SYNC_BLOCK_KEY}, jsonb_build_object('block', ${blockBig})::json, NOW(), NOW()
    WHERE EXISTS (
      SELECT 1 FROM "ChainData"
      WHERE "key" = ${OWNER_SET_GEN_KEY}
        AND ("value"->>'gen')::bigint = ${expectedGenBig}
      FOR SHARE
    )
    ON CONFLICT ("key") DO UPDATE
    SET
      "value" = EXCLUDED."value",
      "updatedAt" = NOW()
    WHERE COALESCE(("ChainData"."value"->>'block')::bigint, -1) < ${blockBig}
      AND EXISTS (
        SELECT 1 FROM "ChainData"
        WHERE "key" = ${OWNER_SET_GEN_KEY}
          AND ("value"->>'gen')::bigint = ${expectedGenBig}
        FOR SHARE
      )
  `)
  if (updated === 0) {
    const genRow = await prisma.chainData.findUnique({ where: { key: OWNER_SET_GEN_KEY } })
    const rawGen = (genRow?.value as any)?.gen
    const currentGen = (typeof rawGen === 'number' || typeof rawGen === 'bigint') ? Number(rawGen) : null
    if (currentGen !== expectedGen) {
      dbGeneration = null
      throw new StaleGenerationError(
        `OwnerSet DB generation fenced: expected ${expectedGen}, current ${currentGen ?? 'missing'}`,
      )
    }
  }
}

/** Throws on a failure: the cursor stays and the next tick retries; recordOwnerSet is idempotent. */
export async function syncOwnerSetEvents(
  l2Provider: Pick<JsonRpcProvider, 'getBlockNumber' | 'getNetwork'> | null,
  // Replaceable in tests.
  makeContract: (provider: any) => { filters: { OwnerSet(): any }; queryFilter(f: any, from: number, to: number): Promise<any[]> } =
    p => new Contract(CAW_NAMES_L2_ADDRESS, OWNER_SET_ABI as any, p) as any,
): Promise<void> {
  if (!l2Provider || stopped) return
  // If a prior tick is still in flight (e.g. a stalled RPC), await it rather
  // than returning immediately so ChainSyncService does not beat the loop's
  // heartbeat while no synchronization progress is being made.
  if (inFlight) return inFlight

  const myGen = generation
  const isStale = () => stopped || myGen !== generation

  const run = (async () => {
    const myDbGen = dbGeneration ?? (await bumpOwnerSetGeneration())
    if (isStale()) return

    const contract = makeContract(l2Provider)
    const latest = await l2Provider.getBlockNumber()
    if (isStale()) return
    let from = await getCursor()
    if (isStale()) return
    if (from === null) {
      const network = await l2Provider.getNetwork()
      if (isStale()) return
      from = await firstActionBlock(Number(network.chainId))
      if (isStale() || from === null) return
      console.log(`[ChainSync:OwnerSet] Bootstrapping from block ${from}, the earliest indexed action`)
    }
    let cursor = from + 1
    let seen = 0
    let chunks = 0
    while (cursor <= latest && chunks < MAX_CHUNKS_PER_RUN) {
      if (isStale()) return
      chunks++
      const to = Math.min(cursor + CHUNK_SIZE - 1, latest)
      let events: any[]
      try {
        events = await contract.queryFilter(contract.filters.OwnerSet(), cursor, to)
      } catch (err: any) {
        if (isStale()) return
        if (!isPrunedHistory(err)) throw err
        console.warn(`[ChainSync:OwnerSet] Blocks ${cursor}-${to} are pruned on this RPC; skipping them`)
        events = []
      }
      if (isStale()) return
      events.sort((a: any, b: any) => (a.blockNumber - b.blockNumber) || ((a.index ?? a.logIndex ?? 0) - (b.index ?? b.logIndex ?? 0)))
      for (const ev of events as any[]) {
        if (isStale()) return
        const args = ev.args
        if (!args) continue
        await recordOwnerSet(
          Number(args.tokenId),
          String(args.newOwner),
          ev.blockNumber,
          ev.index ?? ev.logIndex ?? 0,
          { expectedGen: myDbGen, genKey: OWNER_SET_GEN_KEY },
        )
      }
      if (isStale()) return
      await setCursor(to, myDbGen)
      seen += events.length
      cursor = to + 1
    }
    if (seen > 0) console.log(`[ChainSync:OwnerSet] Indexed ${seen} event(s) through block ${cursor - 1}`)
  })()

  inFlight = run
  try {
    await run
  } finally {
    if (inFlight === run) inFlight = null
  }
}

/**
 * What ChainSyncService runs each tick. Transient RPC/DB errors are logged and
 * absorbed so the next tick retries from the cursor without triggering a full
 * service restart; however, `StaleGenerationError` (another instance fenced our
 * DB generation) is rethrown so the loop stops beating its heartbeat instead of
 * silently idling forever.
 */
export async function runOwnerSetSync(
  l2Provider: Parameters<typeof syncOwnerSetEvents>[0],
  onError?: (err: unknown) => void,
  makeContract?: Parameters<typeof syncOwnerSetEvents>[1],
): Promise<void> {
  const myGen = generation
  try {
    await syncOwnerSetEvents(l2Provider, makeContract)
  } catch (err: any) {
    if (stopped || myGen !== generation) return
    if (err instanceof StaleGenerationError) {
      console.error('[ChainSync:OwnerSet] Fenced by newer DB generation:', String(err.message).slice(0, 200))
      throw err
    }
    console.error('[ChainSync:OwnerSet] Sync failed, the next tick retries from the cursor:', String(err?.message ?? err).slice(0, 200))
    onError?.(err)
  }
}
