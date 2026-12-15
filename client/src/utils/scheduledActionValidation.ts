// client/src/utils/scheduledActionValidation.ts

/** PostgreSQL INT4 upper bound (used by User.tokenId, Caw.cawonce, ScheduledCaw.cawonce). */
export const MAX_INT4 = 2_147_483_647

/** Solidity uint32 upper bound (action fields packed as uint32 in CawActions.sol). */
export const MAX_UINT32 = 4_294_967_295

/** Solidity uint64 upper bound (CawActions.sol stores amounts as uint64[]). */
export const MAX_UINT64 = 18_446_744_073_709_551_615n

const UNSIGNED_INT_RE = /^[0-9]+$/

/**
 * Returns true iff `val` is a base-10 non-negative integer string within uint64 range
 * (`0 <= BigInt(val) <= 2^64 - 1`). Rejects decimals ("1.5"), scientific notation
 * ("1e20"), negatives ("-1"), "Infinity", "NaN", empty strings, and >= 2^64.
 */
export function isValidUint64AmountString(val: unknown): val is string {
  if (typeof val !== 'string' || !UNSIGNED_INT_RE.test(val)) {
    return false
  }
  try {
    const parsed = BigInt(val)
    return parsed >= 0n && parsed <= MAX_UINT64
  } catch {
    return false
  }
}

export interface InvalidAmountFinding {
  index: number
  value: unknown
  reason: string
}

/**
 * Inspects an action's `amounts` field and returns the first invalid entry, or `null`
 * if valid (an array where every element satisfies `isValidUint64AmountString`).
 * Rejects non-arrays including `undefined` and `null` so `a.amounts.map(...)` in
 * `ValidatorService` can never throw a TypeError and roll back an entire batch.
 */
export function findInvalidAmountEntry(amounts: unknown): InvalidAmountFinding | null {
  if (!Array.isArray(amounts)) {
    return { index: -1, value: amounts, reason: 'amounts must be an array of uint64 strings' }
  }
  for (let i = 0; i < amounts.length; i++) {
    const amt = amounts[i]
    if (typeof amt !== 'string' || !UNSIGNED_INT_RE.test(amt)) {
      return {
        index: i,
        value: amt,
        reason: `amounts[${i}] must be a non-negative base-10 integer string (got ${JSON.stringify(amt)})`,
      }
    }
    const parsed = BigInt(amt)
    if (parsed > MAX_UINT64) {
      return {
        index: i,
        value: amt,
        reason: `amounts[${i}] exceeds uint64 max (${MAX_UINT64.toString()})`,
      }
    }
  }
  return null
}

export type ScheduledActionValidationResult =
  | { ok: true; senderId: number; cawonce: number }
  | { ok: false; kind: 'sender_mismatch' | 'invalid_payload'; error: string }

/**
 * Validates `signedAction` for scheduled posts (both POST /api/scheduled and
 * ScheduledPostProcessor). Enforces senderId == expectedUserId, INT4 bounds on
 * senderId/cawonce, and uint64 string bounds on amounts[].
 */
