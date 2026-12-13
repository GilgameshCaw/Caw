import { expect } from 'chai'
import express from 'express'
import type http from 'http'
import {
  OFFER_FAILURE_JSON_LIMIT,
  OFFER_FAILURE_MAX_ERROR_CHARS,
  createOfferFailureReportLimiter,
  validateOfferFailureReport,
} from '../../../src/api/util/offerFailureReport'

describe('marketplace offer-failure report hardening', () => {
  describe('unit: validateOfferFailureReport', () => {
    it('accepts valid numeric and 18-digit string offerIds, allowed stages, and string/nullish errors', () => {
      const r1 = validateOfferFailureReport({ offerId: 0, stage: 'accept', error: 'User rejected' })
      expect(r1).to.deep.equal({
        ok: true,
        offerId: '0',
        stage: 'accept',
        errorMessage: 'User rejected',
        description: 'Offer 0 failed at stage "accept": User rejected',
      })

      const big18 = '999999999999999999'
      const r2 = validateOfferFailureReport({ offerId: big18, stage: 'approve', error: undefined })
      expect(r2).to.deep.equal({
        ok: true,
        offerId: big18,
        stage: 'approve',
        errorMessage: 'unknown',
        description: `Offer ${big18} failed at stage "approve": unknown`,
      })

      const r3 = validateOfferFailureReport({ offerId: 42, stage: 'cancel', error: null })
      expect(r3).to.deep.equal({
        ok: true,
        offerId: '42',
        stage: 'cancel',
        errorMessage: 'unknown',
        description: 'Offer 42 failed at stage "cancel": unknown',
      })
    })

    it('rejects invalid request bodies and invalid offerId values', () => {
      for (const badBody of [null, undefined, 'str', 123, []]) {
        expect(validateOfferFailureReport(badBody)).to.deep.equal({ ok: false, error: 'Invalid request body' })
      }

      const badOfferIds: unknown[] = [
        undefined,
        null,
        '',
        -1,
        1.5,
        NaN,
        Infinity,
        Number.MAX_SAFE_INTEGER + 1,
        '1234567890123456789', // 19 digits
        '12abc',
        '-5',
        {},
      ]
      for (const offerId of badOfferIds) {
        const res = validateOfferFailureReport({ offerId, stage: 'accept', error: 'err' })
        expect(res, `expected rejection for offerId=${String(offerId)}`).to.deep.equal({
          ok: false,
          error: 'Invalid offerId',
        })
      }
    })

    it('rejects stages outside the allowlist', () => {
      for (const stage of ['other', '', 'x'.repeat(500), 123, null, undefined, {}]) {
        const res = validateOfferFailureReport({ offerId: 1, stage, error: 'err' })
        expect(res, `expected rejection for stage=${String(stage)}`).to.deep.equal({
          ok: false,
          error: 'Invalid stage',
        })
      }
    })

    it('rejects non-string error values', () => {
      for (const error of [{ msg: 'x' }, ['x'], 123, true, false]) {
        const res = validateOfferFailureReport({ offerId: 1, stage: 'accept', error })
        expect(res, `expected rejection for error=${JSON.stringify(error)}`).to.deep.equal({
          ok: false,
          error: 'error must be a string',
        })
      }
    })

    it('sanitizes control characters to single spaces and truncates error at 2000 chars', () => {
      const messy = '  line1\r\n\tline2\x00\x07line3  '
      const r1 = validateOfferFailureReport({ offerId: 7, stage: 'accept', error: messy })
      expect(r1.ok).to.equal(true)
      if (r1.ok) {
        expect(r1.errorMessage).to.equal('line1 line2 line3')
      }

      const onlyCtrl = '\r\n\t\x00 '
      const r2 = validateOfferFailureReport({ offerId: 7, stage: 'accept', error: onlyCtrl })
      expect(r2.ok).to.equal(true)
      if (r2.ok) {
        expect(r2.errorMessage).to.equal('unknown')
      }

      const longErr = 'a'.repeat(OFFER_FAILURE_MAX_ERROR_CHARS + 500)
      const r3 = validateOfferFailureReport({ offerId: 7, stage: 'accept', error: longErr })
      expect(r3.ok).to.equal(true)
      if (r3.ok) {
        expect(r3.errorMessage.length).to.equal(OFFER_FAILURE_MAX_ERROR_CHARS)
      }
    })
  })

  describe('Express HTTP integration', () => {
    let server: http.Server
    let baseUrl: string
    let savedReports: string[] = []

    before(async () => {
      const app = express()
      app.use('/api/marketplace/offers/report-failure', express.json({ limit: OFFER_FAILURE_JSON_LIMIT }))
      const limiter = createOfferFailureReportLimiter()

      app.post('/api/marketplace/offers/report-failure', limiter, (req, res): any => {
        const result = validateOfferFailureReport(req.body)
        if (!result.ok) {
          return res.status(400).json({ error: result.error })
        }
        savedReports.push(result.description)
        return res.json({ ok: true })
      })

      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => resolve())
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
      baseUrl = `http://127.0.0.1:${addr.port}`
    })

    beforeEach(() => {
      savedReports = []
    })

    after(async () => {
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()))
        })
      }
    })

    it('rejects > 16 KB JSON body at parse time with HTTP 413 without saving', async () => {
      const huge = JSON.stringify({
        offerId: 42,
        stage: 'accept',
        error: 'x'.repeat(20 * 1024),
      })
      const res = await fetch(`${baseUrl}/api/marketplace/offers/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: huge,
      })
      expect(res.status).to.equal(413)
      expect(savedReports).to.have.lengthOf(0)
    })

    it('accepts valid payload (200), rejects invalid payload (400), and rate-limits 6th request (429)', async () => {
      // 1st request: valid -> 200
      const okRes = await fetch(`${baseUrl}/api/marketplace/offers/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId: 42, stage: 'accept', error: 'User rejected' }),
      })
      expect(okRes.status).to.equal(200)
      expect(await okRes.json()).to.deep.equal({ ok: true })
      expect(savedReports).to.deep.equal(['Offer 42 failed at stage "accept": User rejected'])

      // 2nd & 3rd requests: invalid payloads -> 400, no save
      const bad1 = await fetch(`${baseUrl}/api/marketplace/offers/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId: 42, stage: 'invalid', error: 'err' }),
      })
      expect(bad1.status).to.equal(400)

      const bad2 = await fetch(`${baseUrl}/api/marketplace/offers/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId: 42, stage: 'accept', error: { nested: true } }),
      })
      expect(bad2.status).to.equal(400)
      expect(savedReports).to.have.lengthOf(1)

      // 4th & 5th requests: fill remaining window (max=5)
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`${baseUrl}/api/marketplace/offers/report-failure`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ offerId: 43 + i, stage: 'cancel', error: 'timeout' }),
        })
        expect(r.status).to.equal(200)
      }
      expect(savedReports).to.have.lengthOf(3)

      // 6th request from same IP -> 429, no save
      const limited = await fetch(`${baseUrl}/api/marketplace/offers/report-failure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId: 99, stage: 'accept', error: 'spam' }),
      })
      expect(limited.status).to.equal(429)
      expect(savedReports).to.have.lengthOf(3)
    })
  })
})
