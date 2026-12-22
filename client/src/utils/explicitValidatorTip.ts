// The validator tip an action pays explicitly, read the way CawActions does.
//
// CawActions._distributeAmountsMem accepts two amounts[] shapes:
//   amounts.length == recipients.length        → no explicit tip; every
//                                                amount goes to a recipient
//   amounts.length == recipients.length + 1    → the last amount is the tip
// Reading "the last amount" unconditionally counts a recipient transfer as
// a tip in the first shape, which the validator is never paid.

export function explicitValidatorTip(action: { recipients?: unknown; amounts?: unknown }): bigint | null {
  const amounts = Array.isArray(action.amounts) ? action.amounts : []
  const recipients = Array.isArray(action.recipients) ? action.recipients : []
  if (amounts.length === 0 || amounts.length !== recipients.length + 1) return null
  try {
    return BigInt((amounts[amounts.length - 1] as any) || '0')
  } catch {
    return 0n
  }
}

// The part of an action's recipient transfers that the contract credits to
// the processing validator's own profile: amounts[i] where recipients[i] is
// validatorId. _distributeAmountsMem credits every recipient from index 0,
// except for WITHDRAW, where recipients[0] / amounts[0] is the withdrawal
// itself and crediting starts at index 1.
//
// This is how a payment addressed to the validator's profile reaches it, for
// example the wallet-signed sponsor-invite purchase (recipients:
// [validatorTokenId], amounts: [tip], no tip slot). It is income for this
// validator just like a tip, so the admission, priority and batch checks
// count it.
export function recipientPaymentToValidator(
  action: { actionType?: unknown; recipients?: unknown; amounts?: unknown },
  validatorId: number | null | undefined,
): bigint {
  if (validatorId === null || validatorId === undefined) return 0n
  const amounts = Array.isArray(action.amounts) ? action.amounts : []
  const recipients = Array.isArray(action.recipients) ? action.recipients : []
  const t = action.actionType
  const isWithdraw = t === 6 || t === '6' || (typeof t === 'string' && t.toUpperCase() === 'WITHDRAW')
  let total = 0n
  for (let i = isWithdraw ? 1 : 0; i < recipients.length && i < amounts.length; i++) {
    if (Number(recipients[i]) !== validatorId) continue
    try {
      total += BigInt((amounts[i] as any) || '0')
    } catch {
      // Malformed amount: contributes nothing.
    }
  }
  return total
}
