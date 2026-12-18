// src/services/RawEventsGatherer/listenForRawEvents.ts
import { ContractEventPayload, WebSocketProvider, Contract, Interface, AbiCoder, keccak256, toUtf8Bytes, getBytes, concat, hexlify } from 'ethers'
import type { Log } from 'ethers'
import { CAW_ACTIONS_ADDRESS, CAW_ACTIONS_ERC1271_ADDRESS } from '../../abi/addresses'
import { makeFallbackJsonRpcProvider, makeVerifiedFallbackJsonRpcProvider, makeWebSocketProvider, getL2HttpRpcUrls, getL2WsSecret, waitForRateLimit, redactRpcUrl } from '../../utils/rpcProvider'
import { scanLogsForward } from '../../utils/chunkedLogs'
import delay from '../../tools/delay'
import SmlTxt from 'smltxt'
import { unpackActions, getPackedActionSlices } from '../../utils/packActions'
import { resolveRejectedActions, parseSigGroupSizes, sigGroupEntry, isAuthStageReason, type Rejection } from './rejectedActions'
import { span } from '../../utils/trace'
import { recordIndexerProgress } from '../../utils/indexerHealth'

/**
 * Decide the block range for one poll.
 *
 * `headMargin` keeps the request below the head that getBlockNumber
 * reported: under a FallbackProvider (quorum 1) that call and the
 * following getLogs can be served by different upstreams, and the one
 * answering getLogs may be a block behind — which the provider rejects
 * as -32602 "block range extends beyond current head block".
 *
 * Returns null when there is nothing to fetch. The margin has to apply
 * to that decision as well as to `toBlock`: comparing lastSyncedBlock
 * against the unadjusted head would let `from > to` through whenever the
 * cursor sits inside the margin.
 */
export function computePollRange(
  currentBlock: number,
  lastSyncedBlock: number,
  headMargin: number,
  maxPollBlocks: number,
): { head: number; toBlock: number } | null {
  const head = currentBlock - headMargin
  if (head <= lastSyncedBlock) return null
  return { head, toBlock: Math.min(head, lastSyncedBlock + maxPollBlocks) }
}

// Calldata-decode interface. ActionsProcessed events now carry only
// (networkId, validatorId, actionCount, batchHash) — the actual packedActions
// bytes live in the originating tx's calldata. We fetch tx.input via
// eth_getTransactionByHash and decode the function args.
//
// Both CawActions (sig path) and CawActionsERC1271 (ERC-1271 path) share the
// same packedActions wire format inside, so we parse both here. The outer
// wrapper differs: the ERC-1271 variant carries bytes[] sigs + bytes32[] rs
// instead of a single packed bytes sigs.
const PROCESS_ACTIONS_IFACE = new Interface([
  'function processActions(uint32 validatorId, bytes packedActions, bytes sigs, uint256 withdrawFee, uint256 withdrawLzTokenAmount) payable',
  'function safeProcessActions(uint32 validatorId, bytes packedActions, bytes sigs, uint256 withdrawFee, uint256 withdrawLzTokenAmount) payable returns (uint256 successCount, bytes[] rejections)',
  'function processActionsERC1271(uint32 validatorId, bytes packedActions, bytes[] sigs, bytes32[] rs, uint256 withdrawFee, uint256 withdrawLzTokenAmount) payable',
])

// safeProcessActions emits one ActionRejected per rejected action, in the
// SAME tx receipt as the ActionsProcessed commitment. This is the ground
// truth for which (senderId, cawonce) pairs in packedActions were rejected
// by the contract (bad sig, senderId=0/ownerOf revert, cawonce race,
// insufficient balance, etc.) and therefore never applied to chain state —
// see CawActions.sol safeProcessActions/​_safeProcessOneGroup. Neither
// topic is indexed, so senderId/cawonce/reason all live in log.data.
const ACTION_REJECTED_IFACE = new Interface([
  'event ActionRejected(uint32 senderId, uint32 cawonce, bytes reason)',
])
const ACTION_REJECTED_TOPIC = ACTION_REJECTED_IFACE.getEvent('ActionRejected')!.topicHash


function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array((hex.startsWith('0x') ? hex.slice(2) : hex).match(/.{2}/g)!.map(b => parseInt(b, 16)))
}

// Cache packedActions per txHash (direct calls) or per txHash:batchHash
// (batches found inside a wrapper's calldata), so multiple events from the
// same tx don't re-fetch.
const txDataCache = new Map<string, { data: string; call: PackedCall | null }>()
const TX_CACHE_MAX = 200

// What a tx's receipt says about the batches in it, cached per txHash
// (historical + live paths can both touch the same tx during backfill
// overlap, and a tx can carry several batches).
//
// A tx sent through a wrapper contract can call CawActions more than once,
// so one tx can hold several ActionsProcessed logs. Each batch needs:
//   - its own range of RawEvent keys. Keys are (blockNumber, logIndex,
//     transactionHash) with logIndex = the log's index + the action's
//     position in the batch, so a 2-action batch at log 0 uses 0..1 and a
//     second batch at log 1 would start at 1 again. The second insert would
//     then be dropped by skipDuplicates and the ledger would halt.
//   - only its own ActionRejected logs. The contract emits a batch's
//     rejections before that batch's ActionsProcessed, so they are the ones
//     after the previous batch's log.
const ACTIONS_PROCESSED_TOPIC = new Interface([
  'event ActionsProcessed(uint32 indexed networkId, uint32 indexed validatorId, uint16 actionCount, bytes32 batchHash)',
]).getEvent('ActionsProcessed')!.topicHash
const BATCH_EMITTERS = new Set(
  [CAW_ACTIONS_ADDRESS, CAW_ACTIONS_ERC1271_ADDRESS].filter(Boolean).map(a => String(a).toLowerCase()),
)

/** One ActionsProcessed log of a tx: its log index and its batch size. */
export type ReceiptBatch = { index: number; actionCount: number }
/** One ActionRejected log of a tx, in log order (index is null when the receipt omits it). */
export type LoggedRejection = Rejection & { address: string; index: number | null }
/** batches is null when the receipt cannot place them (no log indexes). */
export type ReceiptContext = { batches: ReceiptBatch[] | null; rejections: LoggedRejection[] }

type ReceiptLike = {
  logs: ReadonlyArray<{ topics: ReadonlyArray<string>; data: string; address?: string; index?: number }>
}

const receiptContextCache = new Map<string, ReceiptContext>()
const REJECTED_CACHE_MAX = 200

function rejectedKey(senderId: number | bigint, cawonce: number | bigint): string {
  return `${senderId}:${cawonce}`
}

/**
 * Read a receipt's ActionsProcessed and ActionRejected logs. Throws on a
 * malformed ActionRejected log: a partial rejection list could let a
 * rejected action through as if it succeeded.
 */
export function readReceiptContext(receipt: ReceiptLike, emitters: ReadonlySet<string> = BATCH_EMITTERS): ReceiptContext {
  const rejections: LoggedRejection[] = []
  let batches: ReceiptBatch[] | null = []
  for (const log of receipt.logs) {
    const topic = log.topics?.[0]
    if (topic === ACTION_REJECTED_TOPIC) {
      const parsed = ACTION_REJECTED_IFACE.parseLog({ topics: log.topics as string[], data: log.data })
      if (!parsed) continue
      rejections.push({
        address:  String(log.address ?? '').toLowerCase(),
        index:    typeof log.index === 'number' ? log.index : null,
        senderId: Number(parsed.args.senderId),
        cawonce:  Number(parsed.args.cawonce),
        reason:   String(parsed.args.reason),
      })
    } else if (topic === ACTIONS_PROCESSED_TOPIC && batches) {
      if (!emitters.has(String(log.address ?? '').toLowerCase())) continue
      const commitment = readBatchCommitment(log.data)
      if (typeof log.index !== 'number' || !commitment) { batches = null; continue }
      batches.push({ index: log.index, actionCount: commitment.actionCount })
    }
  }
  batches?.sort((a, b) => a.index - b.index)
  return { batches, rejections }
}

