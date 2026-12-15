// src/services/SponsorRepayIndexer/index.ts
//
// Indexes four on-chain events into the SponsorRepay table:
//
//   L1  CawProfileMinter.SponsorRepaySet(tokenId, sponsorTokenId, repayAmount, depositAmount)
//       — written when the sponsor calls mintAndDepositSponsored; stored
//         before the L2 registration message lands.
//
//   L2  CawProfileLedger.SponsorRepayRegistered(tokenId, sponsorTokenId, repayAmount)
//       — L2 confirmation; sets originalRepayAmount + currentRepayAmount.
//
//   L2  CawProfileLedger.SponsorRepaySwept(tokenId, sponsorTokenId, swept, remaining)
//       — CawActions debits on each action; decrements currentRepayAmount.
//
//   L2  CawProfileLedger.SponsorRepayForgiven(tokenId, sponsorTokenId)
//       — sponsor forgives outstanding balance; zeroes currentRepayAmount.
//
// UPSERT semantics: L1 and L2 events can arrive in either order (L1 first is
// common; occasionally L2 catches up first if the L1 indexer lags). Both
// sides write their own fields; neither overwrites the other's.
//
// The service polls two chains independently, persisting per-contract
// checkpoints in Redis (same scheme as DepositWatcher). Fits alongside
// DepositWatcher in the L1 watcher family; L2 is an independent poll loop.

import 'dotenv/config'
import { z } from 'zod'
import { ethers } from 'ethers'
import Redis from 'ioredis'
import { makeJsonRpcProvider, getL1HttpRpcUrl, getL2HttpRpcUrl, redactRpcUrl } from '../../utils/rpcProvider'
import { CAW_NAMES_MINTER_ADDRESS, CAW_NAMES_L2_ADDRESS } from '../../abi/addresses'
import { Service } from '../../Service'
import { prisma } from '../../prismaClient'

// ──────────────────────────────────────────────────────────────────────────────
// ABI fragments — string form so we don't need to regenerate generated.ts
// ──────────────────────────────────────────────────────────────────────────────

const MINTER_ABI = [
  'event SponsorRepaySet(uint32 indexed tokenId, uint32 sponsorTokenId, uint256 repayAmount, uint256 depositAmount)',
] as const

const LEDGER_ABI = [
  'event SponsorRepayRegistered(uint32 indexed tokenId, uint32 sponsorTokenId, uint256 repayAmount)',
  'event SponsorRepaySwept(uint32 indexed tokenId, uint32 sponsorTokenId, uint256 swept, uint256 remaining)',
  'event SponsorRepayForgiven(uint32 indexed tokenId, uint32 sponsorTokenId)',
] as const

// ──────────────────────────────────────────────────────────────────────────────
// Config schema (zod)
// ──────────────────────────────────────────────────────────────────────────────

const Config = z.object({
  // L1 Sepolia — CawProfileMinter lives here
  l1RpcUrl:        z.string().optional(),
  l1ChainId:       z.number().int().positive().default(11155111), // Sepolia
  minterAddress:   z.string().optional(),  // CAW_NAMES_MINTER_ADDRESS

  // L2 Base Sepolia — CawProfileLedger lives here
  l2RpcUrl:        z.string().optional(),
  l2ChainId:       z.number().int().positive().default(84532),    // Base Sepolia
  ledgerAddress:   z.string().optional(),  // CAW_NAMES_L2_ADDRESS

  pollIntervalMs:  z.number().int().positive().default(60_000),
  maxBlocksPerPoll: z.number().int().positive().default(10_000),
  redisUrl:        z.string().optional().default('redis://127.0.0.1:6379'),
  // Optional block to start L1/L2 scan from (avoids scanning from genesis).
  l1StartBlock:    z.number().int().optional(),
  l2StartBlock:    z.number().int().optional(),
})

type Config = z.infer<typeof Config>

// ──────────────────────────────────────────────────────────────────────────────
// Redis checkpoint helpers
// ──────────────────────────────────────────────────────────────────────────────

export type CheckpointReadResult =
  | { status: 'ok'; block: number }
  | { status: 'absent' }
  | { status: 'invalid' }
  | { status: 'error'; error: unknown }

