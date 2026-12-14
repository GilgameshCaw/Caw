// src/services/MarketplaceIndexerService/payoutCheckpoint.ts
//
// Helper functions for PayoutQueued recording (with deterministic dead-letter
// parking for BigInt amounts exceeding PostgreSQL int8 max, while remaining
// forward-compatible with Decimal string amounts) and safe checkpoint
// advancement with hold-duration observability in MarketplaceIndexerService.

import { prisma } from '../../prismaClient'

export const INT8_MAX = 9_223_372_036_854_775_807n
export const SKIPPED_PAYOUT_KEY_PREFIX = 'marketplace_skipped_payout:'

export interface RecordPayoutQueuedParams {
  seller: string
  amount: bigint | string
  queuedTxHash: string
  blockNumber?: number
}

export interface RecordPayoutQueuedDeps {
  marketplacePayout?: {
    upsert: (args: {
      where: { queuedTxHash_seller: { queuedTxHash: string; seller: string } }
      update: Record<string, never>
      create: {
        seller: string
        amount: any
        status: 'pending'
        queuedTxHash: string
      }
    }) => Promise<unknown>
  }
  chainData?: {
    upsert: (args: {
      where: { key: string }
      update: { value: any }
      create: { key: string; value: any }
    }) => Promise<unknown>
  }
  log?: (message: string) => void
  error?: (message: string, detail?: unknown) => void
}

export type RecordPayoutQueuedResult =
  | { ok: true; parkedInDeadLetter: boolean }
  | { ok: false; parkedInDeadLetter: false; error: unknown }

async function parkOverflowPayoutInChainData(
  params: RecordPayoutQueuedParams,
  reason: string,
  chainDataRepo: NonNullable<RecordPayoutQueuedDeps['chainData']>,
  errorLog: NonNullable<RecordPayoutQueuedDeps['error']>,
): Promise<RecordPayoutQueuedResult> {
  const { seller, amount, queuedTxHash, blockNumber } = params
  const deadLetterKey = `${SKIPPED_PAYOUT_KEY_PREFIX}${queuedTxHash}:${seller}`
  const deadLetterValue = {
    queuedTxHash,
    seller,
    amount: amount.toString(),
    blockNumber: blockNumber ?? null,
    reason: reason.slice(0, 300),
    recordedAt: new Date().toISOString(),
  }
  try {
    await chainDataRepo.upsert({
      where: { key: deadLetterKey },
      update: { value: deadLetterValue },
      create: { key: deadLetterKey, value: deadLetterValue },
    })
    errorLog(
      `[MarketplaceIndexer] PERMANENT OVERFLOW: Parked PayoutQueued in ChainData dead letter (${deadLetterKey}) ` +
      `amount=${amount.toString()} block=${blockNumber ?? 'unknown'} so indexer does not stall.`,
    )
    return { ok: true, parkedInDeadLetter: true }
  } catch (parkErr: any) {
    errorLog(
      `[MarketplaceIndexer] Failed to park overflow PayoutQueued in ChainData (${deadLetterKey}):`,
      parkErr?.message?.slice(0, 200) ?? parkErr,
    )
    return { ok: false, parkedInDeadLetter: false, error: parkErr }
  }
}

