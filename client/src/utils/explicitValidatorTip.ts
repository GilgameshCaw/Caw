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
