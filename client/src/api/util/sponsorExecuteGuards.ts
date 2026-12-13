import type { Request } from 'express'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'

/**
 * Maximum hex-encoded calldata length for each call in /execute and
 * /execute-estimate: '0x' + 32 KB (65,536 hex chars) = 65,538 chars.
 */
export const MAX_EXECUTE_CALL_DATA_HEX_CHARS = 65_538

export const callDataHexSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]*$/)
  .refine((s) => s.length % 2 === 0, 'data must have even hex length')
  .refine((s) => s.length <= MAX_EXECUTE_CALL_DATA_HEX_CHARS, 'data exceeds 32 KB limit')

export interface ExecuteFeeFloorInput {
  gasEstimate: bigint
  minFeeEthWei: bigint
  minFeeCawWei: bigint
  forwardedTotalValue: bigint
  dustFloorGas: bigint
}

export interface ExecuteFeeFloors {
  dustGasWei: bigint
  floorEthWei: bigint
  floorCawWei: bigint
}

/**
 * Compute dust-floored minimum ETH and CAW fees for POST /api/sponsor/execute.
 *
 * When gasEstimate < dustFloorGas, only the gas component is raised to the
 * dust floor — forwardedTotalValue is NOT double-scaled when deriving
 * floorCawWei (ceiling division preserves no-underpayment rounding).
 */
export function computeExecuteFeeFloors(opts: ExecuteFeeFloorInput): ExecuteFeeFloors {
  const { gasEstimate, minFeeEthWei, minFeeCawWei, forwardedTotalValue, dustFloorGas } = opts
  const dustGasWei = dustFloorGas * (gasEstimate > 0n ? minFeeEthWei / gasEstimate : 0n)
  const floorEthWei = minFeeEthWei > dustGasWei ? minFeeEthWei : dustGasWei

  const fwd = forwardedTotalValue > 0n ? forwardedTotalValue : 0n
  const minEthTotalWei = minFeeEthWei + fwd
  const floorEthTotalWei = floorEthWei + fwd

  let floorCawWei = minFeeCawWei
  if (floorEthTotalWei > minEthTotalWei && minEthTotalWei > 0n && minFeeCawWei > 0n) {
    floorCawWei = (minFeeCawWei * floorEthTotalWei + minEthTotalWei - 1n) / minEthTotalWei
  }

  return { dustGasWei, floorEthWei, floorCawWei }
}

export const EXECUTE_ESTIMATE_WINDOW_MS = 60_000
export const EXECUTE_ESTIMATE_MAX_PER_WINDOW = 30

export function createExecuteEstimateLimiter(opts?: {
  windowMs?: number
  max?: number
  keyGenerator?: (req: Request) => string
}) {
  return rateLimit({
    windowMs: opts?.windowMs ?? EXECUTE_ESTIMATE_WINDOW_MS,
    max: opts?.max ?? EXECUTE_ESTIMATE_MAX_PER_WINDOW,
    standardHeaders: true,
    legacyHeaders: false,
    ...(opts?.keyGenerator ? { keyGenerator: opts.keyGenerator } : {}),
    handler: (_req, res) => {
      res.status(429).json({
        error: 'RATE_LIMITED',
        detail: 'Too many estimate requests. Try again in a minute.',
      })
    },
  })
}
