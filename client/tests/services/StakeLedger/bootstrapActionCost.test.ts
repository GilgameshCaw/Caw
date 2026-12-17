// getActionCost must pick the ratio the same way CawActions._getCost does:
//   if (s.ratio != 0 && block.timestamp - s.lastUpdatedAt <= CAP_STALE_THRESHOLD) ratio = s.ratio;
//   else if (block.timestamp < (_bootstrap >> 192)) ratio = uint192(_bootstrap);
//   if (ratio == 0) return baseline;
// Without the bootstrap branch the ledger charged baseline costs during the
// first window after a deploy while the chain charged capped ones, and the
// running multiplier diverged (StakeLedger halts on DIVERGENCE).

import { expect } from 'chai'
process.env.CLIENT_ID = '1'

import {
  getActionCost,
  resolveCostBootstrap,
  CAP_STALE_THRESHOLD_SECONDS,
} from '../../../src/utils/cawActionCosts'

// Values the current testnet CawActions deploy state records (solidity/.deploy-state.json).
const BOOT = { ratio: 2285392970879593379821646n, expiry: 1786949616n }
const ORACLE_RATIO = 6790207473144214254423584n

describe('cawActionCosts / getActionCost — deploy-time bootstrap ratio', () => {
  it('caps with the bootstrap ratio before expiry while the oracle is dormant', () => {
    const now = BOOT.expiry - 3600n
    expect(getActionCost('CAW', 0n, 0n, now, BOOT)).to.deep.equal({ spend: 1135n, communal: 1135n, receive: 0n })
    expect(getActionCost('LIKE', 0n, 0n, now, BOOT)).to.deep.equal({ spend: 454n, communal: 90n, receive: 364n })
    expect(getActionCost('RECAW', 0n, 0n, now, BOOT)).to.deep.equal({ spend: 908n, communal: 454n, receive: 454n })
    expect(getActionCost('FOLLOW', 0n, 0n, now, BOOT)).to.deep.equal({ spend: 6815n, communal: 1363n, receive: 5452n })
  })

  it('returns the baseline at and after expiry (block.timestamp < expiry is strict)', () => {
    expect(getActionCost('CAW', 0n, 0n, BOOT.expiry, BOOT).spend).to.equal(5000n)
    expect(getActionCost('CAW', 0n, 0n, BOOT.expiry + 1n, BOOT).spend).to.equal(5000n)
  })

  it('prefers a fresh oracle sample over the bootstrap', () => {
    const now = BOOT.expiry - 3600n
    const fresh = getActionCost('CAW', ORACLE_RATIO, now - 60n, now, BOOT)
    expect(fresh.spend).to.equal(getActionCost('CAW', ORACLE_RATIO, now - 60n, now).spend)
    expect(fresh.spend).to.not.equal(1135n)
  })

  it('falls back to the bootstrap when the oracle sample is stale but the window is open', () => {
    const now = BOOT.expiry - 3600n
    const staleLast = now - CAP_STALE_THRESHOLD_SECONDS - 1n
    expect(getActionCost('CAW', ORACLE_RATIO, staleLast, now, BOOT).spend).to.equal(1135n)
  })

  it('keeps the old behaviour when no bootstrap is given', () => {
    expect(getActionCost('CAW', 0n, 0n, BOOT.expiry - 3600n).spend).to.equal(5000n)
    expect(getActionCost('CAW', 0n, 0n, BOOT.expiry - 3600n, null).spend).to.equal(5000n)
  })
})

describe('cawActionCosts / resolveCostBootstrap', () => {
  it('reads the generated addresses.ts constants', () => {
    expect(resolveCostBootstrap({}, {
      CAW_ACTIONS_BOOTSTRAP_RATIO: '2285392970879593379821646',
      CAW_ACTIONS_BOOTSTRAP_EXPIRY: '1786949616',
    })).to.deep.equal(BOOT)
  })

  it('lets env override the generated values', () => {
    expect(resolveCostBootstrap(
      { CAW_ACTIONS_BOOTSTRAP_RATIO: '7', CAW_ACTIONS_BOOTSTRAP_EXPIRY: '9' },
      { CAW_ACTIONS_BOOTSTRAP_RATIO: '1', CAW_ACTIONS_BOOTSTRAP_EXPIRY: '2' },
    )).to.deep.equal({ ratio: 7n, expiry: 9n })
  })

  it('returns null when unset, disabled (0, 0) or malformed', () => {
    expect(resolveCostBootstrap({}, {})).to.equal(null)
    expect(resolveCostBootstrap({ CAW_ACTIONS_BOOTSTRAP_RATIO: '0', CAW_ACTIONS_BOOTSTRAP_EXPIRY: '0' }, {})).to.equal(null)
    expect(resolveCostBootstrap({ CAW_ACTIONS_BOOTSTRAP_RATIO: '1e24', CAW_ACTIONS_BOOTSTRAP_EXPIRY: '5' }, {})).to.equal(null)
    expect(resolveCostBootstrap({ CAW_ACTIONS_BOOTSTRAP_RATIO: '5' }, {})).to.equal(null)
  })
})
