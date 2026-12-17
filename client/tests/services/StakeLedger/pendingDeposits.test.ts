// A cross-chain deposit must reach the ledger's totalCaw at the L2 position
// where CawProfileLedger applies it (LZ packet execution), not when the L1
// Deposited event is seen. Applying it early made every communal action in
// between use a different denominator than the chain, so the multiplier
// diverged and verifyMultiplier halted the ledger.

import { expect } from 'chai'
process.env.CLIENT_ID = '1'
process.env.NETWORK_ID = process.env.NETWORK_ID || '1'

import { AbiCoder, concat, toBeHex, zeroPadValue } from 'ethers'
import {
  LZ_BUNDLE_SELECTOR,
  PACKET_DELIVERED_TOPIC,
  PACKET_SENT_TOPIC,
  findDepositPacket,
  parsePacketDelivered,
  type LogLike,
  type PendingDepositStore,
} from '../../../src/services/StakeLedger/pendingDeposits'
import {
  _injectStateForTests,
  _resetForTests,
  _setPendingDepositDepsForTests,
  applyDepositToMemory,
  applyLandedDeposits,
  queuePendingDeposit,
  type RuntimeState,
} from '../../../src/services/StakeLedger'
import { PRECISION, spendAndDistribute, ownershipFromBalance } from '../../../src/services/StakeLedger/contractMath'

const coder = AbiCoder.defaultAbiCoder()
const L1_ENDPOINT = '0x1a44076050125825900e736c501f859c50fE728c'
const L2_ENDPOINT = '0x6EDCE65403992e310A62460808c4b910D972f10f'
const CAW_PROFILE = '0x3BA577936Ff6Cfe07DC2D00e6669436C6Dace319'
const LEDGER = '0x93593A023629EB84B389770d76A81C5f982F02a9'
const SRC_EID = 40161
const E18 = 10n ** 18n

function packetSentLog(opts: { nonce: bigint; tokenId: number; amount: bigint; endpoint?: string; receiver?: string }): LogLike {
  const header = concat([
    '0x01',
    toBeHex(opts.nonce, 8),
    toBeHex(SRC_EID, 4),
    zeroPadValue(CAW_PROFILE, 32),
    toBeHex(40245, 4),
    zeroPadValue(opts.receiver ?? LEDGER, 32),
  ])
  const args = coder.encode(
    ['uint32', 'uint32', 'uint256', 'string', 'address', 'uint64', 'uint256', 'uint64', 'uint32[]', 'address[]', 'uint64[]'],
    [1, opts.tokenId, opts.amount, '', '0x0000000000000000000000000000000000000000', 0, 0, 0, [], [], []],
  )
  const message = concat([new Uint8Array(36), LZ_BUNDLE_SELECTOR, args])
  const packet = concat([header, new Uint8Array(32), message])
  return {
    address: opts.endpoint ?? L1_ENDPOINT,
    topics: [PACKET_SENT_TOPIC],
    data: coder.encode(['bytes', 'bytes', 'address'], [packet, '0x', L1_ENDPOINT]),
  }
}

function deliveredLog(nonce: bigint, blockNumber: number, index: number, receiver = LEDGER): LogLike {
  return {
    address: L2_ENDPOINT,
    topics: [PACKET_DELIVERED_TOPIC],
    data: coder.encode(['tuple(uint32,bytes32,uint64)', 'address'], [[SRC_EID, zeroPadValue(CAW_PROFILE, 32), nonce], receiver]),
    blockNumber,
    index,
  }
}

const find = (logs: LogLike[], tokenId = 7, amount = 1_000_000n * E18) =>
  findDepositPacket(logs, { endpoint: L1_ENDPOINT, sender: CAW_PROFILE, receiver: LEDGER, tokenId, amountWei: amount })

describe('StakeLedger pendingDeposits — packet matching', () => {
  it('finds the deposit packet in the L1 receipt', () => {
    const ref = find([packetSentLog({ nonce: 42n, tokenId: 7, amount: 1_000_000n * E18 })])
    expect(ref).to.deep.equal({ srcEid: SRC_EID, sender32: zeroPadValue(CAW_PROFILE, 32).toLowerCase(), nonce: '42' })
  })

  it('ignores a look-alike PacketSent from another contract, another token or another receiver', () => {
    expect(find([packetSentLog({ nonce: 1n, tokenId: 7, amount: 1_000_000n * E18, endpoint: CAW_PROFILE })])).to.equal(null)
    expect(find([packetSentLog({ nonce: 1n, tokenId: 8, amount: 1_000_000n * E18 })])).to.equal(null)
    expect(find([packetSentLog({ nonce: 1n, tokenId: 7, amount: 1n })])).to.equal(null)
    expect(find([packetSentLog({ nonce: 1n, tokenId: 7, amount: 1_000_000n * E18, receiver: CAW_PROFILE })])).to.equal(null)
  })

  it('decodes PacketDelivered', () => {
    const d = parsePacketDelivered(deliveredLog(42n, 10, 3))
    expect(d).to.deep.equal({ srcEid: SRC_EID, sender32: zeroPadValue(CAW_PROFILE, 32).toLowerCase(), nonce: '42', receiver: LEDGER.toLowerCase() })
  })
})

