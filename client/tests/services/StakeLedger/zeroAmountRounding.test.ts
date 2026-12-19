// client/tests/services/StakeLedger/zeroAmountRounding.test.ts
//
// CawActions._distributeAmountsMem calls
//   cawProfile.spendAndDistribute(sender, total, 0)
// whenever `amounts` is non-empty, and
//   cawProfile.addTokensToBalance(validatorId, tip)
// whenever `amounts` has a tip slot, also when the total or the tip is 0.
// Both calls write the token's ownership back as
//   1e18 * floor(ownership * multiplier / 1e18) / multiplier
// so a 0 amount can still lower ownership by a few wei. The node has to make
// the same rewrite, or its balances end up a few wei above the chain's.
import { expect } from 'chai'

process.env.CLIENT_ID = '1'
process.env.NETWORK_ID = '1'

import type { RuntimeState } from '../../../src/services/StakeLedger/index'
import {
  PRECISION,
  balanceOf,
  ownershipFromBalance,
} from '../../../src/services/StakeLedger/contractMath'

const SENDER = 10
const OTHER = 20
const VALIDATOR = 99

// A multiplier that is not a power of ten, as after any real CAW post.
const MULT = 1_013_932_364_492_369_898n
// Ownerships that do not survive a floor(balance) round trip unchanged.
const SENDER_OWN = 987_654_321_987_654_321_987_654n
const VALIDATOR_OWN = 41_234_567_890_123_456_789n
const OTHER_OWN = 600_000n * PRECISION

/** What CawProfileLedger.setCawBalance(id, cawBalanceOf(id) + amount) leaves. */
const rewrite = (own: bigint, amountWei = 0n) =>
  ownershipFromBalance(balanceOf(own, MULT) + amountWei, MULT)

function state(): RuntimeState {
  const ownership = new Map<number, bigint>([
    [SENDER, SENDER_OWN],
    [OTHER, OTHER_OWN],
    [VALIDATOR, VALIDATOR_OWN],
  ])
  let totalCaw = 0n
  for (const own of ownership.values()) totalCaw += balanceOf(own, MULT)
  return {
    multiplier: MULT,
    totalCaw,
    capRatio: 0n,
    capLastUpdatedAt: 0n,
    ownership,
    lastBlock: 100n,
    lastLogIndex: 0,
    halted: false,
  }
}

function mockTx() {
  const current = new Map<number, string>()
  const tx: any = {
    rewardMultiplierSnapshot: { createMany: async () => ({ count: 0 }) },
    cawOwnershipSnapshot: { createMany: async ({ data }: { data: any[] }) => ({ count: data.length }) },
    cawOwnershipCurrent: {
      upsert: async ({ where, update }: any) => {
        current.set(where.tokenId, update.ownership)
        return null
      },
    },
    user: { updateMany: async () => ({ count: 1 }) },
    stakeLedgerState: { upsert: async () => null },
  }
  return { tx, current }
}

async function run(amounts: string[], recipients: number[], actionType = 6) {
  _resetForTests()
  _injectStateForTests(state())
  const { tx, current } = mockTx()
  const cb = await recordAction(tx, {
    rawAction: {
      actionType,
      senderId: SENDER,
      receiverId: 0,
      networkId: 1,
      cawonce: 1,
      text: '',
      recipients,
      amounts,
    } as any,
    validatorId: VALIDATOR,
    blockNumber: 101n,
    blockTimestamp: new Date(0),
    txHash: '0xabc',
    logIndex: 1,
    actionIndex: 0,
  })
  expect(cb, 'recordAction returned no commit callback').to.be.a('function')
  cb!()
  return { s: _peekState()!, current }
}

// Loaded in before(): the module reads NETWORK_ID when it is first loaded,
// and a static import would run ahead of the env lines above.
let recordAction: typeof import('../../../src/services/StakeLedger/index').recordAction
let _peekState: typeof import('../../../src/services/StakeLedger/index')._peekState
let _resetForTests: typeof import('../../../src/services/StakeLedger/index')._resetForTests
let _injectStateForTests: typeof import('../../../src/services/StakeLedger/index')._injectStateForTests

describe('StakeLedger: 0 amounts still round ownership like the contract', () => {
  before(async () => {
    ;({ recordAction, _peekState, _resetForTests, _injectStateForTests } = await import(
      '../../../src/services/StakeLedger/index'
    ))
  })

  it('the fixture really rounds (guards the cases below)', () => {
    expect(rewrite(SENDER_OWN)).to.not.equal(SENDER_OWN)
    expect(rewrite(VALIDATOR_OWN)).to.not.equal(VALIDATOR_OWN)
  })

  it('WITHDRAW with a 0 fee: sender and validator match the chain', async () => {
    const { s, current } = await run(['1000', '0'], [SENDER])
    // withdrawTokens(sender, 1000), then spendAndDistribute(sender, 0, 0)
    const afterWithdraw = ownershipFromBalance(balanceOf(SENDER_OWN, MULT) - 1000n * PRECISION, MULT)
    expect(s.ownership.get(SENDER)).to.equal(rewrite(afterWithdraw))
    // then addTokensToBalance(validator, 0)
    expect(s.ownership.get(VALIDATOR)).to.equal(rewrite(VALIDATOR_OWN))
    // and the stored copy agrees with memory
    expect(current.get(SENDER)).to.equal(rewrite(afterWithdraw).toString())
    expect(current.get(VALIDATOR)).to.equal(rewrite(VALIDATOR_OWN).toString())
  })

  it('a pay of 0 with a 0 fee: sender, recipient and validator match the chain', async () => {
    const { s } = await run(['0', '0'], [OTHER], 7)
    expect(s.ownership.get(SENDER)).to.equal(rewrite(SENDER_OWN))
    expect(s.ownership.get(OTHER)).to.equal(rewrite(OTHER_OWN))
    expect(s.ownership.get(VALIDATOR)).to.equal(rewrite(VALIDATOR_OWN))
  })

  it('a non-zero fee is unchanged by the fix', async () => {
    const { s } = await run(['1000', '5'], [SENDER])
    const afterWithdraw = ownershipFromBalance(balanceOf(SENDER_OWN, MULT) - 1000n * PRECISION, MULT)
    expect(s.ownership.get(SENDER)).to.equal(
      ownershipFromBalance(balanceOf(afterWithdraw, MULT) - 5n * PRECISION, MULT),
    )
    expect(s.ownership.get(VALIDATOR)).to.equal(rewrite(VALIDATOR_OWN, 5n * PRECISION))
  })

  it('an action with no amounts touches nobody else', async () => {
    const { s } = await run([], [], 2) // UNLIKE: no on-chain cost
    expect(s.ownership.get(SENDER)).to.equal(SENDER_OWN)
    expect(s.ownership.get(VALIDATOR)).to.equal(VALIDATOR_OWN)
  })
})
