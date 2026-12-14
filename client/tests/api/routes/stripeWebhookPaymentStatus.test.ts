import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import Stripe from 'stripe'
import { evaluateStripeCheckoutFulfillment } from '../../../src/api/routes/stripeWebhookGuard'
import stripeRouter from '../../../src/api/routes/stripe'
import { prisma } from '../../../src/prismaClient'

describe('Stripe webhook payment_status fulfillment guard', () => {
  it('1. allows checkout.session.completed when payment_status === "paid"', () => {
    const session = { id: 'cs_1', payment_status: 'paid', metadata: { username: 'alice' } }
    const res = evaluateStripeCheckoutFulfillment({
      type: 'checkout.session.completed',
      data: { object: session },
    })
    assert.deepEqual(res, { shouldFulfill: true, session })
  })

  it('2. allows checkout.session.async_payment_succeeded when payment_status === "paid"', () => {
    const session = { id: 'cs_2', payment_status: 'paid', metadata: { username: 'bob' } }
    const res = evaluateStripeCheckoutFulfillment({
      type: 'checkout.session.async_payment_succeeded',
      data: { object: session },
    })
    assert.deepEqual(res, { shouldFulfill: true, session })
  })

  it('3. rejects checkout.session.completed when payment_status === "unpaid"', () => {
    const res = evaluateStripeCheckoutFulfillment({
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_unpaid', payment_status: 'unpaid' } },
    })
    assert.deepEqual(res, {
      shouldFulfill: false,
      reason: 'payment_not_paid',
      paymentStatus: 'unpaid',
      sessionId: 'cs_unpaid',
    })
  })

  it('4. rejects checkout.session.completed when payment_status is "no_payment_required", undefined, or null', () => {
    for (const status of ['no_payment_required', undefined, null] as const) {
      const res = evaluateStripeCheckoutFulfillment({
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_other', payment_status: status } },
      })
      assert.deepEqual(res, {
        shouldFulfill: false,
        reason: 'payment_not_paid',
        paymentStatus: status ?? null,
        sessionId: 'cs_other',
      })
    }
  })

  it('5. ignores non-fulfillable events such as async_payment_failed and payment_intent.succeeded', () => {
    for (const type of ['checkout.session.async_payment_failed', 'payment_intent.succeeded']) {
      const res = evaluateStripeCheckoutFulfillment({
        type,
        data: { object: { id: 'obj_1', payment_status: 'paid' } },
      })
      assert.deepEqual(res, { shouldFulfill: false, reason: 'ignored_event' })
    }
  })

  describe('6. Express /api/stripe/webhook route integration', () => {
    const origSecretKey = process.env.STRIPE_SECRET_KEY
    const origWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET
    const testWebhookSecret = 'whsec_test_secret_for_unit_test'
    let server: http.Server
    let baseUrl: string

    before(async () => {
      process.env.STRIPE_SECRET_KEY = 'sk_test_dummy_key_for_unit_test'
      process.env.STRIPE_WEBHOOK_SECRET = testWebhookSecret

      const app = express()
      app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }))
      app.use('/api/stripe', stripeRouter)

      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          const addr = server.address() as { port: number }
          baseUrl = `http://127.0.0.1:${addr.port}`
          resolve()
        })
      })
    })

    after(async () => {
      if (origSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY
      else process.env.STRIPE_SECRET_KEY = origSecretKey

      if (origWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET
      else process.env.STRIPE_WEBHOOK_SECRET = origWebhookSecret

      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    async function postSignedWebhook(eventPayload: Record<string, unknown>) {
      const payloadStr = JSON.stringify(eventPayload)
      const header = Stripe.webhooks.generateTestHeaderString({
        payload: payloadStr,
        secret: testWebhookSecret,
      })
      const res = await fetch(`${baseUrl}/api/stripe/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': header,
        },
        body: payloadStr,
      })
      return { status: res.status, body: await res.json() }
    }

    it('skips unpaid checkout.session.completed with 200 and never calls prisma.stripePurchase.create', async () => {
      let createCalled = false
      const origCreate = prisma.stripePurchase.create
      ;(prisma.stripePurchase as any).create = async () => {
        createCalled = true
        throw new Error('should not be called')
      }

      try {
        const res = await postSignedWebhook({
          id: 'evt_test_unpaid',
          object: 'event',
          type: 'checkout.session.completed',
          data: {
            object: {
              id: 'cs_test_unpaid',
              object: 'checkout.session',
              payment_status: 'unpaid',
              metadata: {},
            },
          },
        })

        assert.equal(res.status, 200)
        assert.deepEqual(res.body, {
          received: true,
          skipped: true,
          reason: 'payment_not_paid',
          paymentStatus: 'unpaid',
        })
        assert.equal(createCalled, false)
      } finally {
        ;(prisma.stripePurchase as any).create = origCreate
      }
    })

    it('allows paid checkout.session.async_payment_succeeded past the guard into downstream metadata validation', async () => {
      const res = await postSignedWebhook({
        id: 'evt_test_async_paid',
        object: 'event',
        type: 'checkout.session.async_payment_succeeded',
        data: {
          object: {
            id: 'cs_test_async_paid',
            object: 'checkout.session',
            payment_status: 'paid',
            // Intentionally omit required metadata to prove it passed the payment_status guard
            metadata: {},
          },
        },
      })

      assert.equal(res.status, 400)
      assert.deepEqual(res.body, { error: 'Missing metadata in session' })
    })
  })
})
