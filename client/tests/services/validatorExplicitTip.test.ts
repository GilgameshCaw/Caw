// The validator must read an explicit tip the way CawActions does:
// amounts[last] is the tip only when amounts.length == recipients.length + 1.

import { expect } from 'chai'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { explicitValidatorTip, recipientPaymentToValidator } from '../../src/utils/explicitValidatorTip'

describe('recipientPaymentToValidator', () => {
  const V = 42

  it('counts a no-tip-slot transfer to the validator (wallet-signed sponsor-invite purchase)', () => {
    // SponsorInviteSection: recipients [validatorTokenId], amounts [tip], no tip slot.
    const action = { actionType: 'OTHER', recipients: [V], amounts: ['1200'] }
    expect(explicitValidatorTip(action)).to.equal(null)
    expect(recipientPaymentToValidator(action, V)).to.equal(1200n)
  })

  it('counts nothing when the recipient is another profile', () => {
    expect(recipientPaymentToValidator({ recipients: [7], amounts: ['1200'] }, V)).to.equal(0n)
    expect(recipientPaymentToValidator({ recipients: [], amounts: [] }, V)).to.equal(0n)
    expect(recipientPaymentToValidator({}, V)).to.equal(0n)
  })

  it('sums only the amounts addressed to the validator, ignoring the tip slot', () => {
    // recipients [V, 7, V], amounts [10, 20, 30, 5]: tip slot 5 is explicitValidatorTip's
    const action = { recipients: [V, 7, String(V)], amounts: ['10', '20', '30', '5'] }
    expect(recipientPaymentToValidator(action, V)).to.equal(40n)
    expect(explicitValidatorTip(action)).to.equal(5n)
  })

  it('skips index 0 for WITHDRAW, which the contract does not credit to a recipient', () => {
    for (const actionType of [6, 'WITHDRAW', 'withdraw']) {
      expect(recipientPaymentToValidator({ actionType, recipients: [V], amounts: ['500'] }, V)).to.equal(0n)
      expect(recipientPaymentToValidator({ actionType, recipients: [V, V], amounts: ['500', '9'] }, V)).to.equal(9n)
    }
  })

  it('counts nothing without a validator id', () => {
    expect(recipientPaymentToValidator({ recipients: [V], amounts: ['1200'] }, undefined)).to.equal(0n)
    expect(recipientPaymentToValidator({ recipients: [V], amounts: ['1200'] }, null)).to.equal(0n)
  })
})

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
      expect(body, fn).to.include('recipientPaymentToValidator(')
    }
  })

  it('passes this validator id to every admission and priority check', () => {
    const tipCalls = src.match(/await validateActionTip\([^)]*\)/g) || []
    expect(tipCalls.length).to.be.greaterThan(0)
    for (const c of tipCalls) expect(c).to.include('validatorId')
    const prioCalls = src.match(/isPriorityAction\(action[^)]*\)/g) || []
    expect(prioCalls.length).to.be.greaterThan(0)
    for (const c of prioCalls) expect(c).to.include('validatorId')
  })
})
