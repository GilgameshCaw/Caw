// The validator must read an explicit tip the way CawActions does:
// amounts[last] is the tip only when amounts.length == recipients.length + 1.

import { expect } from 'chai'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { explicitValidatorTip } from '../../src/utils/explicitValidatorTip'

describe('explicitValidatorTip', () => {
  it('reads the last amount when amounts has a tip slot', () => {
    expect(explicitValidatorTip({ recipients: [], amounts: ['25'] })).to.equal(25n)
    expect(explicitValidatorTip({ recipients: [7], amounts: ['100', '25'] })).to.equal(25n)
    expect(explicitValidatorTip({ recipients: [7, 8], amounts: ['1', '2', '0'] })).to.equal(0n)
  })

  it('returns null when every amount goes to a recipient', () => {
    // A transfer to yourself: the contract pays the validator nothing here.
    expect(explicitValidatorTip({ recipients: [5], amounts: ['1000000'] })).to.equal(null)
    expect(explicitValidatorTip({ recipients: [5, 6], amounts: ['10', '20'] })).to.equal(null)
  })

  it('returns null for empty or missing amounts', () => {
    expect(explicitValidatorTip({ recipients: [], amounts: [] })).to.equal(null)
    expect(explicitValidatorTip({})).to.equal(null)
  })

  it('treats a missing recipients list as empty', () => {
    expect(explicitValidatorTip({ amounts: ['9'] })).to.equal(9n)
    expect(explicitValidatorTip({ amounts: ['9', '1'] })).to.equal(null)
  })
})

describe('ValidatorService tip reads', () => {
  const src = readFileSync(path.resolve(__dirname, '../../src/services/ValidatorService/index.ts'), 'utf8')

  it('never reads amounts[last] as a tip without the tip-slot check', () => {
    expect(src).to.not.match(/amounts\[amounts\.length - 1\]/)
  })

  it('uses explicitValidatorTip in the per-action, priority and batch checks', () => {
    for (const fn of ['function isPriorityAction', 'async function validateActionTip', 'function computeTotalTip']) {
      const start = src.indexOf(fn)
      expect(start, fn).to.be.greaterThan(-1)
      const body = src.slice(start, start + 2500)
      expect(body, fn).to.include('explicitValidatorTip(')
    }
  })
})