export type ChainDataCheckpointStore = Pick<typeof prisma.chainData, 'findUnique' | 'upsert' | 'deleteMany'> & {
  load?: (key: string) => Promise<Exclude<CheckpointReadResult, { status: 'error' }>>
  saveMonotonic?: (key: string, block: number) => Promise<void>
  deleteIfAtMost?: (key: string, savedBlock: number) => Promise<boolean>
}

export function createPrismaChainDataCheckpointStore(
  db: Pick<typeof prisma, 'chainData' | '$executeRaw' | '$queryRaw'> = prisma,
): ChainDataCheckpointStore {
  const store: ChainDataCheckpointStore = {
    findUnique: db.chainData.findUnique.bind(db.chainData),
    upsert: db.chainData.upsert.bind(db.chainData),
    deleteMany: db.chainData.deleteMany.bind(db.chainData),
    async load(key: string): Promise<Exclude<CheckpointReadResult, { status: 'error' }>> {
      const rows = await db.$queryRaw<Array<{ blockText: string | null }>>`
        SELECT
          CASE
            WHEN jsonb_typeof("value"::jsonb) = 'object'
             AND jsonb_typeof("value"::jsonb->'block') = 'number'
             AND ("value"::jsonb->>'block') !~ '[eE][+-]?[0-9]{4,}'
            THEN
              CASE
                WHEN ("value"::jsonb->>'block')::numeric >= 0
                 AND ("value"::jsonb->>'block')::numeric <= 9007199254740991
                 AND ("value"::jsonb->>'block')::numeric = trunc(("value"::jsonb->>'block')::numeric)
                THEN trunc(("value"::jsonb->>'block')::numeric)::text
                ELSE NULL
              END
            ELSE NULL
          END AS "blockText"
        FROM "ChainData"
        WHERE "key" = ${key}
        LIMIT 1
      `
      if (rows.length === 0) return { status: 'absent' }
      const blockText = rows[0].blockText
      if (blockText === null) return { status: 'invalid' }
      const block = Number(blockText)
      if (!Number.isSafeInteger(block) || block < 0) return { status: 'invalid' }
      return { status: 'ok', block }
    },
    async saveMonotonic(key: string, block: number): Promise<void> {
      await db.$executeRaw`
        INSERT INTO "ChainData" ("key", "value", "createdAt", "updatedAt")
        VALUES (${key}, jsonb_build_object('block', ${BigInt(block)}), NOW(), NOW())
        ON CONFLICT ("key") DO UPDATE
        SET "value" = EXCLUDED."value", "updatedAt" = NOW()
        WHERE NOT (
          COALESCE(
            CASE
              WHEN jsonb_typeof("ChainData"."value"::jsonb) = 'object'
               AND jsonb_typeof("ChainData"."value"::jsonb->'block') = 'number'
               AND ("ChainData"."value"::jsonb->>'block') !~ '[eE][+-]?[0-9]{4,}'
              THEN ("ChainData"."value"::jsonb->>'block')::numeric >= 0
               AND ("ChainData"."value"::jsonb->>'block')::numeric <= 9007199254740991
               AND ("ChainData"."value"::jsonb->>'block')::numeric = trunc(("ChainData"."value"::jsonb->>'block')::numeric)
               AND ("ChainData"."value"::jsonb->>'block')::numeric >= ${BigInt(block)}
              ELSE FALSE
            END,
            FALSE
          )
        )
      `
    },
    async deleteIfAtMost(key: string, savedBlock: number): Promise<boolean> {
      const deleted = await db.$executeRaw`
        DELETE FROM "ChainData"
        WHERE "key" = ${key}
          AND NOT (
            COALESCE(
              CASE
                WHEN jsonb_typeof("value"::jsonb) = 'object'
                 AND jsonb_typeof("value"::jsonb->'block') = 'number'
                 AND ("value"::jsonb->>'block') !~ '[eE][+-]?[0-9]{4,}'
                THEN ("value"::jsonb->>'block')::numeric >= 0
                 AND ("value"::jsonb->>'block')::numeric <= 9007199254740991
                 AND ("value"::jsonb->>'block')::numeric = trunc(("value"::jsonb->>'block')::numeric)
                 AND ("value"::jsonb->>'block')::numeric > ${BigInt(savedBlock)}
                ELSE FALSE
              END,
              FALSE
            )
          )
      `
      if (deleted > 0) return true
      const remaining = await loadBackupCheckpoint(store, key)
      if (remaining !== null && remaining > savedBlock) {
        console.warn(
          `[SponsorRepayIndexer] Preserving newer ChainData backup checkpoint block=${remaining} ` +
          `(savedBlock=${savedBlock}) for ${key}`,
        )
        return false
      }
      return true
    },
  }
  return store
}

