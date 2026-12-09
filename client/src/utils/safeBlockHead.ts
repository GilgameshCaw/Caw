export const DEFAULT_L1_CONFIRMATIONS = 2
export const DEFAULT_L2_CONFIRMATIONS = 1

export interface SafePollRange {
  safeHead: number
  fromBlock: number
  toBlock: number
  behind: boolean
}

export function parseConfirmations(raw: string | undefined, fallback: number): number {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return fallback
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed < 0) {
    return fallback
  }
  return parsed
}

export function getL1Confirmations(env: NodeJS.ProcessEnv = process.env): number {
  return parseConfirmations(env.L1_CONFIRMATIONS, DEFAULT_L1_CONFIRMATIONS)
}

export function getL2Confirmations(env: NodeJS.ProcessEnv = process.env): number {
  return parseConfirmations(env.L2_CONFIRMATIONS, DEFAULT_L2_CONFIRMATIONS)
}

export function computeSafeHead(currentBlock: number, confirmations: number): number {
  return Math.max(0, currentBlock - Math.max(0, Math.floor(confirmations)))
}

export function computeSafePollRange(
  currentBlock: number,
  lastBlock: number,
  confirmations: number,
  maxBlocksPerPoll: number,
): SafePollRange | null {
  const safeHead = computeSafeHead(currentBlock, confirmations)
  if (safeHead <= lastBlock) return null
  const fromBlock = lastBlock + 1
  const toBlock = Math.min(safeHead, fromBlock + maxBlocksPerPoll - 1)
  const behind = toBlock < safeHead
  return { safeHead, fromBlock, toBlock, behind }
}