/**
 * The first RawEvent logIndex of the batch whose ActionsProcessed log is at
 * `logIndex`. A batch starts at its own log index, or right after the
 * previous batch of the same tx when that one's range reaches further. A tx
 * with one batch keeps the original numbering (its log index), so keys
 * already stored for such txs do not change.
 */
export function batchKeyBase(ctx: ReceiptContext, logIndex: number): number {
  if (!ctx.batches) return logIndex
  let next = -Infinity
  for (const b of ctx.batches) {
    const base = Math.max(b.index, next)
    if (b.index === logIndex) return base
    next = base + b.actionCount
  }
  return logIndex
}

/**
 * The ActionRejected logs that belong to the batch whose ActionsProcessed
 * log is at `logIndex`, in log order: emitted by the same contract as the
 * event, and logged after the previous batch's ActionsProcessed and before
 * this one's. With a single batch (or a receipt without log indexes) every
 * rejection from that contract counts.
 */
export function batchRejections(ctx: ReceiptContext, logIndex: number, emitter: string): LoggedRejection[] {
  const emitterLc = emitter.toLowerCase()
  const own = ctx.rejections.filter(r => r.address === emitterLc)
  if (!ctx.batches || ctx.batches.length < 2) return own
  if (own.some(r => r.index == null)) return own
  let prev = -1
  for (const b of ctx.batches) {
    if (b.index >= logIndex) break
    prev = b.index
  }
  return own.filter(r => r.index! > prev && r.index! < logIndex)
}

async function fetchReceiptContext(
  provider: { getTransactionReceipt: (h: string) => Promise<ReceiptLike | null> },
  txHash: string,
): Promise<{ kind: 'ok'; ctx: ReceiptContext } | { kind: 'fetch_failed' }> {
  const hit = receiptContextCache.get(txHash)
  if (hit !== undefined) return { kind: 'ok', ctx: hit }
  let receipt: ReceiptLike | null
  try {
    receipt = await provider.getTransactionReceipt(txHash)
  } catch {
    return { kind: 'fetch_failed' }
  }
  if (!receipt) return { kind: 'fetch_failed' }
  let ctx: ReceiptContext
  try {
    ctx = readReceiptContext(receipt)
  } catch {
    // Malformed log data for what looked like an ActionRejected topic --
    // can't trust a partial rejection list (could under-count and let a
    // rejected action through as if it succeeded). Treat as fetch failure.
    return { kind: 'fetch_failed' }
  }
  if (receiptContextCache.size >= REJECTED_CACHE_MAX) {
    const firstKey = receiptContextCache.keys().next().value as string | undefined
    if (firstKey) receiptContextCache.delete(firstKey)
  }
  receiptContextCache.set(txHash, ctx)
  return { kind: 'ok', ctx }
}

/**
 * For one ActionsProcessed event: the batch positions the contract
 * rejected, and the first RawEvent logIndex of the batch's key range.
 *
 * Only this batch's ActionRejected logs count (see batchRejections). They
 * are matched to sig groups by position (see rejectedActions.ts), not by
 * (senderId, cawonce) alone, because a batch can carry the same pair more
 * than once with only one copy applied. When the call's sigs are unknown (a
 * wrapper that does not forward the call as-is), only batches whose pairs
 * are unique can be placed exactly; others fall back to pair matching.
 */
async function fetchRejectedIndices(
  provider: {
    getTransactionReceipt: (h: string) => Promise<ReceiptLike | null>
    call: (tx: { to: string; data: string; blockTag?: number }) => Promise<string>
  },
  txHash: string,
  emitter: string,
  blockNumber: number,
  logIndex: number,
  packedBuf: Uint8Array,
  actions: ReadonlyArray<{ senderId: number; cawonce: number }>,
  call: PackedCall | null,
): Promise<{ kind: 'ok'; rejected: Set<number>; keyBase: number } | { kind: 'fetch_failed' }> {
  const res = await fetchReceiptContext(provider, txHash)
  if (res.kind !== 'ok') return res
  const keyBase = batchKeyBase(res.ctx, logIndex)
  const rejections = batchRejections(res.ctx, logIndex, emitter)
  if (rejections.length === 0) return { kind: 'ok', rejected: new Set(), keyBase }

  const groupSizes = call?.name === 'safeProcessActions' ? parseSigGroupSizes(call.sigs) : null
  const slices = getPackedActionSlices(packedBuf)
  const starts: number[] = []
  if (groupSizes) { let s = 0; for (const n of groupSizes) { starts.push(s); s += n } }

  // Would group g pass authentication? Re-run just that group through
  // safeProcessActions with eth_call at this block: a group whose signature
  // is fine gets past authentication and then fails on its (now burned)
  // cawonce, or succeeds; a bad one fails at the signature stage again.
  const passesAuth = async (g: number): Promise<boolean> => {
    const n = groupSizes![g]
    const header = new Uint8Array([n >> 8, n & 0xff])
    const groupPacked = concat([header, ...slices.slice(starts[g], starts[g] + n)])
    const groupSigs = concat([new Uint8Array([0, 1]), sigGroupEntry(call!.sigs, g)])
    const data = PROCESS_ACTIONS_IFACE.encodeFunctionData('safeProcessActions', [call!.validatorId, groupPacked, groupSigs, 0, 0])
    let ret: string
    try {
      ret = await provider.call({ to: emitter, data, blockTag: blockNumber })
    } catch (err: any) {
      // Group failures are caught inside the contract, so a whole-call
      // revert (e.g. NoWithdrawFee) only follows a group that passed.
      const revertData = err?.data ?? err?.info?.error?.data
      if (typeof revertData === 'string' && revertData.length > 2) return true
      throw err
    }
    const [, rejectionsOut] = PROCESS_ACTIONS_IFACE.decodeFunctionResult('safeProcessActions', ret)
    const reason = String(rejectionsOut[0] ?? '0x')
    return reason === '0x' || !isAuthStageReason(reason)
  }

  try {
    const resolution = await resolveRejectedActions({ actions, groupSizes, rejections, passesAuth })
    if (resolution.kind === 'ok') return { kind: 'ok', rejected: resolution.rejected, keyBase }
    // Not reachable for a batch the contract accepted unless the logs and
    // calldata disagree, or the sigs are unknown (wrapped call). Fall back
    // to matching by pair and say so loudly.
    console.error(`[RawEventsGatherer] Could not place ActionRejected logs for tx ${txHash} by position (${resolution.detail}); falling back to (senderId, cawonce) matching`)
    const rk = new Set(rejections.map(r => rejectedKey(r.senderId, r.cawonce)))
    const rejected = new Set<number>()
    actions.forEach((a, i) => { if (rk.has(rejectedKey(a.senderId, a.cawonce))) rejected.add(i) })
    return { kind: 'ok', rejected, keyBase }
  } catch {
    return { kind: 'fetch_failed' }
  }
}

// Max blocks per eth_getLogs window. Default 10K suits Infura/Alchemy, but many
// public Base Sepolia RPCs cap eth_getLogs far lower (sepolia.base.org: 2000).
// Operators on a capped RPC set L2_LOG_CHUNK_BLOCKS=1500 (or their RPC's limit)
// to avoid "eth_getLogs range too large" errors + silently missed ranges.
// (zinsanjp / nyaromesama co-located V2 bring-up.)
const L2_LOG_CHUNK_BLOCKS = Number(process.env.L2_LOG_CHUNK_BLOCKS) || 10_000

// Distinguishes the reasons fetchPackedActionsFromTx can come back empty:
//   - 'not_applicable': the tx was fetched fine but neither calls the
//     emitting contract directly nor carries a commitment to search for.
//     Skipping it is correct, not a failure.
//   - 'fetch_failed': we couldn't even get tx.data (RPC error, dropped
//     response) or couldn't parse it as a valid call. This means we don't
//     know what the tx actually was -- silently skipping this one is how
//     actions get permanently lost, since the caller uses this signal to
//     decide whether it's safe to advance the block cursor.
//   - 'not_found': the tx is not a direct call, and the batch the event
//     commits to could not be located inside its calldata either. The
//     actions DID apply on chain (the event proves it), so this is logged
//     as an error, never skipped quietly.
type PackedCall = {
  name: string
  to: string
  validatorId: number
  /** Packed `sigs` bytes (safeProcessActions/processActions); '0x' for ERC-1271. */
  sigs: string
}