const cpKey = (chain: string, contract: string) =>
  `sponsor-repay-indexer:${chain}:${contract.toLowerCase()}:last-block`

async function saveCheckpoint(redis: Pick<Redis, 'set'>, key: string, block: number): Promise<void> {
  await redis.set(key, String(block))
}

async function loadBackupCheckpointStatus(
  chainData: ChainDataCheckpointStore,
  key: string,
): Promise<CheckpointReadResult> {
  try {
    if (chainData.load) {
      return await chainData.load(key)
    }
    const row = await chainData.findUnique({ where: { key }, select: { value: true } })
    if (!row) return { status: 'absent' }
    const val = row.value
    if (val === null || typeof val !== 'object' || Array.isArray(val)) {
      return { status: 'invalid' }
    }
    const block = (val as { block?: unknown }).block
    if (typeof block === 'number' && Number.isSafeInteger(block) && block >= 0) {
      return { status: 'ok', block }
    }
    return { status: 'invalid' }
  } catch (err: any) {
    console.warn(`[SponsorRepayIndexer] ChainData backup checkpoint read failed for ${key}:`, err?.message || err)
    return { status: 'error', error: err }
  }
}

async function loadBackupCheckpoint(chainData: ChainDataCheckpointStore, key: string): Promise<number | null> {
  if (chainData.load) {
    const res = await chainData.load(key)
    return res.status === 'ok' ? res.block : null
  }
  const row = await chainData.findUnique({ where: { key }, select: { value: true } })
  const val = row?.value
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return null
  const block = (val as { block?: unknown }).block
  return typeof block === 'number' && Number.isSafeInteger(block) && block >= 0 ? block : null
}

async function saveBackupCheckpoint(chainData: ChainDataCheckpointStore, key: string, block: number): Promise<void> {
  if (chainData.saveMonotonic) {
    await chainData.saveMonotonic(key, block)
    return
  }
  const existing = await loadBackupCheckpoint(chainData, key)
  if (existing !== null && existing >= block) {
    return
  }
  await chainData.upsert({
    where: { key },
    create: { key, value: { block } },
    update: { value: { block } },
  })
}

async function clearBackupCheckpoint(
  chainData: ChainDataCheckpointStore,
  key: string,
  savedBlock: number,
): Promise<boolean> {
  if (chainData.deleteIfAtMost) {
    return chainData.deleteIfAtMost(key, savedBlock)
  }
  const existingBackup = await loadBackupCheckpoint(chainData, key)
  if (existingBackup !== null && existingBackup > savedBlock) {
    console.warn(
      `[SponsorRepayIndexer] Preserving newer ChainData backup checkpoint block=${existingBackup} ` +
      `(savedBlock=${savedBlock}) for ${key}`,
    )
    return false
  }
  await chainData.deleteMany({ where: { key } })
  return true
}

