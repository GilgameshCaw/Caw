import { expect } from 'chai'
import { MAX_ACTION_TEXT_BYTES, validateActionTextHex } from '../../src/utils/actionTextLimits'
import { packActions, packGroupedSignatures } from '../../src/utils/packActions'

const BASE_ACTION = {
  actionType: 1,
  senderId: 10,
  receiverId: 0,
  receiverCawonce: 0,
  networkId: 1,
  cawonce: 1,
  recipients: [] as number[],
  amounts: [] as bigint[],
  text: '0x',
}

describe('action text limits & packActions length bounds', () => {
  describe('validateActionTextHex', () => {
    it('treats undefined, null, empty string, and 0x/0X as valid with byteLength 0', () => {
      for (const empty of [undefined, null, '', '0x', '0X']) {
        expect(validateActionTextHex(empty)).to.deep.equal({ ok: true, byteLength: 0 })
      }
    })

    it('accepts exactly 420 bytes (0x + 840 hex chars)', () => {
      const hex420 = '0x' + 'ab'.repeat(MAX_ACTION_TEXT_BYTES)
      expect(validateActionTextHex(hex420)).to.deep.equal({ ok: true, byteLength: 420 })
    })

    it('rejects 421 bytes (0x + 842 hex chars)', () => {
      const hex421 = '0x' + 'ab'.repeat(MAX_ACTION_TEXT_BYTES + 1)
      const res = validateActionTextHex(hex421)
      expect(res.ok).to.equal(false)
      if (!res.ok) {
        expect(res.error).to.include('421 > 420')
      }
    })

    it('rejects odd-length hex, non-hex characters, and non-string values', () => {
      for (const bad of ['0xabc', '0xzzzz', 'hello!', 12345, { text: '0x' }, ['0x']]) {
        const res = validateActionTextHex(bad)
        expect(res.ok, `expected rejection for ${JSON.stringify(bad)}`).to.equal(false)
      }
    })
  })

  describe('packActions & packGroupedSignatures', () => {
    it('packs valid 0B and 420B actions with matching actionCount and textLength headers', () => {
      const text420 = '0x' + 'cd'.repeat(420)
      const packed = packActions([
        { ...BASE_ACTION, text: '0x' },
        { ...BASE_ACTION, cawonce: 2, text: text420 },
      ])

      const actionCount = (packed[0] << 8) | packed[1]
      expect(actionCount).to.equal(2)

      // First action: 21 fixed + 1 rc + 1 ac + 2 textLength + 0 text = 25 bytes
      const firstTextLen = (packed[2 + 23] << 8) | packed[2 + 24]
      expect(firstTextLen).to.equal(0)

      // Second action starts at offset 2 + 25 = 27
      const secondTextLen = (packed[27 + 23] << 8) | packed[27 + 24]
      expect(secondTextLen).to.equal(420)
    })

    it('throws RangeError when textBytes.length === 65536 instead of truncating uint16', () => {
      const text65536 = '0x' + 'aa'.repeat(65536)
      expect(() => packActions([{ ...BASE_ACTION, text: text65536 }])).to.throw(RangeError)
    })

    it('throws RangeError when recipients.length === 256 or amounts.length === 256 instead of truncating uint8', () => {
      const recipients256 = Array.from({ length: 256 }, (_, i) => i + 1)
      expect(() => packActions([{ ...BASE_ACTION, recipients: recipients256 }])).to.throw(RangeError)

      const amounts256 = Array.from({ length: 256 }, () => 1n)
      expect(() => packActions([{ ...BASE_ACTION, amounts: amounts256 }])).to.throw(RangeError)
    })

    it('throws RangeError in packGroupedSignatures when groupSize is out of range or non-integer (65536, -1, NaN, 1.5, Infinity)', () => {
      const r = '0x' + '11'.repeat(32)
      const s = '0x' + '22'.repeat(32)
      for (const badSize of [65536, -1, NaN, 1.5, Infinity]) {
        expect(() => packGroupedSignatures([{ groupSize: badSize, v: 27, r, s }])).to.throw(RangeError)
      }
    })
  })
})
