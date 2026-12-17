// services/RawEventsGatherer/rejectedActions.ts
//
// Decide WHICH actions of a safeProcessActions batch the contract rejected.
//
// safeProcessActions emits one ActionRejected(senderId, cawonce, reason) per
// action of every sig group that failed (all-or-nothing per group), in group
// order. The event carries no position, so matching it back to the batch by
// (senderId, cawonce) alone is ambiguous when the same pair appears more than
// once in one batch: one copy can fail while another copy applies on chain.
// Dropping every copy would lose an action that really happened (and its
// spend), which desyncs every indexer from the chain.
//
// This module matches rejections to sig GROUPS by position instead:
//   - group sizes come from the tx's own `sigs` calldata (2-byte count, then
//     67-byte entries whose first 2 bytes are the group size);
//   - the rejection logs, in log order, must be the concatenation of the
//     rejected groups' (senderId, cawonce) sequences, each run with one reason;
//   - a group that applied burns its cawonces, so no later group with one of
//     them can apply, and such a later group can only fail with CawonceUsed
//     or at the signature stage.
// Where the logs alone allow two answers (duplicate pairs only), a caller-
// supplied check says whether a group's signature is acceptable at all.

import { Interface, getBytes } from 'ethers'

export type Rejection = { senderId: number; cawonce: number; reason: string }

export type RejectionResolution =
  | { kind: 'ok'; rejected: Set<number> }
  | { kind: 'unresolved'; detail: string }

const ERRORS_IFACE = new Interface([
  'error CawonceUsed()',
  'error InvalidSig()',
  'error BatchSigInvalid()',
  'error SessionExpired()',
  'error OutOfScope()',
  'error MixedSenders()',
  'error MixedNetworks()',
  'error NonContiguousCawonces()',
  'error WrongProfileForSession()',
])

const selectorOf = (name: string) => ERRORS_IFACE.getError(name)!.selector.toLowerCase()

export const CAWONCE_USED_SELECTOR = selectorOf('CawonceUsed')

// Reverts raised before CawActions applies any action of a group: signature
// recovery, session checks and the group-shape checks. A group that fails
// with one of these never reached the cawonce check.
const AUTH_STAGE_SELECTORS = new Set([
  'InvalidSig', 'BatchSigInvalid', 'SessionExpired', 'OutOfScope',
  'MixedSenders', 'MixedNetworks', 'NonContiguousCawonces', 'WrongProfileForSession',
].map(selectorOf))

const ERROR_STRING_IFACE = new Interface(['function Error(string)'])
const ERROR_STRING_SELECTOR = '0x08c379a0'

/** True when `reason` (revert data) is an authentication/group-shape failure. */
export function isAuthStageReason(reason: string): boolean {
  const r = (reason || '').toLowerCase()
  if (r.length < 10) return false
  const sel = r.slice(0, 10)
  if (AUTH_STAGE_SELECTORS.has(sel)) return true
  if (sel === ERROR_STRING_SELECTOR) {
    try {
      const [msg] = ERROR_STRING_IFACE.decodeFunctionData('Error', r)
      return msg === 'Session expired'
    } catch { return false }
  }
  return false
}

export function isCawonceUsedReason(reason: string): boolean {
  return (reason || '').toLowerCase().startsWith(CAWONCE_USED_SELECTOR)
}

/** Group sizes from safeProcessActions' `sigs`, or null if malformed. */
export function parseSigGroupSizes(sigsHex: string): number[] | null {
  let b: Uint8Array
  try { b = getBytes(sigsHex) } catch { return null }
  if (b.length < 2) return null
  const n = (b[0] << 8) | b[1]
  if (n === 0 || b.length < 2 + n * 67) return null
  const sizes: number[] = []
  for (let g = 0; g < n; g++) {
    const o = 2 + g * 67
    const size = (b[o] << 8) | b[o + 1]
    if (size === 0) return null
    sizes.push(size)
  }
  return sizes
}

/** The 67-byte sig entry of group `g` (size, v, r, s). */
export function sigGroupEntry(sigsHex: string, g: number): Uint8Array {
  const b = getBytes(sigsHex)
  const o = 2 + g * 67
  return b.slice(o, o + 67)
}

const keyOf = (senderId: number | bigint, cawonce: number | bigint) => `${senderId}:${cawonce}`

