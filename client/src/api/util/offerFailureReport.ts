import rateLimit from 'express-rate-limit'

export const OFFER_FAILURE_JSON_LIMIT = '16kb'
export const OFFER_FAILURE_MAX_ERROR_CHARS = 2000

export type OfferFailureStage = 'accept' | 'approve' | 'cancel'

export const OFFER_FAILURE_STAGES = new Set<OfferFailureStage>(['accept', 'approve', 'cancel'] as const)

export type OfferFailureValidationResult =
  | {
      ok: true
      offerId: string
      stage: OfferFailureStage
      errorMessage: string
      description: string
    }
  | { ok: false; error: string }

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return false
  const proto = Object.getPrototypeOf(val)
  return proto === Object.prototype || proto === null
}

/**
 * Validate and sanitize the unauthenticated POST /api/marketplace/offers/report-failure
 * payload before writing to BugReport or logging.
 */
export function validateOfferFailureReport(body: unknown): OfferFailureValidationResult {
  if (!isPlainObject(body)) {
    return { ok: false, error: 'Invalid request body' }
  }

  const rawOfferId = body.offerId
  let offerId: string
  if (typeof rawOfferId === 'number') {
    if (!Number.isSafeInteger(rawOfferId) || rawOfferId < 0) {
      return { ok: false, error: 'Invalid offerId' }
    }
    offerId = String(rawOfferId)
  } else if (typeof rawOfferId === 'string') {
    if (!/^\d{1,18}$/.test(rawOfferId)) {
      return { ok: false, error: 'Invalid offerId' }
    }
    offerId = rawOfferId
  } else {
    return { ok: false, error: 'Invalid offerId' }
  }

  const rawStage = body.stage
  if (typeof rawStage !== 'string' || !OFFER_FAILURE_STAGES.has(rawStage as OfferFailureStage)) {
    return { ok: false, error: 'Invalid stage' }
  }
  const stage = rawStage as OfferFailureStage

  const rawError = body.error
  let errorMessage: string
  if (rawError === undefined || rawError === null) {
    errorMessage = 'unknown'
  } else if (typeof rawError === 'string') {
    const cleaned = rawError.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim()
    errorMessage = cleaned.length === 0 ? 'unknown' : cleaned.slice(0, OFFER_FAILURE_MAX_ERROR_CHARS)
  } else {
    return { ok: false, error: 'error must be a string' }
  }

  const description = `Offer ${offerId} failed at stage "${stage}": ${errorMessage}`
  return { ok: true, offerId, stage, errorMessage, description }
}

export function createOfferFailureReportLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, try again later' },
  })
}