export async function resolveStartBlockDetailed(opts: {
  redis: Pick<Redis, 'get'>
  cpKey: string
  configuredStartBlock?: number
  getBlockNumber: () => Promise<number>
  chainData?: ChainDataCheckpointStore
}): Promise<{ startBlock: number | null; redisPersistedBlock: number | null }> {
  let redisResult: CheckpointReadResult
  try {
    const stored = await opts.redis.get(opts.cpKey)
    if (stored === null) {
      redisResult = { status: 'absent' }
    } else {
      const trimmed = stored.trim()
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed)
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          redisResult = { status: 'ok', block: parsed }
        } else {
          redisResult = { status: 'invalid' }
        }
      } else {
        redisResult = { status: 'invalid' }
      }
    }
  } catch (err: any) {
    console.warn(`[SponsorRepayIndexer] Redis checkpoint read failed for ${opts.cpKey}:`, err?.message || err)
    redisResult = { status: 'error', error: err }
  }

  const backupResult: CheckpointReadResult = opts.chainData
    ? await loadBackupCheckpointStatus(opts.chainData, opts.cpKey)
    : { status: 'absent' }

  if (redisResult.status === 'ok' || backupResult.status === 'ok') {
    const redisBlock = redisResult.status === 'ok' ? redisResult.block : null
    const backupBlock = backupResult.status === 'ok' ? backupResult.block : null
    return {
      startBlock: Math.max(redisBlock ?? -1, backupBlock ?? -1),
      redisPersistedBlock: redisBlock,
    }
  }

  if (redisResult.status === 'error' || backupResult.status === 'error') {
    const errMsg = [
      redisResult.status === 'error' ? `redis=${(redisResult.error as any)?.message || redisResult.error}` : `redis=${redisResult.status}`,
      backupResult.status === 'error' ? `chainData=${(backupResult.error as any)?.message || backupResult.error}` : `chainData=${backupResult.status}`,
    ].join(', ')
    throw new Error(`[SponsorRepayIndexer] Failed to read checkpoint for ${opts.cpKey} (${errMsg}); refusing to fall back`)
  }

  if (redisResult.status === 'invalid' || backupResult.status === 'invalid') {
    if (opts.configuredStartBlock !== undefined) {
      console.warn(
        `[SponsorRepayIndexer] Invalid/corrupted checkpoint for ${opts.cpKey} ` +
        `(redis=${redisResult.status}, chainData=${backupResult.status}); using configuredStartBlock=${opts.configuredStartBlock}`,
      )
      return { startBlock: opts.configuredStartBlock, redisPersistedBlock: null }
    }
    throw new Error(
      `[SponsorRepayIndexer] Invalid/corrupted checkpoint for ${opts.cpKey} ` +
      `(redis=${redisResult.status}, chainData=${backupResult.status}) and no configuredStartBlock; refusing to jump to RPC head`,
    )
  }

  if (opts.configuredStartBlock !== undefined) {
    return { startBlock: opts.configuredStartBlock, redisPersistedBlock: null }
  }
  try {
    return { startBlock: await opts.getBlockNumber(), redisPersistedBlock: null }
  } catch (err: any) {
    console.warn(`[SponsorRepayIndexer] Startup getBlockNumber failed for ${opts.cpKey}; deferring startBlock until RPC recovers:`, err?.message || err)
    return { startBlock: null, redisPersistedBlock: null }
  }
}

export async function resolveStartBlock(opts: {
  redis: Pick<Redis, 'get'>
  cpKey: string
  configuredStartBlock?: number
  getBlockNumber: () => Promise<number>
  chainData?: ChainDataCheckpointStore
}): Promise<number | null> {
  const { startBlock } = await resolveStartBlockDetailed(opts)
  return startBlock
}

// ──────────────────────────────────────────────────────────────────────────────
// DB handlers — two-tx split NOT needed here: each is an independent atomic
// row (no cross-table derived side-effects that could silently drop). Mirror
// the fact row only.
// ──────────────────────────────────────────────────────────────────────────────

async function handleSponsorRepaySet(args: ethers.Result, txHash: string): Promise<void> {
  const tokenId       = Number(args[0])
  const sponsorTokenId = Number(args[1])
  // repayAmount is args[2] but we don't store it here — that's L2's job via
  // SponsorRepayRegistered. We only store the L1-side audit fields.
  const depositAmount = String(BigInt(args[3]))

  try {
    await prisma.sponsorRepay.upsert({
      where:  { tokenId },
      create: {
        tokenId,
        sponsorTokenId,
        // These will be filled in by SponsorRepayRegistered; put zeros so
        // the NOT NULL constraint is satisfied if L2 hasn't landed yet.
        originalRepayAmount: '0',
        currentRepayAmount:  '0',
        sponsoredDepositAmount: depositAmount,
        txHashSet: txHash,
      },
      update: {
        // Only overwrite L1-side fields; don't trample L2 fields that may
        // have already been written by SponsorRepayRegistered.
        sponsorTokenId,
        sponsoredDepositAmount: depositAmount,
        txHashSet: txHash,
      },
    })
    console.log(`[SponsorRepayIndexer:L1] SponsorRepaySet tokenId=${tokenId} sponsor=${sponsorTokenId} deposit=${depositAmount}`)
  } catch (err: any) {
    console.error(`[SponsorRepayIndexer:L1] Failed to upsert for tokenId=${tokenId}:`, err?.message)
  }
}

