/**
 * Normalize an on-chain uint256 wei value into an exact base-10 string
 * suitable for Prisma Decimal(78, 0) / TEXT storage without signed BIGINT overflow.
 */
export function formatWeiAmount(
  raw: { toString(): string } | bigint | string | null | undefined,
): string {
  return BigInt(raw?.toString() || '0').toString()
}

/**
 * Sum payout amounts stored as Prisma.Decimal (using toFixed(0) to avoid
 * exponential notation above 1e21), string, or bigint into an exact BigInt.
 */
export function sumPayoutAmounts(
  rows: ReadonlyArray<{ amount: { toFixed(dp: number): string } | string | bigint }>,
): bigint {
  let total = 0n
  for (const row of rows) {
    const val = row.amount
    if (typeof val === 'bigint') {
      total += val
    } else if (typeof val === 'string') {
      total += BigInt(val)
    } else {
      total += BigInt(val.toFixed(0))
    }
  }
  return total
}
