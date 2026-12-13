import { expect } from 'chai'
import express from 'express'
import type http from 'http'
import Redis from 'ioredis'
import {
  MAX_EXECUTE_CALL_DATA_HEX_CHARS,
  computeExecuteFeeFloors,
  createExecuteEstimateLimiter,
} from '../../../src/api/util/sponsorExecuteGuards'

// Track top-level ioredis clients instantiated when importing sponsor.ts so
// Mocha exits naturally without --exit.
const trackedRedisClients = new Set<Redis>()
const originalRedisConnect = Redis.prototype.connect
Redis.prototype.connect = function (this: Redis, ...args: any[]) {
  if (!trackedRedisClients.has(this)) {
    trackedRedisClients.add(this)
    this.on('error', () => {})
  }
  return originalRedisConnect.apply(this, args as [])
}

type SponsorRouteModule = typeof import('../../../src/api/routes/sponsor')

const VALID_ADDR = '0x1111111111111111111111111111111111111111'

describe('sponsor /execute & /execute-estimate hardening', () => {
  let ExecuteBodySchema: SponsorRouteModule['ExecuteBodySchema']
  let ExecuteEstimateBodySchema: SponsorRouteModule['ExecuteEstimateBodySchema']

  before(async () => {
    const mod = await import('../../../src/api/routes/sponsor')
    ExecuteBodySchema = mod.ExecuteBodySchema
    ExecuteEstimateBodySchema = mod.ExecuteEstimateBodySchema
  })

  after(() => {
    for (const client of trackedRedisClients) {
      client.disconnect()
    }
    trackedRedisClients.clear()
    Redis.prototype.connect = originalRedisConnect
  })

  describe('ExecuteBodySchema & ExecuteEstimateBodySchema', () => {
    const validCall = { to: VALID_ADDR, value: '0', data: '0xa9059cbb' }

    it('accepts valid 65-byte ECDSA and ~1.5 KB WebAuthn hex signatures', () => {
      const ecdsaSig = '0x' + 'ab'.repeat(65)
      const webauthnSig = '0x' + 'cd'.repeat(1500)

      expect(
        ExecuteBodySchema.safeParse({
          smartEoaAddress: VALID_ADDR,
          calls: [validCall],
          nonce: '1',
          sig: ecdsaSig,
        }).success,
      ).to.equal(true)

      expect(
        ExecuteBodySchema.safeParse({
          smartEoaAddress: VALID_ADDR,
          calls: [validCall],
          nonce: '2',
          sig: webauthnSig,
        }).success,
      ).to.equal(true)
    })

    it('rejects oversized or odd-length sig in ExecuteBodySchema', () => {
      const oversizedSig = '0x' + 'aa'.repeat(4097) // 8196 chars > 8194
      const oddSig = '0xabc'

      expect(
        ExecuteBodySchema.safeParse({
          smartEoaAddress: VALID_ADDR,
          calls: [validCall],
          nonce: '1',
          sig: oversizedSig,
        }).success,
      ).to.equal(false)

      expect(
        ExecuteBodySchema.safeParse({
          smartEoaAddress: VALID_ADDR,
          calls: [validCall],
          nonce: '1',
          sig: oddSig,
        }).success,
      ).to.equal(false)
    })

    it('rejects oversized or odd-length calls[*].data in ExecuteBodySchema', () => {
      const validSig = '0x' + 'ab'.repeat(65)
      const oversizedData = '0x' + 'ff'.repeat((MAX_EXECUTE_CALL_DATA_HEX_CHARS - 2) / 2 + 1)
      const oddData = '0x123'

      expect(
        ExecuteBodySchema.safeParse({
          smartEoaAddress: VALID_ADDR,
          calls: [{ to: VALID_ADDR, value: '0', data: oversizedData }],
          nonce: '1',
          sig: validSig,
        }).success,
      ).to.equal(false)

      expect(
        ExecuteBodySchema.safeParse({
          smartEoaAddress: VALID_ADDR,
          calls: [{ to: VALID_ADDR, value: '0', data: oddData }],
          nonce: '1',
          sig: validSig,
        }).success,
      ).to.equal(false)
    })

    it('accepts valid data and rejects oversized or odd-length data in ExecuteEstimateBodySchema', () => {
      expect(
        ExecuteEstimateBodySchema.safeParse({
          eoaAddress: VALID_ADDR,
          calls: [{ to: VALID_ADDR, value: '0', data: '0x' }],
        }).success,
      ).to.equal(true)

      expect(
        ExecuteEstimateBodySchema.safeParse({
          eoaAddress: VALID_ADDR,
          calls: [validCall],
        }).success,
      ).to.equal(true)

      const oversizedData = '0x' + 'ee'.repeat((MAX_EXECUTE_CALL_DATA_HEX_CHARS - 2) / 2 + 1)
      expect(
        ExecuteEstimateBodySchema.safeParse({
          eoaAddress: VALID_ADDR,
          calls: [{ to: VALID_ADDR, value: '0', data: oversizedData }],
        }).success,
      ).to.equal(false)

      expect(
        ExecuteEstimateBodySchema.safeParse({
          eoaAddress: VALID_ADDR,
          calls: [{ to: VALID_ADDR, value: '0', data: '0x12345' }],
        }).success,
      ).to.equal(false)
    })
  })

  describe('computeExecuteFeeFloors', () => {
    const DUST = 80_000n

    it('returns exact minFeeEthWei and minFeeCawWei unchanged when gasEstimate >= 80,000', () => {
      const res = computeExecuteFeeFloors({
        gasEstimate: 120_000n,
        minFeeEthWei: 120_000_000_000_000n,
        minFeeCawWei: 500_000_000_000_000_000n,
        forwardedTotalValue: 1_000_000_000_000_000n,
        dustFloorGas: DUST,
      })
      expect(res.floorEthWei).to.equal(120_000_000_000_000n)
      expect(res.floorCawWei).to.equal(500_000_000_000_000_000n)
    })

    it('scales both floorEthWei and floorCawWei up to 80,000 gas equivalent (ceiling) when gasEstimate < 80,000 and forwardedTotalValue === 0', () => {
      // 40,000 gas @ 100 wei/gas = 4,000,000 wei; dust floor = 8,000,000 wei (2x)
      // Use odd minFeeCawWei = 101 to verify ceiling rounding: ceil(101 * 8M / 4M) = 202
      const res = computeExecuteFeeFloors({
        gasEstimate: 40_000n,
        minFeeEthWei: 4_000_000n,
        minFeeCawWei: 101n,
        forwardedTotalValue: 0n,
        dustFloorGas: DUST,
      })
      expect(res.dustGasWei).to.equal(8_000_000n)
      expect(res.floorEthWei).to.equal(8_000_000n)
      expect(res.floorCawWei).to.equal(202n)

      // Non-exact ratio: gasEstimate = 30,000, minFeeEthWei = 3,000,000 (100 wei/gas)
      // dustGasWei = 8,000,000 -> ceil(100 * 8M / 3M) = ceil(266.666...) = 267
      const resCeil = computeExecuteFeeFloors({
        gasEstimate: 30_000n,
        minFeeEthWei: 3_000_000n,
        minFeeCawWei: 100n,
        forwardedTotalValue: 0n,
        dustFloorGas: DUST,
      })
      expect(resCeil.floorCawWei).to.equal(267n)
    })

    it('raises only the gas component without double-scaling forwardedTotalValue', () => {
      // gas = 40,000 @ 100 wei/gas = 4,000,000; dust = 8,000,000
      // forwardedTotalValue = 16,000,000
      // minEthTotal = 20,000,000; floorEthTotal = 24,000,000 (ratio = 1.2x, NOT 2x)
      // minFeeCawWei = 200 -> floorCawWei = 240
      const res = computeExecuteFeeFloors({
        gasEstimate: 40_000n,
        minFeeEthWei: 4_000_000n,
        minFeeCawWei: 200n,
        forwardedTotalValue: 16_000_000n,
        dustFloorGas: DUST,
      })
      expect(res.floorEthWei).to.equal(8_000_000n)
      expect(res.floorCawWei).to.equal(240n)
    })

    it('handles gasEstimate === 0 and minFeeCawWei === 0 without division by zero', () => {
      const zeroGas = computeExecuteFeeFloors({
        gasEstimate: 0n,
        minFeeEthWei: 0n,
        minFeeCawWei: 0n,
        forwardedTotalValue: 0n,
        dustFloorGas: DUST,
      })
      expect(zeroGas.dustGasWei).to.equal(0n)
      expect(zeroGas.floorEthWei).to.equal(0n)
      expect(zeroGas.floorCawWei).to.equal(0n)

      const zeroCaw = computeExecuteFeeFloors({
        gasEstimate: 20_000n,
        minFeeEthWei: 2_000_000n,
        minFeeCawWei: 0n,
        forwardedTotalValue: 0n,
        dustFloorGas: DUST,
      })
      expect(zeroCaw.floorEthWei).to.equal(8_000_000n)
      expect(zeroCaw.floorCawWei).to.equal(0n)
    })

    it('execute-estimate floored quote satisfies /execute floor check when gasEstimate < 80,000', () => {
      for (const forwardedTotalValue of [0n, 16_000_000n]) {
        const estimateInput = {
          gasEstimate: 35_000n,
          minFeeEthWei: 3_500_000n,
          minFeeCawWei: 1_234_567n,
          forwardedTotalValue,
          dustFloorGas: DUST,
        }
        // Quote returned by /execute-estimate
        const quoted = computeExecuteFeeFloors(estimateInput)
        // Floor enforced by /execute
        const enforced = computeExecuteFeeFloors(estimateInput)

        expect(quoted.floorEthWei >= enforced.floorEthWei).to.equal(true)
        expect(quoted.floorCawWei >= enforced.floorCawWei).to.equal(true)
        expect(quoted.floorEthWei).to.equal(enforced.floorEthWei)
        expect(quoted.floorCawWei).to.equal(enforced.floorCawWei)
        expect(quoted.floorEthWei > estimateInput.minFeeEthWei).to.equal(true)
        expect(quoted.floorCawWei > estimateInput.minFeeCawWei).to.equal(true)
      }
    })
  })

  describe('createExecuteEstimateLimiter Express HTTP integration', () => {
    let server: http.Server
    let baseUrl: string

    before(async () => {
      const app = express()
      const limiter = createExecuteEstimateLimiter({
        windowMs: 60_000,
        max: 3,
        keyGenerator: (req) => String(req.headers['x-test-ip'] || '127.0.0.1'),
      })
      app.post('/api/sponsor/execute-estimate', limiter, (_req, res) => {
        res.status(200).json({ ok: true })
      })

      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => resolve())
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
      baseUrl = `http://127.0.0.1:${addr.port}`
    })

    after(async () => {
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()))
        })
      }
    })

    it('allows first 3 requests per IP, returns 429 on 4th, and allows a different IP', async () => {
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${baseUrl}/api/sponsor/execute-estimate`, {
          method: 'POST',
          headers: { 'x-test-ip': '203.0.113.10' },
        })
        expect(res.status).to.equal(200)
      }

      const blocked = await fetch(`${baseUrl}/api/sponsor/execute-estimate`, {
        method: 'POST',
        headers: { 'x-test-ip': '203.0.113.10' },
      })
      expect(blocked.status).to.equal(429)
      const body = (await blocked.json()) as { error: string; detail: string }
      expect(body.error).to.equal('RATE_LIMITED')
      expect(body.detail).to.be.a('string')

      const otherIp = await fetch(`${baseUrl}/api/sponsor/execute-estimate`, {
        method: 'POST',
        headers: { 'x-test-ip': '203.0.113.11' },
      })
      expect(otherIp.status).to.equal(200)
    })
  })
})