export async function handleSponsorRepayRegistered(
  args: ethers.Result,
  txHash: string,
  db: Pick<typeof prisma, 'sponsorRepay'> = prisma,
): Promise<void> {
  const tokenId        = Number(args[0])
  const sponsorTokenId = Number(args[1])
  const repayAmount    = String(BigInt(args[2]))

  try {
    const updateUnregisteredRow = async (existing: {
      txHashRegistered: string | null
      lastSweepAt: Date | null
      forgivenAt: Date | null
    }): Promise<boolean> => {
      if (existing.txHashRegistered !== null) {
        // Already registered on L2 — ignore replay so we never resurrect debt
        // that has since been swept or forgiven. (Note: registeredAt has
        // @default(now()) in schema.prisma, so txHashRegistered is the reliable
        // indicator of prior L2 registration.)
        console.log(`[SponsorRepayIndexer:L2] Ignoring duplicate SponsorRepayRegistered replay for tokenId=${tokenId} (existing tx=${existing.txHashRegistered})`)
        return false
      }
      // L1 SponsorRepaySet arrived first (txHashRegistered is null). Fill in
      // L2 registration fields; only initialize currentRepayAmount if no sweep
      // or forgiveness has already been recorded.
      const updateData: Record<string, any> = {
        sponsorTokenId,
        originalRepayAmount: repayAmount,
        registeredAt: new Date(),
        txHashRegistered: txHash,
      }
      if (existing.lastSweepAt === null && existing.forgivenAt === null) {
        updateData.currentRepayAmount = repayAmount
      }
      await db.sponsorRepay.update({
        where: { tokenId },
        data: updateData,
      })
      return true
    }

    const existing = await db.sponsorRepay.findUnique({ where: { tokenId } })
    if (!existing) {
      try {
        await db.sponsorRepay.create({
          data: {
            tokenId,
            sponsorTokenId,
            originalRepayAmount: repayAmount,
            currentRepayAmount:  repayAmount,
            registeredAt: new Date(),
            txHashRegistered: txHash,
          },
        })
      } catch (createErr: any) {
        // Concurrent L1 SponsorRepaySet may have inserted the row between
        // findUnique and create (Prisma P2002 unique constraint violation).
        // Re-read once and fall back to the unregistered-row update path.
        if (createErr?.code !== 'P2002') throw createErr
        const raced = await db.sponsorRepay.findUnique({ where: { tokenId } })
        if (!raced) throw createErr
        const updated = await updateUnregisteredRow(raced)
        if (!updated) return
      }
    } else {
      const updated = await updateUnregisteredRow(existing)
      if (!updated) return
    }
    console.log(`[SponsorRepayIndexer:L2] SponsorRepayRegistered tokenId=${tokenId} sponsor=${sponsorTokenId} repay=${repayAmount}`)
  } catch (err: any) {
    console.error(`[SponsorRepayIndexer:L2] Failed to upsert Registered for tokenId=${tokenId}:`, err?.message)
  }
}

async function handleSponsorRepaySwept(args: ethers.Result): Promise<void> {
  const tokenId   = Number(args[0])
  const swept     = String(BigInt(args[2]))
  const remaining = String(BigInt(args[3]))

  try {
    await prisma.sponsorRepay.update({
      where: { tokenId },
      data: {
        currentRepayAmount: remaining,
        lastSweepAmount:    swept,
        lastSweepAt:        new Date(),
      },
    })
    console.log(`[SponsorRepayIndexer:L2] SponsorRepaySwept tokenId=${tokenId} swept=${swept} remaining=${remaining}`)
  } catch (err: any) {
    // Row may not exist if SponsorRepayRegistered hasn't been indexed yet —
    // log and move on; next Registered event will create it with current state.
    console.warn(`[SponsorRepayIndexer:L2] Failed to update Swept for tokenId=${tokenId} (row may not exist yet):`, err?.message)
  }
}

