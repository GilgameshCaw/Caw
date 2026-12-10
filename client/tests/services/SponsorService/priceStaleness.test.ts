import { expect } from 'chai'
import { __setPriceCachesForTest } from '../../../src/services/ChainSyncService'
import { isFreshPrice, MAX_PRICE_AGE_MS } from '../../../src/services/SponsorService/inviteQuote'
import { SponsorService } from '../../../src/services/SponsorService'

const FIXED_NOW = 1_800_000_000_000

function makeCawPrice(updatedAt: number) {
  return {
    cawPerEth: 100_000_000_000n * 10n ** 18n,
    ethPerCaw: 10n ** 7n,
    updatedAt,
  }
}

function makeEthPrice(updatedAt: number) {
  return {
    usdPerEth: 3_000n * 10n ** 6n, // $3,000 in 6 decimals
    ethPerUsd: 333_333_333_333_333n,
    updatedAt,
  }
}

function makeStubSponsorService(): SponsorService {
  const svc = Object.create(SponsorService.prototype) as any
  svc.provider = {
    async estimateGas() {
      return 50_000n
    },
    async getFeeData() {
      return { maxFeePerGas: 10_000_000_000n, gasPrice: 10_000_000_000n }
    },
  }
  return svc as SponsorService
}

describe('SponsorService.estimateExecuteFee() price staleness guards (F-1)', () => {
  const origNow = Date.now

  beforeEach(() => {
    Date.now = () => FIXED_NOW
    __setPriceCachesForTest(null, null)
  })

  afterEach(() => {
    Date.now = origNow
    __setPriceCachesForTest(null, null)
  })

  it('isFreshPrice() rejects non-finite, <= 0, stale, and >60s future timestamps', () => {
    expect(isFreshPrice(FIXED_NOW - 60_000, FIXED_NOW)).to.equal(true)
    expect(isFreshPrice(FIXED_NOW - MAX_PRICE_AGE_MS, FIXED_NOW)).to.equal(true)
    expect(isFreshPrice(FIXED_NOW + 60_000, FIXED_NOW)).to.equal(true)

    expect(isFreshPrice(FIXED_NOW - MAX_PRICE_AGE_MS - 1, FIXED_NOW)).to.equal(false)
    expect(isFreshPrice(FIXED_NOW + 60_001, FIXED_NOW)).to.equal(false)
    expect(isFreshPrice(0, FIXED_NOW)).to.equal(false)
    expect(isFreshPrice(-1, FIXED_NOW)).to.equal(false)
    expect(isFreshPrice(Number.NaN, FIXED_NOW)).to.equal(false)
    expect(isFreshPrice(Number.POSITIVE_INFINITY, FIXED_NOW)).to.equal(false)
  })

  it('estimateExecuteFee() returns priceAvailable=true and USD values when both prices are fresh', async () => {
    __setPriceCachesForTest(
      makeCawPrice(FIXED_NOW - 60_000),
      makeEthPrice(FIXED_NOW - 60_000),
    )
    const svc = makeStubSponsorService()
    const res = await svc.estimateExecuteFee(
      '0x0000000000000000000000000000000000000001',
      [{ to: '0x0000000000000000000000000000000000000002', value: 0n, data: '0x' }],
    )
    expect(res.priceAvailable).to.equal(true)
    expect(res.minFeeCawWei > 0n).to.equal(true)
    expect(res.ethUsd).to.not.equal(null)
    expect(res.feeEthUsd).to.not.equal(null)
  })

  it('estimateExecuteFee() returns priceAvailable=false and minFeeCawWei=0n when cawPrice is stale (even with forwardedValueWei > 0)', async () => {
    __setPriceCachesForTest(
      makeCawPrice(FIXED_NOW - MAX_PRICE_AGE_MS - 1),
      makeEthPrice(FIXED_NOW - 60_000),
    )
    const svc = makeStubSponsorService()
    const res = await svc.estimateExecuteFee(
      '0x0000000000000000000000000000000000000001',
      [{ to: '0x0000000000000000000000000000000000000002', value: 0n, data: '0x' }],
      10n ** 15n,
    )
    expect(res.priceAvailable).to.equal(false)
    expect(res.minFeeCawWei).to.equal(0n)
    expect(res.ethUsd).to.not.equal(null)
  })

  it('estimateExecuteFee() returns ethUsd=null and feeEthUsd=null when ethPrice is stale', async () => {
    __setPriceCachesForTest(
      makeCawPrice(FIXED_NOW - 60_000),
      makeEthPrice(FIXED_NOW - MAX_PRICE_AGE_MS - 1),
    )
    const svc = makeStubSponsorService()
    const res = await svc.estimateExecuteFee(
      '0x0000000000000000000000000000000000000001',
      [{ to: '0x0000000000000000000000000000000000000002', value: 0n, data: '0x' }],
    )
    expect(res.priceAvailable).to.equal(true)
    expect(res.minFeeCawWei > 0n).to.equal(true)
    expect(res.ethUsd).to.equal(null)
    expect(res.feeEthUsd).to.equal(null)
  })

  it('estimateExecuteFee() rejects >60s future or non-finite updatedAt', async () => {
    __setPriceCachesForTest(
      makeCawPrice(FIXED_NOW + 120_000),
      makeEthPrice(Number.NaN),
    )
    const svc = makeStubSponsorService()
    const res = await svc.estimateExecuteFee(
      '0x0000000000000000000000000000000000000001',
      [{ to: '0x0000000000000000000000000000000000000002', value: 0n, data: '0x' }],
    )
    expect(res.priceAvailable).to.equal(false)
    expect(res.minFeeCawWei).to.equal(0n)
    expect(res.ethUsd).to.equal(null)
    expect(res.feeEthUsd).to.equal(null)
  })

  it('treats exact boundary (updatedAt === now - MAX_PRICE_AGE_MS) as fresh', async () => {
    __setPriceCachesForTest(
      makeCawPrice(FIXED_NOW - MAX_PRICE_AGE_MS),
      makeEthPrice(FIXED_NOW - MAX_PRICE_AGE_MS),
    )
    const svc = makeStubSponsorService()
    const res = await svc.estimateExecuteFee(
      '0x0000000000000000000000000000000000000001',
      [{ to: '0x0000000000000000000000000000000000000002', value: 0n, data: '0x' }],
    )
    expect(res.priceAvailable).to.equal(true)
    expect(res.minFeeCawWei > 0n).to.equal(true)
    expect(res.ethUsd).to.not.equal(null)
    expect(res.feeEthUsd).to.not.equal(null)
  })
})
