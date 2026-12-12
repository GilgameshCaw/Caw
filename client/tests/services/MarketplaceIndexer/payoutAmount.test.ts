import { expect } from 'chai'
import { formatWeiAmount, sumPayoutAmounts } from '../../../src/services/MarketplaceIndexerService/payoutAmount'

describe('MarketplaceIndexerService payoutAmount helpers', () => {
  describe('formatWeiAmount', () => {
    it('formats 0, >INT8 max (10 ETH), 1000 ETH (1e21), and uint256 max without loss', () => {
      const tenEth = 10_000_000_000_000_000_000n // > 9.223e18 (signed INT8 max)
      const thousandEth = 10n ** 21n
      const uint256Max = (1n << 256n) - 1n

      expect(formatWeiAmount(0n)).to.equal('0')
      expect(formatWeiAmount(null)).to.equal('0')
      expect(formatWeiAmount(undefined)).to.equal('0')
      expect(formatWeiAmount(tenEth)).to.equal('10000000000000000000')
      expect(formatWeiAmount(thousandEth)).to.equal('1000000000000000000000')
      expect(formatWeiAmount(uint256Max)).to.equal(uint256Max.toString())
    })
  })

  describe('sumPayoutAmounts', () => {
    it('sums values exceeding signed INT8 max (10 ETH + 20 ETH = 30 ETH)', () => {
      const sum = sumPayoutAmounts([
        { amount: '10000000000000000000' },
        { amount: 20_000_000_000_000_000_000n },
      ])
      expect(sum).to.equal(30_000_000_000_000_000_000n)
    })

    it('uses toFixed(0) on Decimal-like objects so >=1e21 values do not crash on exponential toString()', () => {
      const decimalLike1000Eth = {
        toString: () => '1e+21',
        toFixed: (_dp: number) => '1000000000000000000000',
      }
      const sum = sumPayoutAmounts([
        { amount: decimalLike1000Eth },
        { amount: decimalLike1000Eth },
      ])
      expect(sum).to.equal(2_000_000_000_000_000_000_000n)
    })
  })
})
