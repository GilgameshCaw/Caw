import { expect } from 'chai'
import {
  refreshPeers,
  _resetInstanceRegistryStateForTest,
} from '../../src/services/InstanceRegistryService'

interface GetLogsCall {
  fromBlock: number
  toBlock: number
}

function makeMockProvider(blockSequence: number[], deployBlock = 50) {
  let idx = 0
  const getLogsCalls: GetLogsCall[] = []

  const provider = {
    async getBlockNumber(): Promise<number> {
      const bn = blockSequence[Math.min(idx, blockSequence.length - 1)]
      idx++
      return bn
    },
    async getCode(_address: string, blockTag?: number | string): Promise<string> {
      if (typeof blockTag === 'number' && blockTag < deployBlock) return '0x'
      return '0x6001'
    },
    async getLogs(filter: { fromBlock: number; toBlock: number }): Promise<any[]> {
      getLogsCalls.push({ fromBlock: filter.fromBlock, toBlock: filter.toBlock })
      return []
    },
  } as any

  return { provider, getLogsCalls }
}

describe('InstanceRegistryService.refreshPeers safeHead (mock RPC)', () => {
  const MANAGER_ADDR = '0x0000000000000000000000000000000000000001'
  let prevL1Confirmations: string | undefined

  beforeEach(() => {
    prevL1Confirmations = process.env.L1_CONFIRMATIONS
    process.env.L1_CONFIRMATIONS = '2'
    _resetInstanceRegistryStateForTest()
  })

  afterEach(() => {
    if (prevL1Confirmations === undefined) {
      delete process.env.L1_CONFIRMATIONS
    } else {
      process.env.L1_CONFIRMATIONS = prevL1Confirmations
    }
    _resetInstanceRegistryStateForTest()
  })

  it('1) cold start caps scanLogsBackward getLogs at safeHead (toBlock <= 98 when head=100)', async () => {
    const { provider, getLogsCalls } = makeMockProvider([100])

    await refreshPeers(provider, MANAGER_ADDR, 1)

    expect(getLogsCalls.length).to.be.greaterThan(0)
    for (const call of getLogsCalls) {
      expect(call.toBlock).to.be.at.most(98)
    }
    expect(getLogsCalls[0]).to.deep.equal({ fromBlock: 50, toBlock: 98 })
  })

  it('2) warm incremental scan queries fromBlock=99 toBlock=103 when head advances to 105', async () => {
    const { provider, getLogsCalls } = makeMockProvider([100, 105])

    await refreshPeers(provider, MANAGER_ADDR, 1)
    getLogsCalls.length = 0

    await refreshPeers(provider, MANAGER_ADDR, 1)

    expect(getLogsCalls).to.deep.equal([{ fromBlock: 99, toBlock: 103 }])
  })

  it('3) preserves monotonic cursor across lagging RPC head (101 -> safeHead 99) and resumes at 104..104 on head 106', async () => {
    const { provider, getLogsCalls } = makeMockProvider([100, 105, 101, 106])

    // Tick 1: cold start at head=100 -> safeHead=98
    await refreshPeers(provider, MANAGER_ADDR, 1)
    // Tick 2: warm scan at head=105 -> safeHead=103 (lastScannedBlock becomes 103)
    await refreshPeers(provider, MANAGER_ADDR, 1)
    getLogsCalls.length = 0

    // Tick 3: lagging RPC returns head=101 -> safeHead=99 < lastScannedBlock=103
    await refreshPeers(provider, MANAGER_ADDR, 1)
    expect(getLogsCalls).to.deep.equal([])

    // Tick 4: RPC recovers to head=106 -> safeHead=104; must scan 104..104 (not 100..104)
    await refreshPeers(provider, MANAGER_ADDR, 1)
    expect(getLogsCalls).to.deep.equal([{ fromBlock: 104, toBlock: 104 }])
  })
})