export async function recordPayoutQueued(
  params: RecordPayoutQueuedParams,
  deps: RecordPayoutQueuedDeps = {},
): Promise<RecordPayoutQueuedResult> {
  const { seller, amount, queuedTxHash } = params
  const repo = deps.marketplacePayout ?? prisma.marketplacePayout
  const chainDataRepo = deps.chainData ?? prisma.chainData
  const log = deps.log ?? console.log
  const errorLog = deps.error ?? console.error

  // Deterministic pre-check for BigInt int8 schema (max 2^63-1).
  // String amounts (Decimal(78,0) path) bypass this check and go straight to upsert.
  if (typeof amount === 'bigint' && amount > INT8_MAX) {
    return await parkOverflowPayoutInChainData(
      params,
      `amount ${amount.toString()} exceeds PostgreSQL int8 max (${INT8_MAX.toString()})`,
      chainDataRepo,
      errorLog,
    )
  }

  try {
    await repo.upsert({
      where: { queuedTxHash_seller: { queuedTxHash, seller } },
      update: {},
      create: {
        seller,
        amount: amount as any,
        status: 'pending',
        queuedTxHash,
      },
    })
    log(`[MarketplaceIndexer] PayoutQueued: seller=${seller.slice(0, 10)}... amount=${amount.toString()} tx=${queuedTxHash.slice(0, 10)}...`)
    return { ok: true, parkedInDeadLetter: false }
  } catch (err: any) {
    errorLog(
      `[MarketplaceIndexer] PayoutQueued upsert error for seller=${seller} tx=${queuedTxHash}:`,
      err?.message?.slice(0, 200) ?? err,
    )
    return { ok: false, parkedInDeadLetter: false, error: err }
  }
}

export interface CheckpointHoldObserver {
  fromBlock: number | null
  count: number
  firstHeldAtMs: number | null
}

export function createCheckpointHoldObserver(): CheckpointHoldObserver {
  return { fromBlock: null, count: 0, firstHeldAtMs: null }
}

export interface AdvanceCheckpointIfCleanParams {
  lastBlock: number
  fromBlock: number
  toBlock: number
  payoutQueuedFailed: boolean
  payoutWithdrawnFailed: boolean
  saveCheckpoint: (blockNumber: number) => Promise<void>
  holdObserver?: CheckpointHoldObserver
  nowMs?: () => number
  warn?: (message: string) => void
}

export interface AdvanceCheckpointIfCleanResult {
  advanced: boolean
  nextLastBlock: number
}

export async function advanceCheckpointIfClean(
  params: AdvanceCheckpointIfCleanParams,
): Promise<AdvanceCheckpointIfCleanResult> {
  const {
    lastBlock,
    fromBlock,
    toBlock,
    payoutQueuedFailed,
    payoutWithdrawnFailed,
    saveCheckpoint,
    holdObserver,
    nowMs = Date.now,
    warn = console.warn,
  } = params

  if (payoutQueuedFailed || payoutWithdrawnFailed) {
    const failedKinds: string[] = []
    if (payoutQueuedFailed) failedKinds.push('PayoutQueued')
    if (payoutWithdrawnFailed) failedKinds.push('PayoutWithdrawn')

    let holdMeta = ''
    if (holdObserver) {
      const now = nowMs()
      if (holdObserver.fromBlock === fromBlock && holdObserver.firstHeldAtMs !== null) {
        holdObserver.count++
      } else {
        holdObserver.fromBlock = fromBlock
        holdObserver.count = 1
        holdObserver.firstHeldAtMs = now
      }
      const elapsedSec = Math.max(0, Math.floor((now - holdObserver.firstHeldAtMs) / 1000))
      holdMeta = ` [consecutiveHolds=${holdObserver.count}, heldFor=${elapsedSec}s]`
    }

    warn(
      `[MarketplaceIndexer] Holding checkpoint at block ${lastBlock} (not advancing to ${toBlock}): ` +
      `one or more ${failedKinds.join(' / ')} events failed to record; blocks ${fromBlock}..${toBlock} will be retried next poll.${holdMeta}`,
    )
    return { advanced: false, nextLastBlock: lastBlock }
  }

  // Persist to DB BEFORE advancing in-memory lastBlock so a DB write failure
  // never leaves memory ahead of the durable checkpoint.
  await saveCheckpoint(toBlock)
  if (holdObserver) {
    holdObserver.fromBlock = null
    holdObserver.count = 0
    holdObserver.firstHeldAtMs = null
  }
  return { advanced: true, nextLastBlock: toBlock }
}