type FetchPackedActionsResult =
  | { kind: 'ok'; data: string; call: PackedCall | null }
  | { kind: 'not_applicable' }
  | { kind: 'not_found' }
  | { kind: 'fetch_failed' }

const PROCESS_ACTIONS_NAMES = ['processActions', 'safeProcessActions', 'processActionsERC1271'] as const

/** The non-indexed fields of ActionsProcessed: what the batch commits to. */
export type BatchCommitment = { actionCount: number; batchHash: string }

const COMMITMENT_CODER = AbiCoder.defaultAbiCoder()

/** Decode (actionCount, batchHash) from an ActionsProcessed log's data. */
export function readBatchCommitment(data: string | undefined): BatchCommitment | null {
  if (!data) return null
  try {
    const [count, hash] = COMMITMENT_CODER.decode(['uint16', 'bytes32'], data)
    return { actionCount: Number(count), batchHash: String(hash).toLowerCase() }
  } catch {
    return null
  }
}

/**
 * Find the packedActions bytes inside calldata that does NOT call CawActions
 * directly: a Multicall3 aggregate, a smart-wallet executeBatch, an ERC-4337
 * handleOps, or any contract that forwards the call. processActions is
 * permissionless, so such txs are valid and their actions apply on chain;
 * only the top-level decode used to miss them.
 *
 * However deeply the inner call is nested, packedActions is ABI-encoded
 * `bytes` somewhere in the input: a 32-byte length word followed by the
 * bytes themselves. Try every position whose word is a plausible length,
 * whose first two bytes equal the event's actionCount, and accept only an
 * exact keccak256 match with the event's batchHash, so nothing but the
 * committed batch can be returned.
 */
export function findEmbeddedPackedActions(input: string, commitment: BatchCommitment): string | null {
  const bytes = getBytes(input)
  const n = bytes.length
  for (let p = 0; p + 34 <= n; p++) {
    let small = true
    for (let k = 0; k < 28; k++) {
      if (bytes[p + k] !== 0) { small = false; break }
    }
    if (!small) continue
    const len = (bytes[p + 28] * 0x1000000) + (bytes[p + 29] << 16) + (bytes[p + 30] << 8) + bytes[p + 31]
    const start = p + 32
    if (len < 2 || start + len > n) continue
    if (((bytes[start] << 8) | bytes[start + 1]) !== commitment.actionCount) continue
    const slice = bytes.subarray(start, start + len)
    if (keccak256(slice).toLowerCase() === commitment.batchHash) return hexlify(slice)
  }
  return null
}

/**
 * The (safe)processActions/processActionsERC1271 call a wrapper forwarded
 * as-is, found inside its calldata: the call whose packedActions hash to the
 * event's batchHash. Its sigs let rejections be placed by position, as for
 * a direct call. Returns null when there is no such call, or when several
 * calls carry the committed batch with different arguments (the one that
 * applied cannot be told apart).
 */
export function findEmbeddedCall(input: string, commitment: BatchCommitment, emitter: string): PackedCall | null {
  const bytes = getBytes(input)
  let found: PackedCall | null = null
  for (const name of PROCESS_ACTIONS_NAMES) {
    const fragment = PROCESS_ACTIONS_IFACE.getFunction(name)!
    const sel = getBytes(fragment.selector)
    for (let p = 0; p + 4 <= bytes.length; p++) {
      if (bytes[p] !== sel[0] || bytes[p + 1] !== sel[1] || bytes[p + 2] !== sel[2] || bytes[p + 3] !== sel[3]) continue
      let args: any
      try {
        args = PROCESS_ACTIONS_IFACE.decodeFunctionData(fragment, bytes.subarray(p))
      } catch { continue }
      if (keccak256(String(args.packedActions)).toLowerCase() !== commitment.batchHash) continue
      const call: PackedCall = {
        name,
        to: emitter.toLowerCase(),
        validatorId: Number(args.validatorId),
        sigs: name === 'processActionsERC1271' ? '0x' : String(args.sigs).toLowerCase(),
      }
      if (found && (found.name !== call.name || found.validatorId !== call.validatorId || found.sigs !== call.sigs)) return null
      found = call
    }
  }
  return found
}

function cacheTxData(key: string, value: { data: string; call: PackedCall | null }) {
  if (txDataCache.size >= TX_CACHE_MAX) {
    const firstKey = txDataCache.keys().next().value as string | undefined
    if (firstKey) txDataCache.delete(firstKey)
  }
  txDataCache.set(key, value)
}

/**
 * @param emitter the contract that emitted the ActionsProcessed event. The
 *   top-level calldata is only taken as the batch when the tx called that
 *   contract directly; any other `to` (a wrapper, or a contract exposing a
 *   function with the same selector) is searched for the committed batch
 *   instead, so only bytes that hash to the event's batchHash are used.
 */
async function fetchPackedActionsFromTx(
  provider: { getTransaction: (h: string) => Promise<{ data?: string; to?: string | null } | null> },
  txHash: string,
  emitter: string,
  commitment?: BatchCommitment | null,
): Promise<FetchPackedActionsResult> {
  const emitterLc = emitter.toLowerCase()
  const hit = txDataCache.get(txHash)
  if (hit !== undefined && hit.call?.to === emitterLc) return { kind: 'ok', data: hit.data, call: hit.call }
  const embeddedKey = commitment ? `${txHash}:${commitment.batchHash}` : null
  const embeddedHit = embeddedKey ? txDataCache.get(embeddedKey) : undefined
  if (embeddedHit !== undefined) return { kind: 'ok', data: embeddedHit.data, call: embeddedHit.call }
  let tx: { data?: string; to?: string | null } | null
  try {
    tx = await provider.getTransaction(txHash)
  } catch {
    return { kind: 'fetch_failed' }
  }
  if (!tx?.data) return { kind: 'fetch_failed' }
  const to = String(tx.to ?? '').toLowerCase()
  try {
    const parsed = to === emitterLc ? PROCESS_ACTIONS_IFACE.parseTransaction({ data: tx.data }) : null
    if (!parsed || !(PROCESS_ACTIONS_NAMES as readonly string[]).includes(parsed.name)) {
      // Not a direct call to the emitter. Without the event's commitment
      // there is nothing to look for; with it, search the calldata for the
      // committed batch.
      if (!commitment || !embeddedKey) return { kind: 'not_applicable' }
      const embedded = findEmbeddedPackedActions(tx.data, commitment)
      if (!embedded) return { kind: 'not_found' }
      const call = findEmbeddedCall(tx.data, commitment, emitterLc)
      cacheTxData(embeddedKey, { data: embedded, call })
      return { kind: 'ok', data: embedded, call }
    }
    const packed = parsed.args.packedActions as string
    const call: PackedCall = {
      name: parsed.name,
      to,
      validatorId: Number(parsed.args.validatorId),
      sigs: parsed.name === 'processActionsERC1271' ? '0x' : String(parsed.args.sigs),
    }
    cacheTxData(txHash, { data: packed, call })
    return { kind: 'ok', data: packed, call }
  } catch {
    // parseTransaction threw on malformed calldata -- we can't tell if this
    // was a genuinely unrelated tx or corrupted data from a bad RPC
    // response, so treat it as a fetch failure rather than assuming it's
    // safe to skip.
    return { kind: 'fetch_failed' }
  }
}

