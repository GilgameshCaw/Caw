import { expect } from 'chai'
import { Contract, Interface, zeroPadValue, toBeHex } from 'ethers'
import type { Log } from 'ethers'
import { liveActionsProcessedFilter } from '../../src/services/RawEventsGatherer/listenForRawEvents'

// The live poll used to ask only for ActionsProcessed logs whose indexed
// networkId was our own. The historical scan asks for every network's, and
// the rest of the pipeline (StakeLedger, cross-client likes/follows/tips)
// needs every network's. These tests run the poll's filter through a fake
// provider that matches topics the way an RPC node does.

const ABI = ['event ActionsProcessed(uint32 indexed networkId, uint32 indexed validatorId, uint16 actionCount, bytes32 batchHash)']
const iface = new Interface(ABI)
const ADDRESS = '0x00000000000000000000000000000000000ca770'

function makeLog(networkId: number, blockNumber: number, index: number): any {
  const { data, topics } = iface.encodeEventLog('ActionsProcessed', [networkId, 99, 1, '0x' + '11'.repeat(32)])
  return {
    address: ADDRESS, data, topics, blockNumber, index, logIndex: index,
    blockHash: '0x' + toBeHex(blockNumber, 32).slice(2), transactionHash: '0x' + toBeHex(blockNumber * 100 + index, 32).slice(2),
    transactionIndex: 0, removed: false,
  }
}

// Two batches in the polled range: one from our network (1), one from another network (2).
const CHAIN_LOGS = [makeLog(1, 10, 0), makeLog(2, 11, 0)]

function topicMatches(want: null | string | string[] | undefined, have: string | undefined): boolean {
  if (want == null) return true
  if (have == null) return false
  const wants = Array.isArray(want) ? want : [want]
  return wants.some(w => w.toLowerCase() === have.toLowerCase())
}

// Minimal provider: eth_getLogs semantics (address + positional topic match + block range).
const fakeProvider: any = {
  provider: null as any,
  async getLogs(filter: any): Promise<Log[]> {
    const topics: Array<null | string | string[]> = filter.topics ?? []
    return CHAIN_LOGS.filter(l =>
      l.address.toLowerCase() === String(filter.address).toLowerCase() &&
      l.blockNumber >= Number(filter.fromBlock) && l.blockNumber <= Number(filter.toBlock) &&
      topics.every((t, i) => topicMatches(t, l.topics[i])),
    ) as any
  },
}
fakeProvider.provider = fakeProvider

describe('RawEventsGatherer / live poll filter', () => {
  const contract = new Contract(ADDRESS, ABI, fakeProvider)

  it('a networkId-scoped filter (the old poll) drops other networks\' batches', async () => {
    // Control: shows the fake provider filters on the indexed networkId topic.
    const logs = await contract.queryFilter(contract.filters.ActionsProcessed(1), 0, 20)
    expect(logs.map(l => l.blockNumber)).to.deep.equal([10])
  })

  it('the live poll filter returns every network\'s batches, like the historical scan', async () => {
    const logs = await contract.queryFilter(liveActionsProcessedFilter(contract), 0, 20)
    expect(logs.map(l => l.blockNumber)).to.deep.equal([10, 11])
    const networks = logs.map(l => Number(iface.parseLog(l as any)!.args.networkId))
    expect(networks).to.deep.equal([1, 2])
  })

  it('puts no networkId topic in the RPC request', async () => {
    const topics = await liveActionsProcessedFilter(contract).getTopicFilter()
    expect(topics[0]).to.equal(iface.getEvent('ActionsProcessed')!.topicHash)
    expect(topics.slice(1).every(t => t == null)).to.equal(true)
  })
})
