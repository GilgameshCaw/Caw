import { expect } from 'chai'
import {
  DEFAULT_L1_CONFIRMATIONS,
  DEFAULT_L2_CONFIRMATIONS,
  parseConfirmations,
  getL1Confirmations,
  getL2Confirmations,
  computeSafeHead,
  computeSafePollRange,
} from '../../src/utils/safeBlockHead'

describe('safeBlockHead', () => {
  describe('parseConfirmations', () => {
    it('returns fallback for undefined, empty, negative, decimal, NaN, or non-finite values', () => {
      expect(parseConfirmations(undefined, 2)).to.equal(2)
      expect(parseConfirmations('', 2)).to.equal(2)
      expect(parseConfirmations('   ', 2)).to.equal(2)
      expect(parseConfirmations('-1', 2)).to.equal(2)
      expect(parseConfirmations('1.5', 2)).to.equal(2)
      expect(parseConfirmations('NaN', 2)).to.equal(2)
      expect(parseConfirmations('Infinity', 2)).to.equal(2)
      expect(parseConfirmations('2blocks', 2)).to.equal(2)
    })

    it('parses "0" as 0 without treating it as falsy', () => {
      expect(parseConfirmations('0', 2)).to.equal(0)
      expect(parseConfirmations(' 0 ', 5)).to.equal(0)
    })

    it('parses positive integers verbatim', () => {
      expect(parseConfirmations('1', 2)).to.equal(1)
      expect(parseConfirmations('12', 2)).to.equal(12)
    })
  })

  describe('getL1Confirmations / getL2Confirmations', () => {
    it('uses defaults when env vars are unset', () => {
      expect(getL1Confirmations({})).to.equal(DEFAULT_L1_CONFIRMATIONS)
      expect(getL2Confirmations({})).to.equal(DEFAULT_L2_CONFIRMATIONS)
    })

    it('respects valid env overrides including "0"', () => {
      expect(getL1Confirmations({ L1_CONFIRMATIONS: '0' })).to.equal(0)
      expect(getL1Confirmations({ L1_CONFIRMATIONS: '6' })).to.equal(6)
      expect(getL2Confirmations({ L2_CONFIRMATIONS: '0' })).to.equal(0)
      expect(getL2Confirmations({ L2_CONFIRMATIONS: '3' })).to.equal(3)
    })

    it('falls back to defaults on invalid env overrides', () => {
      expect(getL1Confirmations({ L1_CONFIRMATIONS: '' })).to.equal(DEFAULT_L1_CONFIRMATIONS)
      expect(getL1Confirmations({ L1_CONFIRMATIONS: '-1' })).to.equal(DEFAULT_L1_CONFIRMATIONS)
      expect(getL1Confirmations({ L1_CONFIRMATIONS: '1.5' })).to.equal(DEFAULT_L1_CONFIRMATIONS)
      expect(getL2Confirmations({ L2_CONFIRMATIONS: 'NaN' })).to.equal(DEFAULT_L2_CONFIRMATIONS)
    })
  })

  describe('computeSafeHead', () => {
    it('subtracts confirmations from currentBlock', () => {
      expect(computeSafeHead(1000, 2)).to.equal(998)
      expect(computeSafeHead(1000, 1)).to.equal(999)
      expect(computeSafeHead(1000, 0)).to.equal(1000)
    })

    it('clamps to 0 when currentBlock < confirmations', () => {
      expect(computeSafeHead(1, 2)).to.equal(0)
      expect(computeSafeHead(0, 5)).to.equal(0)
    })
  })

  describe('computeSafePollRange', () => {
    it('prevents 0-confirmation scanning by capping toBlock at currentBlock - confirmations', () => {
      const range = computeSafePollRange(1000, 990, 2, 100)
      expect(range).to.deep.equal({
        safeHead: 998,
        fromBlock: 991,
        toBlock: 998,
        behind: false,
      })
    })

    it('returns null when cursor is already at or inside the confirmation margin (prevents from > to)', () => {
      expect(computeSafePollRange(1000, 998, 2, 100)).to.equal(null)
      expect(computeSafePollRange(1000, 999, 2, 100)).to.equal(null)
      expect(computeSafePollRange(1000, 1000, 2, 100)).to.equal(null)
    })

    it('chunks ranges by maxBlocksPerPoll and sets behind flag accurately', () => {
      const first = computeSafePollRange(1000, 900, 2, 50)
      expect(first).to.deep.equal({
        safeHead: 998,
        fromBlock: 901,
        toBlock: 950,
        behind: true,
      })

      const second = computeSafePollRange(1000, 950, 2, 50)
      expect(second).to.deep.equal({
        safeHead: 998,
        fromBlock: 951,
        toBlock: 998,
        behind: false,
      })
    })

    it('allows immediate head tracking when confirmations = 0 (local dev compatibility)', () => {
      const range = computeSafePollRange(1000, 999, 0, 100)
      expect(range).to.deep.equal({
        safeHead: 1000,
        fromBlock: 1000,
        toBlock: 1000,
        behind: false,
      })
    })
  })
})
