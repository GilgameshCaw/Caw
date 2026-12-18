import { expect } from 'chai'
import { Interface } from 'ethers'
import {
  readReceiptContext,
  batchKeyBase,
  batchRejectedKeys,
} from '../../src/services/RawEventsGatherer/listenForRawEvents'

// A tx sent through a wrapper contract can call CawActions more than once,
// so its receipt can hold several ActionsProcessed logs. RawEvent keys are
// (blockNumber, logIndex, transactionHash) with logIndex = the log's index +
// the action's position in its batch. These cover keeping each batch's key
// range apart and giving each batch only its own ActionRejected logs.

const CAW_ACTIONS = '0x00000000000000000000000000000000000caa01'
const OTHER = '0x00000000000000000000000000000000000bad00'
const EMITTERS = new Set([CAW_ACTIONS])
const EV = new Interface([
  'event ActionsProcessed(uint32 indexed networkId, uint32 indexed validatorId, uint16 actionCount, bytes32 batchHash)',
  'event ActionRejected(uint32 senderId, uint32 cawonce, bytes reason)',
])

function processed(index: number, actionCount: number, address = CAW_ACTIONS) {
  const { topics, data } = EV.encodeEventLog('ActionsProcessed', [1, 7, actionCount, '0x' + '22'.repeat(32)])
  return { address, topics, data, index }
}
function rejected(index: number, senderId: number, cawonce: number) {
  const { topics, data } = EV.encodeEventLog('ActionRejected', [senderId, cawonce, '0x'])
  return { address: CAW_ACTIONS, topics, data, index }
}
/** Every RawEvent logIndex the tx's batches produce, batch by batch. */
function keysOf(logs: any[]): number[][] {
  const ctx = readReceiptContext({ logs }, EMITTERS)
  return ctx.batches!.map(b => {
    const base = batchKeyBase(ctx, b.index)
    return Array.from({ length: b.actionCount }, (_, i) => base + i)
  })
}

describe('RawEventsGatherer / batches sharing one tx', () => {
  it('keeps a lone batch at its own log index (keys already stored do not move)', () => {
    expect(keysOf([processed(5, 3)])).to.deep.equal([[5, 6, 7]])
  })

  it('moves a second batch past the first when their ranges would overlap', () => {
    // 2 actions at log 0 use 0..1; the next batch's log is 1.
    expect(keysOf([processed(0, 2), processed(1, 1)])).to.deep.equal([[0, 1], [2]])
  })

  it('leaves a later batch alone when there is no overlap', () => {
    expect(keysOf([processed(0, 1), processed(4, 2)])).to.deep.equal([[0], [4, 5]])
  })

  it('carries the shift through three batches', () => {
    const keys = keysOf([processed(2, 3), processed(3, 2), processed(4, 1)])
    expect(keys).to.deep.equal([[2, 3, 4], [5, 6], [7]])
    expect(new Set(keys.flat()).size).to.equal(6)
  })

  it('ignores ActionsProcessed logs from other contracts', () => {
    const logs = [processed(0, 2), processed(1, 9, OTHER), processed(2, 1)]
    expect(keysOf(logs)).to.deep.equal([[0, 1], [2]])
  })

  it('falls back to the log index when the receipt has no log indexes', () => {
    const ctx = readReceiptContext({ logs: [{ ...processed(0, 2), index: undefined }] }, EMITTERS)
    expect(ctx.batches).to.equal(null)
    expect(batchKeyBase(ctx, 3)).to.equal(3)
  })

  it('gives each batch only the rejections logged since the previous batch', () => {
    // Batch A (log 1) rejected 10:1; batch B (log 3) rejected 10:2.
    const ctx = readReceiptContext({ logs: [
      rejected(0, 10, 1), processed(1, 2), rejected(2, 10, 2), processed(3, 2),
    ] }, EMITTERS)
    expect([...batchRejectedKeys(ctx, 1)]).to.deep.equal(['10:1'])
    expect([...batchRejectedKeys(ctx, 3)]).to.deep.equal(['10:2'])
  })

  it('keeps every rejection of the tx for a single batch, as before', () => {
    const ctx = readReceiptContext({ logs: [rejected(0, 10, 1), processed(1, 2), rejected(2, 10, 2)] }, EMITTERS)
    expect([...batchRejectedKeys(ctx, 1)].sort()).to.deep.equal(['10:1', '10:2'])
  })
})