/**
 * Indices (into the batch) of the actions the contract rejected.
 *
 * `passesAuth(g)` reports whether group g's signature/session/shape checks
 * pass; it is only consulted when a batch repeats a (senderId, cawonce) pair
 * and the logs fit more than one answer. It may throw (e.g. RPC failure);
 * the error propagates so the caller can retry.
 */
export async function resolveRejectedActions(args: {
  actions: ReadonlyArray<{ senderId: number; cawonce: number }>
  groupSizes: ReadonlyArray<number> | null
  rejections: ReadonlyArray<Rejection>
  passesAuth: (group: number) => Promise<boolean>
  maxSteps?: number
}): Promise<RejectionResolution> {
  const { actions, groupSizes, rejections } = args
  const rejected = new Set<number>()
  if (rejections.length === 0) return { kind: 'ok', rejected }

  const keys = actions.map(a => keyOf(a.senderId, a.cawonce))
  const rejKeys = rejections.map(r => keyOf(r.senderId, r.cawonce))

  // Fast path: every pair is unique in the batch, so a pair names exactly
  // one action. This is every batch an honest validator builds.
  if (new Set(keys).size === keys.length) {
    const rk = new Set(rejKeys)
    keys.forEach((k, i) => { if (rk.has(k)) rejected.add(i) })
    return { kind: 'ok', rejected }
  }

  if (!groupSizes) return { kind: 'unresolved', detail: 'sig groups unreadable' }
  const total = groupSizes.reduce((s, n) => s + n, 0)
  if (total !== keys.length) return { kind: 'unresolved', detail: 'sig groups do not cover the batch' }

  const starts: number[] = []
  { let s = 0; for (const n of groupSizes) { starts.push(s); s += n } }

  const authCache = new Map<number, boolean>()
  const auth = async (g: number) => {
    const hit = authCache.get(g)
    if (hit !== undefined) return hit
    const v = await args.passesAuth(g)
    authCache.set(g, v)
    return v
  }

  let steps = 0
  const maxSteps = args.maxSteps ?? 20_000

  const solve = async (
    g: number, p: number, txUsed: Set<string>, preUsed: Set<string>, out: number[],
  ): Promise<number[] | null> => {
    if (++steps > maxSteps) throw new StepLimit()
    if (g === groupSizes.length) return p === rejections.length ? out : null

    const n = groupSizes[g]
    const gkeys = keys.slice(starts[g], starts[g] + n)

    let runMatches = p + n <= rejections.length
    for (let j = 0; runMatches && j < n; j++) {
      if (rejKeys[p + j] !== gkeys[j]) runMatches = false
      else if (rejections[p + j].reason.toLowerCase() !== rejections[p].reason.toLowerCase()) runMatches = false
    }
    const keysFree = gkeys.every(k => !txUsed.has(k) && !preUsed.has(k))

    // Option 1: the group applied.
    const trySucceed = async () => {
      if (!keysFree) return null
      // Only an ambiguous group needs the auth check; a group the logs
      // can't explain as rejected must have applied.
      if (runMatches && !(await auth(g))) return null
      const used = new Set(txUsed); gkeys.forEach(k => used.add(k))
      return solve(g + 1, p, used, preUsed, out)
    }

    // Option 2: the group was rejected with the run's reason.
    const tryReject = async () => {
      if (!runMatches) return null
      const reason = rejections[p].reason
      const anyUsedInTx = gkeys.some(k => txUsed.has(k))
      let pre = preUsed
      if (isCawonceUsedReason(reason)) {
        // Burned before this tx: no copy of these pairs can apply here.
        if (!anyUsedInTx) { pre = new Set(preUsed); gkeys.forEach(k => pre.add(k)) }
      } else if (anyUsedInTx && !isAuthStageReason(reason)) {
        // A pair an earlier group burned fails CawonceUsed as soon as the
        // group passes authentication, so any other post-auth reason means
        // this group is not the one the run belongs to.
        return null
      }
      return solve(g + 1, p + n, txUsed, pre, [...out, g])
    }

    return (await trySucceed()) ?? (await tryReject())
  }

  let groups: number[] | null
  try {
    groups = await solve(0, 0, new Set(), new Set(), [])
  } catch (err) {
    if (err instanceof StepLimit) return { kind: 'unresolved', detail: 'search limit reached' }
    throw err
  }
  if (!groups) return { kind: 'unresolved', detail: 'logs do not fit the batch' }
  for (const g of groups) {
    for (let i = 0; i < groupSizes[g]; i++) rejected.add(starts[g] + i)
  }
  return { kind: 'ok', rejected }
}

class StepLimit extends Error {}