async function handleSponsorRepayForgiven(args: ethers.Result): Promise<void> {
  const tokenId = Number(args[0])

  try {
    await prisma.sponsorRepay.update({
      where: { tokenId },
      data: {
        forgivenAt:        new Date(),
        currentRepayAmount: '0',
      },
    })
    console.log(`[SponsorRepayIndexer:L2] SponsorRepayForgiven tokenId=${tokenId}`)
  } catch (err: any) {
    console.warn(`[SponsorRepayIndexer:L2] Failed to update Forgiven for tokenId=${tokenId}:`, err?.message)
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Poll loop factory — shared logic for L1 and L2 sides
// ──────────────────────────────────────────────────────────────────────────────

export function makePollLoop(opts: {
  label:       string
  provider:    Pick<ethers.JsonRpcProvider, 'getBlockNumber'>
  contract:    Pick<ethers.Contract, 'filters' | 'queryFilter'>
  redis:       Pick<Redis, 'set'>
  cpKey:       string
  startBlock:  number | null
  initialPersistedBlock?: number | null
  maxBlocks:   number
  pollMs:      number
  heartbeat:   (name?: string) => void
  processEvents: (events: ethers.EventLog[]) => Promise<void>
  alive:       () => boolean
  chainData?:  ChainDataCheckpointStore
}): { stop: () => void; start: () => void; pollOnce: () => Promise<void> } {
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastBlock: number | null = opts.startBlock
  let pendingAnchor: number | null = null
  let persistedBlock: number | null =
    opts.initialPersistedBlock !== undefined ? opts.initialPersistedBlock : opts.startBlock
  let backupNeedsCleanup = true

  const persistCheckpoint = async (block: number): Promise<'redis' | 'backup'> => {
    try {
      await saveCheckpoint(opts.redis, opts.cpKey, block)
      if (opts.chainData && backupNeedsCleanup) {
        const cleared = await clearBackupCheckpoint(opts.chainData, opts.cpKey, block).catch((err: any) => {
          console.warn(`[${opts.label}] Failed to clear ChainData backup checkpoint:`, err?.message || err)
          return false
        })
        if (cleared) backupNeedsCleanup = false
      }
      return 'redis'
    } catch (redisErr: any) {
      if (!opts.chainData) throw redisErr
      try {
        await saveBackupCheckpoint(opts.chainData, opts.cpKey, block)
        backupNeedsCleanup = true
        console.warn(`[${opts.label}] Redis checkpoint write failed; persisted fallback checkpoint block=${block} in ChainData:`, redisErr?.message || redisErr)
        return 'backup'
      } catch (backupErr: any) {
        console.error(`[${opts.label}] Both Redis and ChainData checkpoint writes failed for block=${block}:`, backupErr?.message || backupErr)
        throw backupErr
      }
    }
  }

  const poll = async () => {
    if (!opts.alive()) return
    try {
      const current = await opts.provider.getBlockNumber()
      if (lastBlock === null) {
        // Startup RPC failed and no checkpoint existed; anchor at current - 1
        // on the first observed block (retained across consecutive Redis
        // failures so no events in the outage window are skipped) without
        // scanning from genesis (block 0).
        if (pendingAnchor === null) {
          pendingAnchor = Math.max(0, current - 1)
        }
        const savedTo = await persistCheckpoint(pendingAnchor)
        if (savedTo !== 'redis') {
          // Fallback saved in ChainData for crash recovery; keep lastBlock null
          // in memory so this live process waits for Redis recovery and scans
          // the full outage window once Redis is back.
          return
        }
        lastBlock = pendingAnchor
        persistedBlock = pendingAnchor
        pendingAnchor = null
      }
      if (current > lastBlock) {
        const from = lastBlock + 1
        const to   = Math.min(current, from + opts.maxBlocks - 1)

        const allFilters = opts.contract.filters
        const eventNames = Object.keys(allFilters).filter(k => typeof allFilters[k] === 'function')

        // Fetch all event types in parallel for this chunk. Deliberately NO
        // per-name .catch(() => []) here: swallowing a queryFilter failure to
        // an empty array lets the cursor advance (lastBlock = to /
        // saveCheckpoint(to) below) past a window whose events were never
        // fetched, silently and permanently dropping any events in it. Letting
        // Promise.all reject instead routes to the outer catch, which leaves
        // lastBlock untouched so the same from..to window is retried on the
        // next tick. processEvents (idempotent per-tokenId upsert/update) runs
        // only after a fully successful fetch, so a retry never double-processes.
        const resultArrays = await Promise.all(
          eventNames.map(name =>
            opts.contract.queryFilter(opts.contract.filters[name](), from, to) as Promise<ethers.EventLog[]>
          )
        )

        // Merge and sort by block + logIndex for deterministic processing
        const merged = resultArrays.flat().sort((a, b) => {
          if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber
          return (a.index ?? 0) - (b.index ?? 0)
        })

        if (merged.length > 0) {
          console.log(`[${opts.label}] Processing ${merged.length} event(s) in blocks ${from}..${to}`)
          await opts.processEvents(merged)
        }

        lastBlock = to
        const savedTo = await persistCheckpoint(to)
        if (savedTo === 'redis') {
          persistedBlock = to
        }
      } else if (lastBlock !== null && (persistedBlock === null || persistedBlock < lastBlock)) {
        // Previous tick processed events and advanced in-memory lastBlock, but
        // Redis checkpoint write failed. Retry Redis persistence even if chain head is idle.
        const savedTo = await persistCheckpoint(lastBlock)
        if (savedTo === 'redis') {
          persistedBlock = lastBlock
        }
      }
      opts.heartbeat(opts.label)
    } catch (err: any) {
      console.error(`[${opts.label}] Poll error:`, err?.message || err)
    } finally {
      if (!opts.alive()) return
      const behind =
        lastBlock !== null &&
        lastBlock < (await opts.provider.getBlockNumber().catch(() => lastBlock as number))
      if (timer) clearTimeout(timer)
      timer = setTimeout(poll, behind ? 250 : opts.pollMs)
    }
  }

  return {
    start: () => { poll() },
    stop:  () => { if (timer) clearTimeout(timer) },
    pollOnce: poll,
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Service export
// ──────────────────────────────────────────────────────────────────────────────

export const sponsorRepayIndexerService: Service = {
  name: 'SponsorRepayIndexer',

  validateConfig(cfg: unknown) {
    const result = Config.safeParse(cfg)
    return result.success
      ? []
      : result.error.errors.map(e => new Error(`ZodError: ${e.message}`))
  },

  start(configParam: unknown, ctx: import('../../Service').HeartbeatContext) {
    const cfg = Config.parse(configParam)

    ctx.declareLoop('SponsorRepayIndexer:L1', Math.max(cfg.pollIntervalMs * 3, 180_000))
    ctx.declareLoop('SponsorRepayIndexer:L2', Math.max(cfg.pollIntervalMs * 3, 180_000))

    const redis = new Redis(cfg.redisUrl)

    let isAlive = true
    let l1Loop: ReturnType<typeof makePollLoop> | null = null
    let l2Loop: ReturnType<typeof makePollLoop> | null = null

    const started = (async () => {
      await prisma.$connect()
      const chainDataStore = createPrismaChainDataCheckpointStore(prisma)

      // ── L1: CawProfileMinter — SponsorRepaySet ──────────────────────────
      const l1RpcUrl = getL1HttpRpcUrl(cfg.l1RpcUrl)
      const minterAddress = cfg.minterAddress || CAW_NAMES_MINTER_ADDRESS
      if (l1RpcUrl && minterAddress) {
        const l1Provider = makeJsonRpcProvider(l1RpcUrl, cfg.l1ChainId)
        const minterContract = new ethers.Contract(minterAddress, MINTER_ABI as any, l1Provider)

        const l1CpKey = cpKey(String(cfg.l1ChainId), minterAddress)
        const l1Resolution = await resolveStartBlockDetailed({
          redis,
          cpKey: l1CpKey,
          configuredStartBlock: cfg.l1StartBlock,
          getBlockNumber: () => l1Provider.getBlockNumber(),
          chainData: chainDataStore,
        })

        console.log(`[SponsorRepayIndexer:L1] Starting — minter=${minterAddress} chainId=${cfg.l1ChainId} fromBlock=${l1Resolution.startBlock}`)

        l1Loop = makePollLoop({
          label:    'SponsorRepayIndexer:L1',
          provider: l1Provider,
          contract: minterContract,
          redis,
          cpKey:    l1CpKey,
          startBlock: l1Resolution.startBlock,
          initialPersistedBlock: l1Resolution.redisPersistedBlock,
          maxBlocks: cfg.maxBlocksPerPoll,
          pollMs:   cfg.pollIntervalMs,
          heartbeat: ctx.heartbeat,
          alive:    () => isAlive,
          chainData: chainDataStore,
          processEvents: async (events) => {
            for (const ev of events) {
              if (!ev.args) continue
              if (ev.eventName === 'SponsorRepaySet') {
                await handleSponsorRepaySet(ev.args, ev.transactionHash)
              }
            }
          },
        })
        l1Loop.start()
      } else {
        console.log('[SponsorRepayIndexer:L1] Skipping — no L1 RPC or minterAddress configured')
      }

      // ── L2: CawProfileLedger — Registered / Swept / Forgiven ───────────
      const l2RpcUrl = getL2HttpRpcUrl(cfg.l2RpcUrl)
      const ledgerAddress = cfg.ledgerAddress || CAW_NAMES_L2_ADDRESS
      if (l2RpcUrl && ledgerAddress) {
        const l2Provider = makeJsonRpcProvider(l2RpcUrl, cfg.l2ChainId)
        const ledgerContract = new ethers.Contract(ledgerAddress, LEDGER_ABI as any, l2Provider)

        const l2CpKey = cpKey(String(cfg.l2ChainId), ledgerAddress)
        const l2Resolution = await resolveStartBlockDetailed({
          redis,
          cpKey: l2CpKey,
          configuredStartBlock: cfg.l2StartBlock,
          getBlockNumber: () => l2Provider.getBlockNumber(),
          chainData: chainDataStore,
        })

        console.log(`[SponsorRepayIndexer:L2] Starting — ledger=${ledgerAddress} chainId=${cfg.l2ChainId} fromBlock=${l2Resolution.startBlock}`)

        l2Loop = makePollLoop({
          label:    'SponsorRepayIndexer:L2',
          provider: l2Provider,
          contract: ledgerContract,
          redis,
          cpKey:    l2CpKey,
          startBlock: l2Resolution.startBlock,
          initialPersistedBlock: l2Resolution.redisPersistedBlock,
          maxBlocks: cfg.maxBlocksPerPoll,
          pollMs:   cfg.pollIntervalMs,
          heartbeat: ctx.heartbeat,
          alive:    () => isAlive,
          chainData: chainDataStore,
          processEvents: async (events) => {
            for (const ev of events) {
              if (!ev.args) continue
              switch (ev.eventName) {
                case 'SponsorRepayRegistered':
                  await handleSponsorRepayRegistered(ev.args, ev.transactionHash)
                  break
                case 'SponsorRepaySwept':
                  await handleSponsorRepaySwept(ev.args)
                  break
                case 'SponsorRepayForgiven':
                  await handleSponsorRepayForgiven(ev.args)
                  break
              }
            }
          },
        })
        l2Loop.start()
      } else {
        console.log('[SponsorRepayIndexer:L2] Skipping — no L2 RPC or ledgerAddress configured')
      }
    })()

    return {
      started,
      async stop() {
        isAlive = false
        l1Loop?.stop()
        l2Loop?.stop()
        await redis.quit()
        await prisma.$disconnect()
      },
      stats: async () => {
        const count = await prisma.sponsorRepay.count()
        return `SponsorRepay rows: ${count}`
      },
    }
  },
}
