// Block time of an ActionsProcessed event.
//
// RawEvent has no block-time column: its `createdAt` is when this node
// stored the event, which can be minutes (slow poll) to days (catch-up after
// downtime, a fresh node syncing history) after the block. Anything that has
// to agree with the chain or with other mirrors must use the block's own
// timestamp instead:
//   - StakeLedger.recordAction judges the cap sample's freshness against it
//     (CawActions._getCost uses block.timestamp); with the insert time a
//     sample that was fresh at the block looks stale, the ledger charges the
//     baseline while the chain charged the capped cost, and verifyMultiplier
//     halts on DIVERGENCE.
//   - Poll deadlines (endsAt = post time + duration) and the late-vote check
//     must come out the same on every node.
//
// One L2 read per block, cached. If the read fails the caller's fallback
// (the RawEvent's createdAt) is used, which is what master did.

import { getCawProfileLedger } from '../StakeLedger/cawProfileLedger'

/** Returns the block's timestamp in seconds, or null if unknown. */
export type BlockTimeReader = (blockNumber: bigint) => Promise<number | null>

const CACHE_MAX = 512
const cache = new Map<string, Date>()
let _reader: BlockTimeReader | null = null

const defaultReader: BlockTimeReader = async (blockNumber) => {
  const provider = (getCawProfileLedger().runner as any)?.provider
  if (!provider) return null
  const block = await provider.getBlock(Number(blockNumber))
  return block ? Number(block.timestamp) : null
}

/** Longer than ethers v6's 250 ms reuse window for identical requests. */
const RETRY_DELAY_MS = 400
let _retryDelayMs = RETRY_DELAY_MS

/**
 * The timestamp of L2 block `blockNumber`. Falls back to `fallback` (and
 * warns) when the block can't be read after one retry.
 */
export async function resolveBlockTime(blockNumber: bigint, fallback: Date): Promise<Date> {
  const key = blockNumber.toString()
  const hit = cache.get(key)
  if (hit) return hit
  const read = _reader ?? defaultReader
  for (let attempt = 0; attempt < 2; attempt++) {
    // ethers v6 hands back the cached result (failed ones too) of an
    // identical request for 250 ms, so an immediate retry would not reach
    // the RPC at all. Wait past that window first.
    if (attempt > 0 && _retryDelayMs > 0) await new Promise(r => setTimeout(r, _retryDelayMs))
    try {
      const sec = await read(blockNumber)
      if (sec !== null && Number.isFinite(sec) && sec > 0) {
        const t = new Date(sec * 1000)
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
        cache.set(key, t)
        return t
      }
    } catch (err: any) {
      if (attempt === 1) {
        console.warn(`[ActionProcessor] Could not read block ${key} timestamp: ${err?.message ?? err}`)
      }
    }
  }
  console.warn(`[ActionProcessor] Using the RawEvent insert time for block ${key}; ledger costs and poll deadlines may differ from the chain`)
  return fallback
}

/** Poll deadline: the post's block time plus the marker's duration. */
export function pollEndsAt(postedAt: Date, durationSeconds: number | null | undefined): Date | null {
  return durationSeconds != null ? new Date(postedAt.getTime() + durationSeconds * 1000) : null
}

/** A vote cast at `votedAt` counts only up to and including `endsAt`. */
export function isVoteTooLate(endsAt: Date | null | undefined, votedAt: Date): boolean {
  return !!endsAt && votedAt.getTime() > endsAt.getTime()
}

/** For tests. */
export function _setBlockTimeReaderForTests(reader: BlockTimeReader | null, retryDelayMs = 0): void {
  _reader = reader
  _retryDelayMs = reader ? retryDelayMs : RETRY_DELAY_MS
  cache.clear()
}