// smltxt singleton — events arrive with `bytes text` (compressed) but the
// rest of the pipeline (ActionProcessor, hashtag/mention indexing, Caw.content
// storage) expects plaintext. Decompress here so downstream code is unchanged.
let _smlTxt: SmlTxt | undefined
function decompressEventText(hex: unknown): string {
  if (typeof hex !== 'string' || !hex || hex === '0x') return ''
  const h = hex.startsWith('0x') ? hex.slice(2) : hex
  if (!/^[0-9a-fA-F]*$/.test(h) || h.length % 2 !== 0) return ''
  const bytes = new Uint8Array(h.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
  if (!_smlTxt) _smlTxt = SmlTxt.fromPkg()
  try { return _smlTxt.decompress(bytes) } catch { return '' }
}

export type RawEventInput = {
  chainId: number
  blockNumber: number
  logIndex: number
  transactionHash: string
  parentHash: string
  data: any
  topics: string[]
  contractAddress: string
}

const CONTRACT_ABI = [
  // ActionsProcessed is now a calldata commitment. The packedActions payload
  // lives in the originating tx; fetchPackedActionsFromTx() pulls it.
  'event ActionsProcessed(uint32 indexed networkId, uint32 indexed validatorId, uint16 actionCount, bytes32 batchHash)'
]


/**
 * The HTTP poll interval, read lazily.
 *
 * Deliberately a function and not a module-level const: this module does not
 * import 'dotenv/config' itself (it runs because a sibling service does), so
 * reading process.env at module scope would make the value depend on import
 * order and silently fall back to the default when .env has not been loaded
 * yet. Both call sites invoke it from start()/the poll loop, after every
 * import has settled.
 */
export function getRawEventsPollIntervalMs(): number {
  return Number(process.env.RAW_EVENTS_POLL_MS) || 30000
}

/**
 * listenForRawEvents
 * @description stream historical + live ActionsProcessed logs, compute parentHash chain
 */
export default async function listenForRawEvents(
  config: {
    rpcUrl: string
    contractAddress: string
    chainId: number
    /** Scope this indexer to one client; actions for other clients are dropped. */
    networkId: number
    startBlock?: number // Minimum block to start scanning from (avoids old contract events)
    rawEventsProvider: {
      getLastProcessedEvent(): Promise<{
        blockNumber: number
        logIndex: number
        parentHash: string
      } | null>
      storeEvent(e: RawEventInput): Promise<void>
      /**
       * Optional bulk variant. When present, processEvents uses this for the
       * N packed actions inside a single on-chain ActionsProcessed event —
       * one INSERT instead of N. Falls back to storeEvent when absent.
       */
      storeBatch?(events: RawEventInput[]): Promise<void>
      /**
       * Floor-fill guard (idempotent, Redis-backed). isFloorFilled() reports
       * whether the historical scan down to the configured startBlock has
       * completed on a prior run; markFloorFilled() records completion. Once
       * filled, restarts resume from the last processed block instead of
       * re-flooring to startBlock and re-scanning the whole
       * config.startBlock..last range on every restart.
       */
      isFloorFilled(): Promise<boolean>
      markFloorFilled(): Promise<void>
      /**
       * Counts how many of the given logs already have a matching RawEvent
       * row (by the blockNumber/logIndex/transactionHash unique key). Used
       * before the historical rescan's processEvents() call: if every log in
       * `past` is already stored, there's nothing to derive and the rescan
       * skips re-fetching tx calldata for it entirely. This matters because
       * a restart re-walks the whole configured floor range by design (see
       * startBlock comment above) -- on a long-running node most or all of
       * that range is already ingested, and re-deriving packedActions for
       * settled history means re-fetching every one of those tx bodies, which
       * non-archive RPC providers (e.g. sepolia.base.org) stop serving after
       * a few days. Without this check, a node on a free/non-archive RPC
       * would hit the fetch_failed throw below on every restart for events
       * it already has -- and unlike the poll() path, the historical-sync
       * call site has no catch around it, so that throw takes the whole
       * service down rather than just logging a warning.
       */
      countExisting?(events: Log[]): Promise<number>
    }
    /** Optional callback to signal liveness — called at the end of each successful poll */
    onTick?: () => void
    /** Called when a poll iteration ran but could not make progress. */
    onStall?: (reason: string) => void
  }
): Promise<{ stop(): void }> {
  let wsProvider: WebSocketProvider | null = null
  let wsContract: Contract | null = null
  let isReconnecting = false
  let isStopped = false

  // HTTP provider for reliable polling (WebSocket can die silently).
  // Uses makeFallbackJsonRpcProvider so L2_RPC_URL_HTTP_FALLBACK is honoured:
  // when the primary endpoint throttles or goes down, ethers rotates to the
  // next URL in the list without interrupting the poll loop. config.rpcUrl
  // is the bare wss:// URL from the caller; getL2HttpRpcUrls converts it to
  // an HTTP URL and appends any operator-configured fallback URLs.
  //
  // Note: fallback URLs may have different log-pruning windows (e.g. publicnode
  // Base Sepolia silently prunes historical logs; for backfills Coinbase's
  // sepolia.base.org is more reliable). Operators should keep that in mind
  // when choosing fallback URLs — pruning produces empty results, not errors.
  const l2HttpRpcUrls = getL2HttpRpcUrls(config.rpcUrl)
  const expectedL2ChainId = process.env.L2_CHAIN_ID ? Number(process.env.L2_CHAIN_ID) : config.chainId
  const httpProvider = await makeVerifiedFallbackJsonRpcProvider(l2HttpRpcUrls, expectedL2ChainId)
  if (l2HttpRpcUrls.length > 1) {
    console.log(`[RawEventsGatherer] HTTP RPC (with ${l2HttpRpcUrls.length - 1} fallback(s)): ${redactRpcUrl(l2HttpRpcUrls[0])}`)
  }
  const httpContract = new Contract(CAW_ACTIONS_ADDRESS, CONTRACT_ABI, httpProvider)
  // ERC-1271 sibling contract — only instantiated when an address is configured.
  const httpContractERC1271 = CAW_ACTIONS_ERC1271_ADDRESS
    ? new Contract(CAW_ACTIONS_ERC1271_ADDRESS, CONTRACT_ABI, httpProvider)
    : null

  const last = await config.rawEventsProvider.getLastProcessedEvent()
  const floorAlreadyFilled = await config.rawEventsProvider.isFloorFilled()
  // Resolve the historical-scan start block.
  //
  // A configured startBlock (config.json override or Network.creationBlock) is a
  // HARD FLOOR, even when the DB already has events. Previously `last` won
  // unconditionally, so if any CawActions event landed ABOVE the configured
  // startBlock before the historical scan ran (a live-poll/WS/peer event racing
  // cold start), getLastProcessedEvent pinned the floor there and every earlier
  // block was silently skipped — the DB looked "caught up" but was missing all
  // history below the stray event. (zinsanjp/nyaromesama: fresh caw_v2 started
  // ~137k blocks past the deploy block, capping Follow/Caw history.)
  //
  // Flooring at min(last, configured) is safe: the historical scan writes via
  // upsert (update:{}), so re-covering an already-present range is a no-op — no
  // double-processing, just gap-filling. So we never MISS history, and never
  // re-process what's already there.
  let startBlock: number
  let resumingFromLast = false
  if (config.startBlock !== undefined && last && floorAlreadyFilled) {
    // Floor already filled on a prior run — the config.startBlock..last range
    // is fully in the DB, so resume from `last` instead of re-flooring to the
    // configured startBlock and re-scanning that whole range on every restart.
    startBlock = last.blockNumber
    resumingFromLast = true
    console.log(`[RawEventsGatherer] Floor already filled — resuming from last processed block ${startBlock}`)
  } else if (config.startBlock !== undefined) {
    startBlock = last ? Math.min(last.blockNumber, config.startBlock) : config.startBlock
    if (last && config.startBlock < last.blockNumber) {
      console.log(`[RawEventsGatherer] Flooring scan at configured startBlock ${config.startBlock} (last event at ${last.blockNumber} — filling history below it)`)
    } else {
      console.log(`[RawEventsGatherer] Starting from configured startBlock ${startBlock}`)
    }
  } else if (last) {
    startBlock = last.blockNumber
    resumingFromLast = true
  } else {
    startBlock = await httpProvider.getBlockNumber()
    console.log(`[RawEventsGatherer] Fresh DB, no startBlock configured — starting from current block ${startBlock}`)
  }
  // parentHash chain seed: only trust `last`'s hash when we're actually
  // resuming from it (no configured floor pulling us earlier); otherwise the
  // historical walk re-derives the chain from the floor.
  let lastHash = (resumingFromLast && last) ? last.parentHash : 'genesis'

  function hashNext(prev: string, action: any): string {
    // JSON stringify with bigint→string replacer
    const json = JSON.stringify(action, (_k, v) =>
      typeof v === 'bigint' ? v.toString() : v
    )
    // turn previous hash hex → bytes, and action JSON → bytes
    // if prev is hex, decode it; otherwise treat as text
    const prevBytes = prev.match(/^0x[0-9a-fA-F]+$/)
      ? getBytes(prev)
      : toUtf8Bytes(prev)
    const input = concat([ prevBytes, toUtf8Bytes(json) ])
    // pure‑JS keccak256 → hex string
    return keccak256(input)
  }

  // Process events from a Log array (used by both historical fetch and polling).
  //
  // ActionsProcessed events now only carry a hash commitment; the actual
  // packed bytes live in the originating tx's calldata. We fetch tx.input
  // via eth_getTransactionByHash, decode the function args, then unpack and
  // chain parentHash SEQUENTIALLY (each depends on the prior). When the
  // provider exposes storeBatch, a single INSERT replaces what used to be N
  // sequential UPSERTs per event. Falls back to one-by-one storeEvent if no
  // batch method.
  async function processEvents(events: Log[], _contract: Contract) {
    for (const ev of events) {
      const packedResult = await fetchPackedActionsFromTx(httpProvider, ev.transactionHash, ev.address, readBatchCommitment(ev.data))
      if (packedResult.kind === 'not_applicable') {
        // Tx fetched and parsed fine; it doesn't call the emitter directly,
        // and the log carried no commitment to search for. Nothing to
        // recover -- correctly skip.
        continue
      }
      if (packedResult.kind === 'not_found') {
        // The batch applied on chain but its bytes are not in the calldata
        // (e.g. a contract built them itself). Not throwing: retrying cannot
        // change the tx, and holding the cursor here would let one such tx
        // stop indexing for everyone. Logged as an error so it is not lost
        // silently; these actions are missing from this node.
        console.error(`[RawEventsGatherer] Could not locate the committed batch for ActionsProcessed in tx ${ev.transactionHash} (block ${ev.blockNumber}, log ${(ev as any).index ?? (ev as any).logIndex}); its actions are NOT indexed`)
        continue
      }
      if (packedResult.kind === 'fetch_failed') {
        // Could not fetch or parse the tx -- we don't know what actions (if
        // any) it contained. Throwing here (rather than skipping) is load-
        // bearing: the caller (poll()) only advances lastSyncedBlock after
        // processEvents() returns successfully. Skipping silently would let
        // the cursor move past this block, permanently losing any actions
        // in it if this really was an RPC hiccup rather than a benign
        // "unrelated tx" case. Throwing forces a retry on the next poll
        // tick (or RPC fallback rotation) instead.
        throw new Error(`[RawEventsGatherer] Could not fetch/parse packedActions calldata for tx ${ev.transactionHash} (block ${ev.blockNumber}) — aborting batch to retry`)
      }
      const packedBuf = hexToBytes(packedResult.data)
      const actions = unpackActions(packedBuf)

      // packedActions is the FULL submitted batch, INCLUDING actions the
      // contract rejected per-item in safeProcessActions (bad sig, senderId=0/
      // ownerOf revert, cawonce race, insufficient balance, etc.) — see the
      // contract's own comment above its ActionsProcessed emit. Cross-reference
      // ActionRejected logs from the same receipt to know which batch
      // positions never actually applied to chain state, so we don't
      // persist a RawEvent for something the contract discarded.
      const evLogIndex: number = (ev as any).index ?? (ev as any).logIndex ?? 0
      const rejectedResult = await fetchRejectedIndices(
        httpProvider as any, ev.transactionHash, ev.address, ev.blockNumber, evLogIndex, packedBuf, actions, packedResult.call,
      )
      if (rejectedResult.kind === 'fetch_failed') {
        // Same load-bearing reasoning as the packedActions fetch_failed path
        // above: we cannot tell which actions were rejected, so persisting
        // anything here risks either writing a rejected (phantom) action or
        // -- if we guessed and skipped a good one -- losing a real action.
        // Throw to abort the batch and retry rather than guess.
        throw new Error(`[RawEventsGatherer] Could not fetch/parse ActionRejected logs for tx ${ev.transactionHash} (block ${ev.blockNumber}) — aborting batch to retry`)
      }
      const rejectedSet = rejectedResult.rejected
      const keyBase = rejectedResult.keyBase

      // Build the full batch in one pass. parentHash must chain sequentially,
      // but the inserts themselves don't need to.
      //
      // Cross-client ingest: we persist EVERY client's actions, not just our
      // own. RewardMultiplier inflation is a global on-chain fact (any client
      // calling CawActions ticks it up for all stakers), so the activity
      // chart needs the full action stream to attribute staking rewards
      // correctly. Cross-client likes/follows/tips on caws we have indexed
      // also need to land in our domain rows. The CAW/RECAW domain handlers
      // gate on networkId so we don't pollute our feed with other clients'
      // posts — see domainProcessor.ts.
      const batch: RawEventInput[] = []
      let skippedCount = 0
      const skippedKeys: string[] = []
      for (let i = 0; i < actions.length; i++) {
        const a = actions[i]
        const action = {
          actionType:      a.actionType,
          senderId:        a.senderId,
          receiverId:      a.receiverId,
          receiverCawonce: a.receiverCawonce,
          networkId:       a.networkId,
          cawonce:         a.cawonce,
          recipients:      a.recipients,
          amounts:         a.amounts,
          text:            decompressEventText(a.text)
        }
        // Offset logIndex by action position within the batch so each action
        // gets a unique (blockNumber, logIndex, transactionHash) key. Derived
        // from the original loop index i (not a compacted post-skip index) so
        // keys stay stable across re-index even when some i are skipped below.
        // keyBase is the event's log index, moved past an earlier batch of
        // the same tx when their ranges would overlap (see batchKeyBase).
        const logIndex = keyBase + i
        // ALWAYS advance the hash chain for every action in packed order,
        // rejected included — the on-chain batchHash = keccak256(packedActions)
        // commits to the FULL batch in packed order, and this local parentHash
        // chain must mirror that ordering or it diverges from the on-chain
        // commitment.
        lastHash = hashNext(lastHash, action)
        if (rejectedSet.has(i)) {
          // Contract rejected this action -- it never took effect on-chain,
          // so it must not become a processable RawEvent downstream.
          skippedCount++
          skippedKeys.push(rejectedKey(a.senderId, a.cawonce))
          continue
        }
        batch.push({
          chainId:         config.chainId,
          blockNumber:     ev.blockNumber,
          logIndex,
          transactionHash: ev.transactionHash,
          parentHash:      lastHash,
          data:            action,
          topics:          [ ...ev.topics ],
          contractAddress: ev.address
        })
      }

      if (skippedCount > 0) {
        console.log(`[RawEventsGatherer] Skipped ${skippedCount} contract-rejected action(s) in tx ${ev.transactionHash} (senderId:cawonce = ${skippedKeys.join(', ')})`)
      }

      if (config.rawEventsProvider.storeBatch) {
        await config.rawEventsProvider.storeBatch(batch)
      } else {
        for (const entry of batch) {
          await config.rawEventsProvider.storeEvent(entry)
        }
      }
    }
  }

  // Fetch historical events using HTTP provider (more reliable than WSS for
  // bulk reads). Chunked via scanLogsForward because public RPCs (publicnode,
  // free-tier Infura) cap eth_getLogs at ~50K blocks per request — scanning
  // from a months-old startBlock to `latest` in one call fails outright. We
  // resolve `latest` to a concrete number first so the chunk math is well-
  // defined, then walk forward in 10K-block windows. scanLogsForward halves
  // and retries on any single-window failure (e.g. when a chunk happens to
  // span an unusually log-dense block range).
  //
  // NOTE: deliberately NOT filtering on the indexed networkId topic at the
  // RPC level. Cross-client ingest (master commit f14ef50) is required for
  // the staking-rewards math to match chain truth — RewardMultiplier inflation
  // is a global on-chain fact triggered by ANY client's actions. The networkId
  // gate now lives in domainProcessor for CAW/RECAW only; everything else
  // processes regardless of submitting client.
  let past: Log[]
  const eventSig = httpContract.interface.getEvent('ActionsProcessed')!.topicHash
  while (true) {
    try {
      const latest = await httpProvider.getBlockNumber()
      if (startBlock > latest) {
        past = []
        break
      }
      console.log(`[RawEventsGatherer] Historical sync: blocks ${startBlock} → ${latest} (${latest - startBlock} blocks)`)

      // Scan CawActions logs (sig path).
      const rawLogs = await scanLogsForward(
        httpProvider,
        CAW_ACTIONS_ADDRESS,
        [eventSig],
        startBlock,
        latest,
        {
          chunkBlocks: L2_LOG_CHUNK_BLOCKS,
          // Don't cap windows here — historical sync MUST find every event,
          // and operators with multi-month gaps need an unbounded walk.
          // 10K * 100K = 1B blocks of headroom; nothing realistic hits that.
          maxWindows: 100_000,
          onProgress: (from, to, n) => {
            if (n > 0) console.log(`[RawEventsGatherer] Historical chunk ${from}..${to}: ${n} events`)
          },
        },
      )

      // Scan CawActionsERC1271 logs (ERC-1271 path) if the sibling is deployed.
      let erc1271Logs: typeof rawLogs = []
      if (CAW_ACTIONS_ERC1271_ADDRESS) {
        erc1271Logs = await scanLogsForward(
          httpProvider,
          CAW_ACTIONS_ERC1271_ADDRESS,
          [eventSig],
          startBlock,
          latest,
          {
            chunkBlocks: L2_LOG_CHUNK_BLOCKS,
            maxWindows: 100_000,
            onProgress: (from, to, n) => {
              if (n > 0) console.log(`[RawEventsGatherer] Historical ERC-1271 chunk ${from}..${to}: ${n} events`)
            },
          },
        )
      }

      // Merge and sort by (blockNumber, logIndex) so parentHash chains correctly.
      const allLogs = [...rawLogs, ...erc1271Logs].sort((a, b) =>
        a.blockNumber !== b.blockNumber
          ? a.blockNumber - b.blockNumber
          : a.index - b.index
      )
      past = allLogs as unknown as Log[]
      break
    } catch (err) {
      console.error('[RawEventsGatherer] Error fetching past events, retrying in 5s', err)
      await delay(5000)
    }
  }

  // Skip re-deriving events the DB already has. A restart re-walks the
  // whole configured floor range by design; on a long-running node most of
  // `past` is typically already ingested. processEvents() re-fetches each
  // event's tx calldata to recover packedActions -- fine for genuinely new
  // events, but non-archive RPC providers stop serving old tx bodies after a
  // few days, which would otherwise turn this rescan into a fetch_failed
  // throw for settled history it doesn't need to touch. All-or-nothing
  // check (not per-event filtering) so the sequential parentHash chaining in
  // processEvents stays untouched when any part of `past` is genuinely new.
  //
  // Branches on a flag rather than clearing `past` itself: `past` is read
  // again below (lastSyncedBlock = past.length > 0 ? past[...].blockNumber
  // : startBlock) to seed the poll cursor's starting point. Emptying `past`
  // here would fall that ternary through to startBlock -- the configured
  // floor -- instead of the block the historical scan actually reached,
  // sending every subsequent poll tick re-walking the whole floor-to-tip
  // range on every restart where the skip fires. Keeping `past` intact
  // preserves the real high-water mark for that read while still avoiding
  // the processEvents() call itself.
  const skipDerive =
    past.length > 0 &&
    !!config.rawEventsProvider.countExisting &&
    (await config.rawEventsProvider.countExisting(past)) === past.length

  if (skipDerive) {
    console.log(`[RawEventsGatherer] Historical rescan: all ${past.length} events already stored, skipping re-derive`)
  } else {
    await processEvents(past, httpContract)
  }

  // Historical fill down to the configured floor is now complete and durably
  // in the DB. Record it so subsequent restarts resume from `last` (see the
  // floor-already-filled branch above) rather than re-scanning the whole
  // config.startBlock..latest range each time. Setting this without a real
  // fill is harmless: the resume branch also requires `last`, so the flag
  // only changes behaviour once there is a last-processed block to resume from.
  if (config.startBlock !== undefined && !floorAlreadyFilled) {
    await config.rawEventsProvider.markFloorFilled()
    console.log(`[RawEventsGatherer] Marked floor-fill complete — future restarts resume from last processed block`)
  }

  // Setup WebSocket for real-time events
  async function setupWebSocket() {
    if (isStopped) return

    try {
      console.log('[RawEventsGatherer] Setting up WebSocket connection...')
      // Pass the L2 WS secret through explicitly. config.rpcUrl is the bare
      // wss:// URL from env; the secret lives in L2_RPC_SECRET and never
      // gets URL-embedded — see extractEmbeddedAuth() comment for why.
      wsProvider = makeWebSocketProvider(config.rpcUrl, config.chainId, getL2WsSecret())
      wsContract = new Contract(CAW_ACTIONS_ADDRESS, CONTRACT_ABI, wsProvider)
      // ERC-1271 sibling WS contract, if deployed on this chain.
      let wsContractERC1271: Contract | null = CAW_ACTIONS_ERC1271_ADDRESS
        ? new Contract(CAW_ACTIONS_ERC1271_ADDRESS, CONTRACT_ABI, wsProvider)
        : null

      // Signature: ActionsProcessed(uint32 indexed networkId, uint32 indexed validatorId, uint16 actionCount, bytes32 batchHash)
      // We don't need the topic args here — we always go to tx calldata for the bytes.
      wsContract.on('ActionsProcessed', async (
        _networkId: number, _validatorId: number, _actionCount: number, _batchHash: string,
        ev: ContractEventPayload,
      ) => {
        console.log("[RawEventsGatherer] Raw event received via WebSocket", ev)
        try {
          const packedResult = await fetchPackedActionsFromTx(httpProvider, ev.log.transactionHash, ev.log.address, readBatchCommitment(ev.log.data))
          if (packedResult.kind !== 'ok') {
            // WebSocket path has no block-cursor to protect (HTTP polling
            // is the source of truth for lastSyncedBlock), so there's
            // nothing to lose by skipping here beyond this one event --
            // unlike processEvents() above, throwing wouldn't prevent any
            // cursor advancement. If this was a genuine RPC hiccup, the
            // HTTP poller's own fetch of the same tx will still throw and
            // retry correctly.
            if (packedResult.kind === 'fetch_failed') {
              console.warn(`[RawEventsGatherer] WS: could not fetch packedActions calldata for tx ${ev.log.transactionHash} — skipping (HTTP poller will retry if this was an RPC error)`)
            }
            return
          }
          const packedBuf = hexToBytes(packedResult.data)
          const wsActions = unpackActions(packedBuf)

          // Cross-reference ActionRejected logs from the same receipt — see
          // processEvents() for the full rationale. Same no-cursor-to-protect
          // reasoning as the packedActions fetch above: on failure, skip this
          // one WS event rather than throw; the HTTP poller's own fetch of
          // this tx will retry correctly if it was a genuine RPC hiccup.
          const rejectedResult = await fetchRejectedIndices(
            httpProvider as any, ev.log.transactionHash, ev.log.address, ev.log.blockNumber, ev.log.index ?? 0, packedBuf, wsActions, packedResult.call,
          )
          if (rejectedResult.kind !== 'ok') {
            console.warn(`[RawEventsGatherer] WS: could not fetch ActionRejected logs for tx ${ev.log.transactionHash} — skipping (HTTP poller will retry if this was an RPC error)`)
            return
          }
          const wsRejectedSet = rejectedResult.rejected
          const wsKeyBase = rejectedResult.keyBase

          // Build batch, then either bulk-store or fall back to per-row.
          // Same pattern as processEvents() — parentHash chain stays sequential.
          const batch: RawEventInput[] = []
          let wsSkippedCount = 0
          const wsSkippedKeys: string[] = []
          for (let i = 0; i < wsActions.length; i++) {
            const a = wsActions[i]
            // Cross-client ingest — see processEvents() for rationale.
            const action = {
              actionType:      a.actionType,
              senderId:        a.senderId,
              receiverId:      a.receiverId,
              receiverCawonce: a.receiverCawonce,
              networkId:       a.networkId,
              cawonce:         a.cawonce,
              recipients:      a.recipients,
              amounts:         a.amounts,
              text:            decompressEventText(a.text)
            }
            const logIndex = wsKeyBase + i
            // ALWAYS advance the hash chain, rejected included — see
            // processEvents() for why this must mirror on-chain batchHash order.
            lastHash = hashNext(lastHash, action)
            if (wsRejectedSet.has(i)) {
              wsSkippedCount++
              wsSkippedKeys.push(rejectedKey(a.senderId, a.cawonce))
              continue
            }
            batch.push({
              chainId:         config.chainId,
              blockNumber:     ev.log.blockNumber,
              logIndex,
              transactionHash: ev.log.transactionHash,
              parentHash:      lastHash,
              data:            action,
              topics:          [ ...ev.log.topics ] ,
              contractAddress: ev.log.address
            })
          }

          if (wsSkippedCount > 0) {
            console.log(`[RawEventsGatherer] Skipped ${wsSkippedCount} contract-rejected action(s) in tx ${ev.log.transactionHash} (senderId:cawonce = ${wsSkippedKeys.join(', ')})`)
          }

          if (config.rawEventsProvider.storeBatch) {
            await config.rawEventsProvider.storeBatch(batch)
          } else {
            for (const entry of batch) {
              await config.rawEventsProvider.storeEvent(entry)
            }
          }
        } catch (err) {
          console.error("[RawEventsGatherer] FAILED to process raw event from WebSocket", err)
        }
      })

      // Subscribe the ERC-1271 sibling to the same handler when deployed.
      // The handler is identical — fetchPackedActionsFromTx dispatches on
      // the parsed function name, so the correct outer decoder runs regardless
      // of which contract emitted the event.
      if (wsContractERC1271) {
        wsContractERC1271.on('ActionsProcessed', async (
          _networkId: number, _validatorId: number, _actionCount: number, _batchHash: string,
          ev: ContractEventPayload,
        ) => {
          console.log("[RawEventsGatherer] ERC-1271 raw event received via WebSocket", ev)
          try {
            const packedResult = await fetchPackedActionsFromTx(httpProvider, ev.log.transactionHash, ev.log.address, readBatchCommitment(ev.log.data))
            if (packedResult.kind !== 'ok') {
              // Same reasoning as the sibling WS handler above: no
              // block-cursor to protect here, and the HTTP poller's own
              // fetch of this tx will throw+retry if this was a genuine
              // RPC failure.
              if (packedResult.kind === 'fetch_failed') {
                console.warn(`[RawEventsGatherer] WS ERC-1271: could not fetch packedActions calldata for tx ${ev.log.transactionHash} — skipping (HTTP poller will retry if this was an RPC error)`)
              }
              return
            }
            const packedBuf = hexToBytes(packedResult.data)
            const wsActions = unpackActions(packedBuf)

            // Cross-reference ActionRejected logs from the same receipt — see
            // processEvents() for the full rationale. No cursor to protect
            // here either; skip this one event on failure rather than throw.
            const rejectedResult = await fetchRejectedIndices(
              httpProvider as any, ev.log.transactionHash, ev.log.address, ev.log.blockNumber, ev.log.index ?? 0, packedBuf, wsActions, packedResult.call,
            )
            if (rejectedResult.kind !== 'ok') {
              console.warn(`[RawEventsGatherer] WS ERC-1271: could not fetch ActionRejected logs for tx ${ev.log.transactionHash} — skipping (HTTP poller will retry if this was an RPC error)`)
              return
            }
            const wsRejectedSet = rejectedResult.rejected
            const wsKeyBase = rejectedResult.keyBase

            const batch: RawEventInput[] = []
            let wsSkippedCount = 0
            const wsSkippedKeys: string[] = []
            for (let i = 0; i < wsActions.length; i++) {
              const a = wsActions[i]
              const action = {
                actionType:      a.actionType,
                senderId:        a.senderId,
                receiverId:      a.receiverId,
                receiverCawonce: a.receiverCawonce,
                networkId:       a.networkId,
                cawonce:         a.cawonce,
                recipients:      a.recipients,
                amounts:         a.amounts,
                text:            decompressEventText(a.text)
              }
              const logIndex = wsKeyBase + i
              // ALWAYS advance the hash chain, rejected included — see
              // processEvents() for why this must mirror on-chain batchHash order.
              lastHash = hashNext(lastHash, action)
              if (wsRejectedSet.has(i)) {
                wsSkippedCount++
                wsSkippedKeys.push(rejectedKey(a.senderId, a.cawonce))
                continue
              }
              batch.push({
                chainId:         config.chainId,
                blockNumber:     ev.log.blockNumber,
                logIndex,
                transactionHash: ev.log.transactionHash,
                parentHash:      lastHash,
                data:            action,
                topics:          [ ...ev.log.topics ],
                contractAddress: ev.log.address
              })
            }

            if (wsSkippedCount > 0) {
              console.log(`[RawEventsGatherer] Skipped ${wsSkippedCount} contract-rejected action(s) in tx ${ev.log.transactionHash} (senderId:cawonce = ${wsSkippedKeys.join(', ')})`)
            }

            if (config.rawEventsProvider.storeBatch) {
              await config.rawEventsProvider.storeBatch(batch)
            } else {
              for (const entry of batch) {
                await config.rawEventsProvider.storeEvent(entry)
              }
            }
          } catch (err) {
            console.error("[RawEventsGatherer] FAILED to process ERC-1271 raw event from WebSocket", err)
          }
        })
      }

      // Monitor WebSocket connection health.
      // Leading semicolons guard against ASI — without them the parser reads
      // `})` + `(wsProvider...` as a function call on the previous .on() return
      // value, which in ethers v6 is Promise<Contract> (not callable).
      ;(wsProvider.websocket as any).on('close', () => {
        if (!isStopped) {
          scheduleReconnect()
        }
      })

      ;(wsProvider.websocket as any).on('error', (err: any) => {
        // Suppress noisy stack traces for common RPC errors (rate limit, auth)
        const msg = err?.message || String(err)
        if (msg.includes('401') || msg.includes('429') || msg.includes('Too Many')) {
          if (wsConsecutiveErrors === 0) {
            console.warn(`[RawEventsGatherer] WebSocket error: ${msg.includes('401') ? 'Auth failed (401)' : 'Rate limited (429)'} — will retry`)
          }
        } else if (wsConsecutiveErrors === 0) {
          console.error(`[RawEventsGatherer] WebSocket error: ${msg.slice(0, 150)}`)
        }
        wsConsecutiveErrors++
        scheduleReconnect()
      })

      wsConsecutiveErrors = 0
      console.log('[RawEventsGatherer] WebSocket connection established')
    } catch (err: any) {
      const msg = err?.message || String(err)
      if (wsConsecutiveErrors === 0) {
        console.error(`[RawEventsGatherer] Failed to setup WebSocket: ${msg.slice(0, 150)}`)
      }
      wsConsecutiveErrors++
      scheduleReconnect()
    }
  }

  let wsConsecutiveErrors = 0

  function scheduleReconnect() {
    if (isReconnecting || isStopped) return
    isReconnecting = true

    // Clean up old connection
    if (wsContract) {
      try { wsContract.removeAllListeners() } catch {}
    }
    if (wsProvider) {
      try {
        const ws = (wsProvider as any).websocket || (wsProvider as any)._websocket
        if (ws && (ws.readyState === 0 /* CONNECTING */ || ws.readyState === 3 /* CLOSED */)) {
          // Don't call destroy if the WebSocket never connected or is already closed —
          // ethers' destroy() calls ws.close() which throws "WebSocket was closed before
          // the connection was established" as an uncaught exception.
          wsProvider = null
        } else {
          (wsProvider as any).destroy?.()
        }
      } catch {}
    }
    wsProvider = null
    wsContract = null

    // Back off more aggressively after repeated failures
    const delay = Math.min(5000 * Math.pow(1.5, Math.min(wsConsecutiveErrors, 8)), 60000)
    if (wsConsecutiveErrors > 0 && wsConsecutiveErrors % 10 === 0) {
      console.log(`[RawEventsGatherer] WebSocket reconnect attempt ${wsConsecutiveErrors}, next retry in ${Math.round(delay / 1000)}s`)
    }

    setTimeout(async () => {
      isReconnecting = false
      if (!isStopped) {
        await waitForRateLimit()
        await setupWebSocket()
      }
    }, delay)
  }

  // WebSocket is DISABLED by default. Infura (and most public RPCs) rate-limit
  // `eth_subscribe` on a per-connection-attempt basis — when reconnects storm,
  // every attempt 429s and throws unhandled rejections. The per-second burst
  // from 3-5 near-simultaneous subscribe retries is the single biggest source
  // of rate-limit pressure in this stack. HTTP polling is deterministic,
  // bounded, and uses a quota we already have plenty of. Flip ENABLE_RAW_EVENTS_WS=1
  // to re-enable if you ever need sub-5s event latency.
  if (process.env.ENABLE_RAW_EVENTS_WS === '1') {
    await setupWebSocket()
  } else {
    console.log('[RawEventsGatherer] WebSocket disabled — HTTP polling only (set ENABLE_RAW_EVENTS_WS=1 to re-enable)')
  }

  // Track last synced block for polling - start from the latest processed event
  let lastSyncedBlock = past.length > 0 ? past[past.length - 1].blockNumber : startBlock
  // Seed indexer-health snapshot with the post-historical-sync watermark so
  // the validator's lag check sees a real value on cold start, not 0.
  recordIndexerProgress(config.chainId, lastSyncedBlock)

  // Cap each poll's range so a service waking up far behind can't request
  // millions of logs in one call. Shares the L2_LOG_CHUNK_BLOCKS knob so a
  // capped-RPC operator bounds both the historical chunk and the per-poll
  // range with one setting.
  const MAX_POLL_BLOCKS = L2_LOG_CHUNK_BLOCKS
  // Poll to one block below the head rather than to the head itself.
  //
  // getBlockNumber and getLogs are separate calls, and with a
  // FallbackProvider (quorum 1, first success wins) they can be answered by
  // different upstreams. Measured on Base Sepolia across two providers:
  // heads differ by one block about 17% of the time, never more, always in
  // the same direction. When the higher one answers getBlockNumber and the
  // lower one serves the getLogs, the range overshoots and the provider
  // rejects it with -32602 "block range extends beyond current head block".
  //
  // Nothing is lost when that happens — lastSyncedBlock doesn't advance and
  // the next tick re-requests the same range — but it puts a recoverable
  // error in the log at the same severity as a real one. This margin
  // removes that class at the skew this codebase can currently observe; a
  // wider skew would still overshoot, and the underlying issue is mixing
  // heads from providers that don't agree.
  // Default 1. Operators whose upstreams drift further apart can raise it;
  // 0 restores the previous behaviour of polling to the head itself.
  const envHeadMargin = Number(process.env.RAW_EVENTS_HEAD_MARGIN)
  const HEAD_MARGIN_BLOCKS =
    Number.isFinite(envHeadMargin) && envHeadMargin >= 0 ? envHeadMargin : 1
  // 30s default — actions are already shown in the feed optimistically as
  // soon as the user signs (PostForm's optimistic insert path), so the
  // indexer only sets the SUCCESS status flag a beat later. Stretching
  // from 15s → 30s halves eth_getLogs hits with imperceptible UX impact:
  // the only visible difference is a confirmed badge appearing a few
  // seconds later. Ops who need tighter timing override via
  // RAW_EVENTS_POLL_MS.
  const POLL_INTERVAL_MS = getRawEventsPollIntervalMs()

  // setTimeout chain (NOT setInterval) so slow polls don't pile up. With
  // setInterval, a 20s-slow iteration during a rate-limit window would let
  // 4 parallel polls fire on top of each other, each making fresh RPC calls
  // and compounding the throttle pressure.
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleNextPoll = () => {
    if (isStopped) return
    pollTimer = setTimeout(poll, POLL_INTERVAL_MS)
  }
  async function poll() {
    if (isStopped) return
    try {
      const currentBlock = await httpProvider.getBlockNumber()
      const range = computePollRange(currentBlock, lastSyncedBlock, HEAD_MARGIN_BLOCKS, MAX_POLL_BLOCKS)
      if (range) {
        const { head, toBlock } = range
        if (toBlock < head) {
          console.log(`[RawEventsGatherer] Catching up: polling ${lastSyncedBlock + 1}..${toBlock} (behind by ${currentBlock - toBlock} blocks)`)
        } else {
          console.log(`[RawEventsGatherer] Polling for events ${lastSyncedBlock + 1}..${toBlock}`)
        }
        const sigEvents = await httpContract.queryFilter(
          httpContract.filters.ActionsProcessed(config.networkId),
          lastSyncedBlock + 1,
          toBlock
        ) as unknown as Log[]

        // Also poll the ERC-1271 sibling when deployed.
        const erc1271Events: Log[] = httpContractERC1271
          ? (await httpContractERC1271.queryFilter(
              httpContractERC1271.filters.ActionsProcessed(config.networkId),
              lastSyncedBlock + 1,
              toBlock
            ) as unknown as Log[])
          : []

        // Merge and sort by (blockNumber, logIndex) to preserve canonical order.
        const events: Log[] = [...sigEvents, ...erc1271Events].sort((a, b) =>
          (a as any).blockNumber !== (b as any).blockNumber
            ? (a as any).blockNumber - (b as any).blockNumber
            : ((a as any).index ?? (a as any).logIndex ?? 0) - ((b as any).index ?? (b as any).logIndex ?? 0)
        )

        if (events.length > 0) {
          // Span scope is "actually processing fetched events" — the
          // getBlockNumber + queryFilter calls above are auto-instrumented
          // by the http instrumentation, so they show up regardless.
          await span('rawevents.process', {
            'events.count': events.length,
            'block.from': lastSyncedBlock + 1,
            'block.to': toBlock,
          }, () => processEvents(events, httpContract))
          console.log(`[RawEventsGatherer] Polled ${events.length} event(s)`)
        }
        lastSyncedBlock = toBlock
      }
      // Always publish the current high-water mark — even on a quiet poll
      // (no new events, toBlock equals head), the indexer is up
      // to that block and that's the freshness signal the validator needs.
      recordIndexerProgress(config.chainId, lastSyncedBlock)
      config.onTick?.()
    } catch (err) {
      console.error('[RawEventsGatherer] Polling error:', err)
      // Don't update lastSyncedBlock on error, will retry on next schedule
      config.onStall?.(String((err as any)?.error?.message || (err as any)?.shortMessage || (err instanceof Error ? err.message : 'poll failed')).slice(0, 60))
    } finally {
      scheduleNextPoll()
    }
  }
  poll() // kick off the first iteration immediately

  return {
    stop() {
      isStopped = true
      if (pollTimer) clearTimeout(pollTimer)
      if (wsContract) {
        try { wsContract.removeAllListeners() } catch {}
      }
      if (wsProvider) {
        try { (wsProvider as any).destroy?.() } catch {}
      }
    }
  }
}

