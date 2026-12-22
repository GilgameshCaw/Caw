import assert from 'node:assert/strict'
import { ethers } from 'ethers'
import {
  DEPOSITED_ABI,
  resolveExpectedStorageChainEid,
  resolveConfiguredStorageChainEid,
  buildDepositedEventFilter,
  filterDepositedEventsForEid,
  runDepositPollTick,
  type DepositedEventLike,
  type DepositPollTickState,
} from '../../../src/services/DepositWatcher/eidFilter'

const NM_ADDR = '0x35c27e4bCC13101Acdf6418DeDEd99ccD3838075'
const BASE_SEPOLIA_EID = 40245
const ARB_SEPOLIA_EID = 40231

describe('DepositWatcher storageChainEid filter', () => {
  it('1. resolves canonical storageChainEid from CawProfile.networkManager() -> getStorageChainEid(clientId)', async () => {
    let requestedAddr: string | null = null
    let requestedClientId: number | null = null

    const eid = await resolveExpectedStorageChainEid({
      cawProfile: {
        networkManager: async () => NM_ADDR,
      },
      clientId: 7,
      getNetworkManagerContract: (addr) => {
        requestedAddr = addr
        return {
          getStorageChainEid: async (networkId: number) => {
            requestedClientId = networkId
            return BigInt(BASE_SEPOLIA_EID)
          },
        }
      },
      env: { NETWORK: 'testnet', L2_CHAIN_ID: '84532' },
    })

    assert.equal(requestedAddr, NM_ADDR)
    assert.equal(requestedClientId, 7)
    assert.equal(eid, BASE_SEPOLIA_EID)
  })

  it('2. fails closed when storageChainEid is 0 or RPC call fails (never accepts events unconditionally)', async () => {
    await assert.rejects(
      () =>
        resolveExpectedStorageChainEid({
          cawProfile: { networkManager: async () => NM_ADDR },
          clientId: 7,
          getNetworkManagerContract: () => ({
            getStorageChainEid: async () => 0n,
          }),
          env: {},
        }),
      /Invalid on-chain storageChainEid=0/,
    )

    await assert.rejects(
      () =>
        resolveExpectedStorageChainEid({
          cawProfile: {
            networkManager: async () => {
              throw new Error('RPC timeout')
            },
          },
          clientId: 7,
          getNetworkManagerContract: () => ({
            getStorageChainEid: async () => BigInt(BASE_SEPOLIA_EID),
          }),
          env: {},
        }),
      /RPC timeout/,
    )

    // Filter helpers also refuse invalid/zero expectedLzDestId
    assert.throws(
      () =>
        filterDepositedEventsForEid(
          [{ args: [7n, 1n, 100n, BigInt(BASE_SEPOLIA_EID), '0x1111111111111111111111111111111111111111'] }],
          0,
        ),
      /invalid expectedLzDestId=0/,
    )
  })

  it('3. rejects when on-chain storageChainEid contradicts local NETWORK + L2_CHAIN_ID config', async () => {
    assert.equal(
      resolveConfiguredStorageChainEid({ NETWORK: 'testnet', L2_CHAIN_ID: '84532' }),
      BASE_SEPOLIA_EID,
    )
    assert.equal(
      resolveConfiguredStorageChainEid({ NETWORK: 'testnet', L2_CHAIN_ID: '421614' }),
      ARB_SEPOLIA_EID,
    )

    await assert.rejects(
      () =>
        resolveExpectedStorageChainEid({
          cawProfile: { networkManager: async () => NM_ADDR },
          clientId: 7,
          getNetworkManagerContract: () => ({
            // On-chain says Arbitrum Sepolia, local env says Base Sepolia
            getStorageChainEid: async () => BigInt(ARB_SEPOLIA_EID),
          }),
          env: { NETWORK: 'testnet', L2_CHAIN_ID: '84532' },
        }),
      /storageChainEid mismatch/,
    )
  })

  it('4. passes topic3 expectedLzDestId to contract.filters.Deposited and drops mismatched lzDestId events in app-level filter', () => {
    const filterCalls: Array<[number, null, null, number]> = []
    const mockContract = {
      filters: {
        Deposited(cawClientId: number, tokenId: null, amount: null, lzDestId: number) {
          filterCalls.push([cawClientId, tokenId, amount, lzDestId])
          return { topics: [cawClientId, tokenId, amount, lzDestId] }
        },
      },
    }

    const filter = buildDepositedEventFilter(mockContract, 7, BASE_SEPOLIA_EID)
    assert.deepEqual(filterCalls, [[7, null, null, BASE_SEPOLIA_EID]])
    assert.deepEqual(filter, { topics: [7, null, null, BASE_SEPOLIA_EID] })

    // Simulate a provider that ignored topic3 and returned events for multiple EIDs
    const rawEvents: DepositedEventLike[] = [
      {
        args: [7n, 101n, 1000n, BigInt(ARB_SEPOLIA_EID), '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
        transactionHash: '0xbad1',
        blockNumber: 500,
      },
      {
        args: [7n, 102n, 2000n, BigInt(BASE_SEPOLIA_EID), '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        transactionHash: '0xgood1',
        blockNumber: 501,
      },
      {
        args: [7n, 103n, 3000n, 0n, '0xcccccccccccccccccccccccccccccccccccccccc'],
        transactionHash: '0xbad2',
        blockNumber: 502,
      },
    ]

    const warnings: string[] = []
    const filtered = filterDepositedEventsForEid(rawEvents, BASE_SEPOLIA_EID, (msg) => warnings.push(msg))

    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].transactionHash, '0xgood1')
    assert.equal(warnings.length, 2)
    assert.match(warnings[0], /0xbad1/)
    assert.match(warnings[1], /0xbad2/)
  })

  it('5. passes canonical single-L2 deposits through without regression', () => {
    const canonicalEvents: DepositedEventLike[] = [
      {
        args: [7n, 42n, 5_000_000_000_000_000_000n, BigInt(BASE_SEPOLIA_EID), '0xdddddddddddddddddddddddddddddddddddddddd'],
        transactionHash: '0xok1',
        blockNumber: 600,
      },
      {
        args: [7n, 43n, 1_000_000_000_000_000_000n, BASE_SEPOLIA_EID, '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'],
        transactionHash: '0xok2',
        blockNumber: 601,
      },
    ]

    const warnings: string[] = []
    const filtered = filterDepositedEventsForEid(canonicalEvents, BASE_SEPOLIA_EID, (msg) => warnings.push(msg))

    assert.equal(filtered.length, 2)
    assert.deepEqual(
      filtered.map((e) => e.transactionHash),
      ['0xok1', '0xok2'],
    )
    assert.equal(warnings.length, 0)
  })

  it('6. poll tick holds checkpoint on EID RPC error, then auto-recovers and filters on next tick', async () => {
    const state: DepositPollTickState = {
      expectedLzDestId: null,
      lastBlock: 100,
      consecutiveFailures: 0,
      behindAfterPoll: false,
    }

    let eidAttempts = 0
    const queriedFilters: Array<{ eid: number; fromBlock: number; toBlock: number }> = []
    const recordedTxHashes: string[] = []
    const savedCheckpoints: number[] = []
    const warnings: string[] = []

    const makeDeps = () => ({
      maxBlocksPerPoll: 1000,
      resolveEid: async () => {
        eidAttempts++
        if (eidAttempts === 1) {
          throw new Error('transient L1 RPC error')
        }
        return BASE_SEPOLIA_EID
      },
      getBlockNumber: async () => 120,
      queryDepositedEvents: async (eid: number, fromBlock: number, toBlock: number) => {
        queriedFilters.push({ eid, fromBlock, toBlock })
        return [
          {
            args: [7n, 201n, 500n, BigInt(ARB_SEPOLIA_EID), '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
            transactionHash: '0xwrong-eid',
            blockNumber: 110,
          },
          {
            args: [7n, 202n, 900n, BigInt(BASE_SEPOLIA_EID), '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
            transactionHash: '0xright-eid',
            blockNumber: 115,
          },
        ] as DepositedEventLike[]
      },
      processEvents: async (events: DepositedEventLike[]) => {
        for (const ev of events) {
          if (ev.transactionHash) recordedTxHashes.push(ev.transactionHash)
        }
        return false
      },
      saveCheckpoint: async (blockNumber: number) => {
        savedCheckpoints.push(blockNumber)
      },
      warnFn: (msg: string) => warnings.push(msg),
    })

    // Tick 1: EID resolution fails -> fail-closed (no query, no record, no checkpoint advance)
    await assert.rejects(() => runDepositPollTick(state, makeDeps()), /transient L1 RPC error/)
    assert.equal(state.expectedLzDestId, null)
    assert.equal(state.lastBlock, 100)
    assert.equal(queriedFilters.length, 0)
    assert.equal(recordedTxHashes.length, 0)
    assert.equal(savedCheckpoints.length, 0)

    // Tick 2: RPC recovers -> EID resolved, filtered query runs, only canonical EID recorded, checkpoint advances
    await runDepositPollTick(state, makeDeps())
    assert.equal(eidAttempts, 2)
    assert.equal(state.expectedLzDestId, BASE_SEPOLIA_EID)
    assert.equal(state.lastBlock, 120)
    assert.deepEqual(queriedFilters, [{ eid: BASE_SEPOLIA_EID, fromBlock: 101, toBlock: 120 }])
    assert.deepEqual(recordedTxHashes, ['0xright-eid'])
    assert.deepEqual(savedCheckpoints, [120])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /0xwrong-eid/)
  })

  it('7. builds a valid topic filter with real DEPOSITED_ABI and ethers.Contract (and 3-arg call throws)', async () => {
    const realContract = new ethers.Contract(ethers.ZeroAddress, DEPOSITED_ABI)
    const expectedTopic0 = realContract.interface.getEvent('Deposited')!.topicHash
    const clientId = 7
    const eids = [
      BASE_SEPOLIA_EID, // 40245 (Base Sepolia)
      ARB_SEPOLIA_EID,  // 40231 (Arbitrum Sepolia)
      30184,            // Base Mainnet
      30101,            // Ethereum Mainnet
    ]

    for (const eid of eids) {
      const filter = buildDepositedEventFilter(realContract as any, clientId, eid) as ethers.DeferredTopicFilter
      const topics = await filter.getTopicFilter()

      assert.equal(topics.length, 4)
      assert.equal(topics[0], expectedTopic0)
      assert.equal(topics[1], ethers.zeroPadValue(ethers.toBeHex(clientId), 32))
      assert.equal(topics[2], null)
      assert.equal(topics[3], ethers.zeroPadValue(ethers.toBeHex(eid), 32))
    }

    // Regression proof: the old 3-arg call passes expectedLzDestId into non-indexed `amount`
    // (ethers v6 throws lazily when DeferredTopicFilter resolves).
    await assert.rejects(
      () => (realContract.filters.Deposited as any)(clientId, null, BASE_SEPOLIA_EID).getTopicFilter(),
      /cannot filter non-indexed parameters/,
    )
  })
})
