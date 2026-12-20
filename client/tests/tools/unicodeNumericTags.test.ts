import { expect } from 'chai'
import {
  isValidTagBody,
  extractHashtagBodies,
  extractHashtagBodiesWithDisplay,
} from '../../src/tools/hashtagRegex'

describe('Unicode numeric-only tag validation', () => {
  it('rejects empty and Unicode numeric-only tag bodies', () => {
    for (const body of ['', '123', '１２３', '1２3', '١٢٣', '²', '①', 'Ⅳ']) {
      expect(isValidTagBody(body), body).to.equal(false)
    }
  })

  it('keeps tag bodies containing letters, marks or underscores', () => {
    for (const body of ['大阪２０２６', '一', '９_', '１\u3099', '①番']) {
      expect(isValidTagBody(body), body).to.equal(true)
    }
  })

  it('skips numeric-only hashtags and cashtags', () => {
    expect(
      extractHashtagBodies('#² #１２３ ＃1２3 $١٢٣ ＄① #大阪２０２６')
    ).to.deep.equal(['大阪２０２６'])
  })

  it('preserves the first display spelling of valid tags', () => {
    expect(
      extractHashtagBodiesWithDisplay('#Ⅳ #Caw２０２６ #CAW２０２６')
    ).to.deep.equal([
      { name: 'caw２０２６', displayName: 'Caw２０２６' },
    ])
  })
})
