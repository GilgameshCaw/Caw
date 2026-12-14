// src/api/routes/stripeWebhookGuard.ts
//
// Pure fulfillment guard for Stripe Checkout webhooks.
// Ensures only checkout.session.completed and checkout.session.async_payment_succeeded
// events with payment_status === 'paid' proceed to DB recording and minting.

export const FULFILLABLE_CHECKOUT_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
])

export interface StripeCheckoutSessionLike {
  id?: string
  payment_status?: string | null
  metadata?: Record<string, string> | null
  amount_total?: number | null
}

export type StripeCheckoutFulfillmentDecision =
  | { shouldFulfill: false; reason: 'ignored_event' }
  | {
      shouldFulfill: false
      reason: 'payment_not_paid'
      paymentStatus: string | null
      sessionId: string | null
    }
  | {
      shouldFulfill: true
      session: StripeCheckoutSessionLike
    }

export function evaluateStripeCheckoutFulfillment(event: {
  type: string
  data: { object: unknown }
}): StripeCheckoutFulfillmentDecision {
  if (!FULFILLABLE_CHECKOUT_EVENTS.has(event.type)) {
    return { shouldFulfill: false, reason: 'ignored_event' }
  }

  const session = (event.data?.object ?? null) as StripeCheckoutSessionLike | null
  if (!session || session.payment_status !== 'paid') {
    return {
      shouldFulfill: false,
      reason: 'payment_not_paid',
      paymentStatus: session?.payment_status ?? null,
      sessionId: session?.id ?? null,
    }
  }

  return { shouldFulfill: true, session }
}