export function validateScheduledSignedAction(
  signedAction: any,
  expectedUserId: number,
): ScheduledActionValidationResult {
  if (!signedAction || typeof signedAction !== 'object') {
    return { ok: false, kind: 'invalid_payload', error: 'Signed action data is required' }
  }
  if (!signedAction.signature || typeof signedAction.signature !== 'string') {
    return { ok: false, kind: 'invalid_payload', error: 'Signed action signature is required' }
  }
  const data = signedAction.data
  if (!data || typeof data !== 'object') {
    return { ok: false, kind: 'invalid_payload', error: 'Signed action data payload is required' }
  }

  const senderId = data.senderId
  if (typeof senderId !== 'number' || !Number.isInteger(senderId) || senderId < 1 || senderId > MAX_INT4) {
    return { ok: false, kind: 'invalid_payload', error: 'Signed action senderId must be a positive 32-bit integer' }
  }
  if (senderId !== expectedUserId) {
    return {
      ok: false,
      kind: 'sender_mismatch',
      error: `Signed action senderId (${senderId}) does not match authenticated user (${expectedUserId})`,
    }
  }

  const cawonce = data.cawonce
  if (typeof cawonce !== 'number' || !Number.isInteger(cawonce) || cawonce < 0 || cawonce > MAX_INT4) {
    return { ok: false, kind: 'invalid_payload', error: 'Signed action cawonce must be a non-negative 32-bit integer' }
  }

  if (data.actionType !== undefined) {
    if (typeof data.actionType !== 'number' || !Number.isInteger(data.actionType) || data.actionType < 0 || data.actionType > 255) {
      return { ok: false, kind: 'invalid_payload', error: 'Signed action actionType must be an integer in 0..255' }
    }
  }
  if (data.networkId !== undefined) {
    if (typeof data.networkId !== 'number' || !Number.isInteger(data.networkId) || data.networkId < 0 || data.networkId > MAX_UINT32) {
      return { ok: false, kind: 'invalid_payload', error: `Signed action networkId must be an integer in 0..${MAX_UINT32}` }
    }
  }
  if (data.receiverId !== undefined) {
    if (typeof data.receiverId !== 'number' || !Number.isInteger(data.receiverId) || data.receiverId < 0 || data.receiverId > MAX_UINT32) {
      return { ok: false, kind: 'invalid_payload', error: `Signed action receiverId must be an integer in 0..${MAX_UINT32}` }
    }
  }
  if (data.receiverCawonce !== undefined) {
    if (typeof data.receiverCawonce !== 'number' || !Number.isInteger(data.receiverCawonce) || data.receiverCawonce < 0 || data.receiverCawonce > MAX_UINT32) {
      return { ok: false, kind: 'invalid_payload', error: `Signed action receiverCawonce must be an integer in 0..${MAX_UINT32}` }
    }
  }
  if (data.recipients !== undefined) {
    if (!Array.isArray(data.recipients)) {
      return { ok: false, kind: 'invalid_payload', error: 'Signed action recipients must be an array of uint32 integers' }
    }
    for (let i = 0; i < data.recipients.length; i++) {
      const r = data.recipients[i]
      if (typeof r !== 'number' || !Number.isInteger(r) || r < 0 || r > MAX_UINT32) {
        return { ok: false, kind: 'invalid_payload', error: `Signed action recipients[${i}] must be an integer in 0..${MAX_UINT32}` }
      }
    }
  }

  const badAmount = findInvalidAmountEntry(data.amounts)
  if (badAmount) {
    return { ok: false, kind: 'invalid_payload', error: `Invalid signed action ${badAmount.reason}` }
  }

  return { ok: true, senderId, cawonce }
}

/**
 * Separates TxQueue entries with malformed or out-of-range uint64 `amounts` from
 * valid entries and quarantines each invalid entry via `onQuarantine` so a single
 * poisoned row cannot trigger `BigInt()` / `packActions` throws that roll an
 * entire batch back to `'pending'`.
 */
export async function quarantineInvalidAmountEntries<T extends { id: number; payload: any }>(
  entries: T[],
  onQuarantine: (entry: T, reason: string, action: any) => Promise<void>,
): Promise<{ cleanEntries: T[]; quarantinedIds: number[] }> {
  const cleanEntries: T[] = []
  const quarantinedIds: number[] = []
  for (const entry of entries) {
    const action = (entry.payload as any)?.data
    // Preserve backward compatibility with legacy TxQueue rows that omit `amounts`
    // (ValidatorService normalizes `undefined` to `[]`). Quarantine only when
    // `amounts` is present and either non-array or contains an invalid uint64 entry.
    if (action?.amounts === undefined) {
      cleanEntries.push(entry)
      continue
    }
    const invalid = findInvalidAmountEntry(action.amounts)
    if (invalid) {
      const reason = `Invalid action ${invalid.reason}`
      await onQuarantine(entry, reason, action)
      quarantinedIds.push(entry.id)
      continue
    }
    cleanEntries.push(entry)
  }
  return { cleanEntries, quarantinedIds }
}
