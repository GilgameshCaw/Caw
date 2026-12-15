import { expect } from 'chai'
import { Interface, keccak256, hexlify } from 'ethers'
import {
  findEmbeddedPackedActions,
  readBatchCommitment,
} from '../../src/services/RawEventsGatherer/listenForRawEvents'
import { packActions } from '../../src/utils/packActions'

// processActions is permissionless, so a batch can reach CawActions through
// a wrapper contract (Multicall3, a smart-wallet executeBatch, ...). The
// ActionsProcessed log still commits to keccak256(packedActions); these
// cover finding exactly that batch inside the wrapper's calldata.
const CAW_ACTIONS = '0x00000000000000000000000000000000000caa01'
const PA = new Interface(['function processActions(uint32 validatorId, bytes packedActions, bytes sigs, uint256 withdrawFee, uint256 withdrawLzTokenAmount) payable'])
const MC = new Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])'])
const EOA = new Interface(['function executeBatch((address target, uint256 value, bytes data)[] calls) payable'])
const EV = new Interface(['event ActionsProcessed(uint32 indexed networkId, uint32 indexed validatorId, uint16 actionCount, bytes32 batchHash)'])
const SIGS = '0x0001' + '1b' + '11'.repeat(64)

function packed(senderId: number, texts: string[]): string {
  return hexlify(packActions(texts.map((text, i) => ({
    actionType: 0, senderId, receiverId: 0, receiverCawonce: 0, networkId: 1,
    cawonce: i + 1, recipients: [], amounts: [], text,
  }))))
}
function call(p: string): string {
  return PA.encodeFunctionData('processActions', [7, p, SIGS, 0, 0])
}
function commitment(p: string, count: number) {
  const log = EV.encodeEventLog('ActionsProcessed', [1, 7, count, keccak256(p)])
  return readBatchCommitment(log.data)!
}

describe('findEmbeddedPackedActions', () => {
  it('reads actionCount and batchHash from the log data', () => {
    const p = packed(5, ['0x01'])
    expect(commitment(p, 1)).to.deep.equal({ actionCount: 1, batchHash: keccak256(p).toLowerCase() })
    expect(readBatchCommitment('0x')).to.equal(null)
  })

  it('finds the batch inside a Multicall3 aggregate3', () => {
    const p = packed(202, ['0x776f726c64'])
    const input = MC.encodeFunctionData('aggregate3', [[[CAW_ACTIONS, false, call(p)]]])
    expect(findEmbeddedPackedActions(input, commitment(p, 1))).to.equal(p)
  })

  it('finds the batch two wrappers deep (executeBatch -> aggregate3)', () => {
    const p = packed(303, ['0xaa', '0xbbbb', '0xcccccc'])
    const inner = MC.encodeFunctionData('aggregate3', [[[CAW_ACTIONS, false, call(p)]]])
    const input = EOA.encodeFunctionData('executeBatch', [[[CAW_ACTIONS, 0, inner]]])
    expect(findEmbeddedPackedActions(input, commitment(p, 3))).to.equal(p)
  })

  it('picks the committed batch, not a decoy with the same action count', () => {
    const decoy = packed(404, ['0xdead'])
    const real = packed(405, ['0xbeef'])
    const input = MC.encodeFunctionData('aggregate3', [[
      [CAW_ACTIONS, true, call(decoy)],
      [CAW_ACTIONS, false, call(real)],
    ]])
    expect(findEmbeddedPackedActions(input, commitment(real, 1))).to.equal(real)
    expect(findEmbeddedPackedActions(input, commitment(decoy, 1))).to.equal(decoy)
  })

  it('returns null when the committed batch is not in the calldata', () => {
    const p = packed(505, ['0x01'])
    const other = packed(506, ['0x02'])
    const input = MC.encodeFunctionData('aggregate3', [[[CAW_ACTIONS, false, call(other)]]])
    expect(findEmbeddedPackedActions(input, commitment(p, 1))).to.equal(null)
  })
})