describe('StakeLedger pendingDeposits — applied where the chain applies them', () => {
  const T = 50_000_000n * E18
  const D = 1_000_000n * E18
  let store: PendingDepositStore
  let deliveries: LogLike[]

  function boot(lastBlock: bigint) {
    _resetForTests()
    const s: RuntimeState = {
      multiplier: PRECISION,
      totalCaw: T,
      capRatio: 0n,
      capLastUpdatedAt: 0n,
      ownership: new Map(),
      lastBlock,
      lastLogIndex: 0,
      halted: false,
    }
    _injectStateForTests(s)
    return s
  }

  beforeEach(() => {
    store = { deposits: [], scanFrom: null }
    deliveries = []
    _setPendingDepositDepsForTests({
      io: { load: async () => JSON.parse(JSON.stringify(store)), save: async (v) => { store = JSON.parse(JSON.stringify(v)) } },
      source: {
        ledger: LEDGER,
        getLogs: async (from, to) => deliveries.filter(l => BigInt(l.blockNumber!) >= from && BigInt(l.blockNumber!) <= to),
      },
      applier: async (d) => {
        await applyDepositToMemory(d.tokenId, BigInt(d.amountWei), ownershipFromBalance(BigInt(d.amountWei), PRECISION))
        return true
      },
    })
  })
  after(() => _setPendingDepositDepsForTests({ io: null, source: null, applier: null }))

  const queue = () => queuePendingDeposit({
    txHash: '0xaa', logIndex: 5, blockNumber: '900', blockTimestamp: new Date(0).toISOString(),
    tokenId: 7, amountWei: D.toString(), packet: { srcEid: SRC_EID, sender32: zeroPadValue(CAW_PROFILE, 32).toLowerCase(), nonce: '42' },
  })

  it('keeps totalCaw at the chain value until the packet lands, then applies it before the next action', async () => {
    const s = boot(100n)
    expect(await queue()).to.equal(true)
    expect(await queue()).to.equal(false) // idempotent

    // An action at L2 block 105: packet not delivered yet → nothing applied.
    expect(await applyLandedDeposits({ blockNumber: 105n, logIndex: 0 })).to.equal(0)
    expect(s.totalCaw).to.equal(T)

    // The one CAW post at 105 is costed against the chain's totalCaw.
    const sender = ownershipFromBalance(2_000_000n * E18, PRECISION)
    const cost = 5000n * E18
    const ledgerM = spendAndDistribute(sender, { multiplier: s.multiplier, totalCaw: s.totalCaw }, cost, cost).multiplier
    const chainM = spendAndDistribute(sender, { multiplier: PRECISION, totalCaw: T }, cost, cost).multiplier
    expect(ledgerM).to.equal(chainM)

    // Packet executed at L2 110:3. An event at 110:2 precedes it; 110:5 follows it.
    deliveries.push(deliveredLog(42n, 110, 3))
    expect(await applyLandedDeposits({ blockNumber: 110n, logIndex: 2 })).to.equal(0)
    expect(s.totalCaw).to.equal(T)
    expect(await applyLandedDeposits({ blockNumber: 110n, logIndex: 5 })).to.equal(1)
    expect(s.totalCaw).to.equal(T + D)
    expect(store.deposits).to.have.length(0)
  })

  it('ignores a delivery of the same nonce to another receiver', async () => {
    const s = boot(100n)
    await queue()
    deliveries.push(deliveredLog(42n, 103, 1, CAW_PROFILE))
    expect(await applyLandedDeposits({ blockNumber: 120n, logIndex: 0 })).to.equal(0)
    expect(s.totalCaw).to.equal(T)
    expect(store.deposits).to.have.length(1)
  })

  it('drops a deposit that landed before the ledger cursor (e.g. already in a reseed) instead of counting it twice', async () => {
    const s = boot(200n)
    deliveries.push(deliveredLog(42n, 150, 1))
    await queue()
    expect(await applyLandedDeposits({ blockNumber: 210n, logIndex: 0 })).to.equal(0)
    expect(s.totalCaw).to.equal(T)
    expect(store.deposits).to.have.length(0)
  })
})
