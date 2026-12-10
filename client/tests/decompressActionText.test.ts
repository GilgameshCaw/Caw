import { expect } from 'chai'
import SmlTxt from 'smltxt'
import { decompressActionText } from '../src/utils/decompressActionText'

const compressor = SmlTxt.fromPkg()

function compressToHex(text: string, withPrefix = true): string {
  const bytes = compressor.compress(text)
  const hex = Buffer.from(bytes).toString('hex')
  return withPrefix ? `0x${hex}` : hex
}

describe('decompressActionText', () => {
  it('round-trips ASCII and Japanese UTF-8 text with and without 0x prefix', () => {
    const ascii = 'Hello CAW Protocol! #caw @alice $CAW'
    const japanese = 'こんにちは世界！分散型SNSのテスト投稿です。'

    expect(decompressActionText(compressToHex(ascii, true))).to.equal(ascii)
    expect(decompressActionText(compressToHex(ascii, false))).to.equal(ascii)
    expect(decompressActionText(compressToHex(japanese, true))).to.equal(japanese)
    expect(decompressActionText(compressToHex(japanese, false))).to.equal(japanese)
  })

  it('strips embedded NUL bytes (\\u0000) to prevent PostgreSQL TEXT/jsonb failures', () => {
    const withNuls = 'hello\u0000world\u0000!'
    const out = decompressActionText(compressToHex(withNuls, true))
    expect(out.includes('\u0000')).to.equal(false)
    expect(out).to.equal('helloworld!')
  })

  it('strips a standalone NUL byte (\\u0000) to empty string', () => {
    const onlyNul = '\u0000'
    const out = decompressActionText(compressToHex(onlyNul, true))
    expect(out.includes('\u0000')).to.equal(false)
    expect(out).to.equal('')
  })

  it('returns empty string without throwing on boundary / malformed inputs', () => {
    expect(decompressActionText('')).to.equal('')
    expect(decompressActionText('0x')).to.equal('')
    expect(decompressActionText(null)).to.equal('')
    expect(decompressActionText(undefined)).to.equal('')
    expect(decompressActionText('not-hex-at-all')).to.equal('')
    expect(decompressActionText('0x123')).to.equal('')
    expect(decompressActionText(12345)).to.equal('')
  })
})
