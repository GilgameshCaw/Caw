import { expect } from 'chai'
import { Interface, keccak256, hexlify } from 'ethers'
import { packActions } from '../../src/utils/packActions'
import {
  readReceiptContext,
  batchKeyBase,
  batchRejections,
  findEmbeddedCall,
  readBatchCommitment,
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
function rejected(index: number, senderId: number, cawonce: number, address = CAW_ACTIONS) {
  const { topics, data } = EV.encodeEventLog('ActionRejected', [senderId, cawonce, '0x'])
  return { address, topics, data, index }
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
    const keys = (i: number) => batchRejections(ctx, i, CAW_ACTIONS).map(r => `${r.senderId}:${r.cawonce}`)
    expect(keys(1)).to.deep.equal(['10:1'])
    expect(keys(3)).to.deep.equal(['10:2'])
  })

  it('keeps every rejection of the tx for a single batch, as before', () => {
    const ctx = readReceiptContext({ logs: [rejected(0, 10, 1), processed(1, 2), rejected(2, 10, 2)] }, EMITTERS)
    expect(batchRejections(ctx, 1, CAW_ACTIONS).map(r => `${r.senderId}:${r.cawonce}`)).to.deep.equal(['10:1', '10:2'])
  })

  it('ignores ActionRejected logs from other contracts', () => {
    const ctx = readReceiptContext({ logs: [rejected(0, 10, 1, OTHER), rejected(1, 10, 2), processed(2, 2)] }, EMITTERS)
    expect(batchRejections(ctx, 2, CAW_ACTIONS).map(r => r.cawonce)).to.deep.equal([2])
  })
})

// A wrapper that forwards safeProcessActions as-is still carries the sigs,
// so rejections in its batch can be placed by position like a direct call.
describe('RawEventsGatherer / call forwarded by a wrapper', () => {
  const PA = new Interface([
    'function safeProcessActions(uint32 validatorId, bytes packedActions, bytes sigs, uint256 withdrawFee, uint256 withdrawLzTokenAmount) payable returns (uint256 successCount, bytes[] rejections)',
  ])
  const MC = new Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])'])
  const SIGS_A = '0x0001' + '0001' + '1b' + '11'.repeat(64)
  const SIGS_B = '0x0001' + '0001' + '1c' + '22'.repeat(64)
  const packed = (senderId: number) => hexlify(packActions([{
    actionType: 0, senderId, receiverId: 0, receiverCawonce: 0, networkId: 1,
    cawonce: 1, recipients: [], amounts: [], text: '0x01',
  }]))
  const commit = (p: string) => readBatchCommitment(EV.encodeEventLog('ActionsProcessed', [1, 7, 1, keccak256(p)]).data)!
  const call = (p: string, sigs: string) => PA.encodeFunctionData('safeProcessActions', [7, p, sigs, 0, 0])

  it('finds the forwarded call and its sigs inside aggregate3', () => {
    const p = packed(42)
    const input = MC.encodeFunctionData('aggregate3', [[[CAW_ACTIONS, false, call(p, SIGS_A)]]])
    const found = findEmbeddedCall(input, commit(p), CAW_ACTIONS)
    expect(found).to.deep.include({ name: 'safeProcessActions', validatorId: 7, sigs: SIGS_A })
  })

  it('picks the call whose batch matches the event, not another call', () => {
    const p = packed(42)
    const other = packed(43)
    const input = MC.encodeFunctionData('aggregate3', [[[CAW_ACTIONS, true, call(other, SIGS_B)], [CAW_ACTIONS, false, call(p, SIGS_A)]]])
    expect(findEmbeddedCall(input, commit(p), CAW_ACTIONS)?.sigs).to.equal(SIGS_A)
  })

  it('gives up when two calls carry the batch with different sigs', () => {
    const p = packed(42)
    const input = MC.encodeFunctionData('aggregate3', [[[CAW_ACTIONS, true, call(p, SIGS_B)], [CAW_ACTIONS, false, call(p, SIGS_A)]]])
    expect(findEmbeddedCall(input, commit(p), CAW_ACTIONS)).to.equal(null)
  })
})