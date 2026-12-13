/**
 * Maximum compressed byte length of Action.text enforced on-chain by
 * CawActions.sol (420 bytes).
 */
export const MAX_ACTION_TEXT_BYTES = 420

export type ActionTextValidationResult =
  | { ok: true; byteLength: number }
  | { ok: false; error: string }

/**
 * Validate a hex-encoded compressed Action.text field before signature
 * verification, packing, or smltxt decompression.
 */
export function validateActionTextHex(textField: unknown): ActionTextValidationResult {
  if (textField === undefined || textField === null || textField === '' || textField === '0x' || textField === '0X') {
    return { ok: true, byteLength: 0 }
  }
  if (typeof textField !== 'string') {
    return { ok: false, error: 'Invalid text field: expected hex string' }
  }

  const hex =
    textField.startsWith('0x') || textField.startsWith('0X')
      ? textField.slice(2)
      : textField

  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    return { ok: false, error: 'Invalid text hex encoding' }
  }

  const byteLength = hex.length / 2
  if (byteLength > MAX_ACTION_TEXT_BYTES) {
    return {
      ok: false,
      error: `Action text exceeds maximum compressed size (${byteLength} > ${MAX_ACTION_TEXT_BYTES} bytes)`,
    }
  }

  return { ok: true, byteLength }
}
