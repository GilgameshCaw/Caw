// src/services/DepositWatcher/eidFilter.ts
//
// On-chain storageChainEid resolution and defense-in-depth filtering for
// L1 CawProfile.Deposited events. Prevents cross-chain deposits targeting
// another LayerZero EID from polluting this network's StakeLedger.

import { ethers } from 'ethers'
import { lzEids, type ChainKey, type Env } from '../../abi/deployments'

// Match the event signature emitted by L1 CawProfile.deposit() and the
// networkManager() view used to resolve this network's canonical storageChainEid.
export const DEPOSITED_ABI = [
  'event Deposited(uint32 indexed cawClientId, uint32 indexed tokenId, uint256 amount, uint32 indexed lzDestId, address depositor)',
  'function networkManager() view returns (address)',
]

export const NETWORK_MANAGER_EID_ABI = [
  'function getStorageChainEid(uint32 networkId) view returns (uint32)',
]

// Maps (NETWORK, L2_CHAIN_ID) to the corresponding chainKey in deployments.ts.
const CHAIN_ID_TO_KEY: Partial<Record<Env, Record<number, ChainKey>>> = {
  testnet: {
    11155111: 'L1',   // Sepolia
    84532:    'L2',   // Base Sepolia
    421614:   'L2b',  // Arbitrum Sepolia
  },
  mainnet: {
    1:     'L1',      // Ethereum
    8453:  'L2',      // Base
    42161: 'L2b',     // Arbitrum
  },
}

/**
 * Resolves the expected LayerZero EID from local environment variables
 * (NETWORK + L2_CHAIN_ID) via deployments.ts, when both are recognized.
 * Returns null if either is unset or unrecognized.
 */
export function resolveConfiguredStorageChainEid(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const network = env.NETWORK as Env | undefined
  const rawChainId = env.L2_CHAIN_ID
  if (!network || !rawChainId) return null

  const chainMap = CHAIN_ID_TO_KEY[network]
  if (!chainMap) return null

  const chainId = Number(rawChainId)
  if (!Number.isInteger(chainId) || chainId <= 0) return null

  const chainKey = chainMap[chainId]
  if (!chainKey) return null

  const eid = lzEids[network]?.[chainKey]
  return typeof eid === 'number' && Number.isInteger(eid) && eid > 0 ? eid : null
}

export interface ResolveStorageChainEidParams {
  cawProfile: {
    networkManager(): Promise<string>
  }
  clientId: number
  getNetworkManagerContract: (address: string) => {
    getStorageChainEid(networkId: number): Promise<bigint | number>
  }
  env?: Record<string, string | undefined>
}

/**
 * Resolves the canonical on-chain storageChainEid for `clientId` via
 * CawProfile.networkManager() -> CawNetworkManager.getStorageChainEid(clientId).
 *
 * Fail-closed: throws if the on-chain EID is missing/zero/non-integer, or if
 * it contradicts the locally configured NETWORK + L2_CHAIN_ID mapping.
 */
export async function resolveExpectedStorageChainEid(
  params: ResolveStorageChainEidParams,
): Promise<number> {
  const { cawProfile, clientId, getNetworkManagerContract, env } = params

  const nmAddress = await cawProfile.networkManager()
  if (!ethers.isAddress(nmAddress) || nmAddress === ethers.ZeroAddress) {
    throw new Error(
      `[DepositWatcher] Invalid CawNetworkManager address from CawProfile.networkManager(): ${String(nmAddress)}`,
    )
  }

  const nm = getNetworkManagerContract(nmAddress)
  const rawEid = await nm.getStorageChainEid(clientId)
  const eid = Number(rawEid)
  if (!Number.isInteger(eid) || eid <= 0) {
    throw new Error(
      `[DepositWatcher] Invalid on-chain storageChainEid=${String(rawEid)} for clientId=${clientId} (fail-closed)`,
    )
  }

  const configuredEid = resolveConfiguredStorageChainEid(env ?? process.env)
  if (configuredEid !== null && configuredEid !== eid) {
    throw new Error(
      `[DepositWatcher] storageChainEid mismatch: on-chain=${eid} vs configured=${configuredEid} ` +
      `(NETWORK=${(env ?? process.env).NETWORK}, L2_CHAIN_ID=${(env ?? process.env).L2_CHAIN_ID})`,
    )
  }

  return eid
}

export interface DepositedFilterContract {
  filters: {
    Deposited(cawClientId: number, tokenId: null, amount: null, lzDestId: number): unknown
  }
}

/**
 * Builds the RPC-level eth_getLogs filter locking both topic1 (cawClientId)
 * and topic3 (lzDestId) to this network's canonical storageChainEid.
 * Note: `amount` (3rd event parameter) is non-indexed and must be passed as null.
 */
export function buildDepositedEventFilter(
  contract: DepositedFilterContract,
  clientId: number,
  expectedLzDestId: number,
) {
  if (!Number.isInteger(expectedLzDestId) || expectedLzDestId <= 0) {
    throw new Error(
      `[DepositWatcher] Cannot build Deposited filter with invalid expectedLzDestId=${String(expectedLzDestId)}`,
    )
  }
  return contract.filters.Deposited(clientId, null, null, expectedLzDestId)
}

export interface DepositedEventLike {
  args?: readonly unknown[]
  transactionHash?: string
  blockNumber?: number
}

/**
 * Application-level defense-in-depth filter for Deposited events.
 * Drops any event whose args[3] (lzDestId) does not strictly equal
 * expectedLzDestId, protecting against providers that ignore topic3 filters.
 */
export function filterDepositedEventsForEid<T extends DepositedEventLike>(
  events: readonly T[],
  expectedLzDestId: number,
  warnFn: (message: string) => void = console.warn,
): T[] {
  if (!Number.isInteger(expectedLzDestId) || expectedLzDestId <= 0) {
    throw new Error(
      `[DepositWatcher] Refusing to filter Deposited events with invalid expectedLzDestId=${String(expectedLzDestId)}`,
    )
  }

  const matched: T[] = []
  for (const ev of events) {
    const args = ev.args
    if (!args) continue
    const lzDestId = Number(args[3])
    if (!Number.isInteger(lzDestId) || lzDestId !== expectedLzDestId) {
      warnFn(
        `[DepositWatcher] Skipping Deposited event with mismatched lzDestId=${String(args[3])} ` +
        `(expected=${expectedLzDestId}) tx=${ev.transactionHash ?? 'unknown'} block=${ev.blockNumber ?? 'unknown'}`,
      )
      continue
    }
    matched.push(ev)
  }
  return matched
}

export interface DepositPollTickState {
  expectedLzDestId: number | null
  lastBlock: number
  consecutiveFailures: number
  behindAfterPoll: boolean
}

export interface DepositPollTickDeps<T extends DepositedEventLike = DepositedEventLike> {
  maxBlocksPerPoll: number
  resolveEid: () => Promise<number>
  getBlockNumber: () => Promise<number>
  queryDepositedEvents: (expectedLzDestId: number, fromBlock: number, toBlock: number) => Promise<readonly T[]>
  processEvents: (events: T[], fromBlock: number, toBlock: number) => Promise<boolean>
  saveCheckpoint: (blockNumber: number) => Promise<void>
  onEidResolved?: (eid: number) => void
  warnFn?: (message: string) => void
}

/**
 * Executes a single DepositWatcher poll tick:
 *   1. Lazily resolves expectedLzDestId on-chain (fail-closed: throws before
 *      querying logs, recording deposits, or advancing the checkpoint).
 *   2. Queries and filters Deposited events for expectedLzDestId.
 *   3. Processes matched events and advances the checkpoint only when no
 *      recordDeposit call failed.
 */
export async function runDepositPollTick<T extends DepositedEventLike>(
  state: DepositPollTickState,
  deps: DepositPollTickDeps<T>,
): Promise<void> {
  state.behindAfterPoll = false

  if (state.expectedLzDestId === null) {
    state.expectedLzDestId = await deps.resolveEid()
    deps.onEidResolved?.(state.expectedLzDestId)
  }

  const expectedLzDestId = state.expectedLzDestId
  const currentBlock = await deps.getBlockNumber()
  if (currentBlock <= state.lastBlock) return

  const fromBlock = state.lastBlock + 1
  const toBlock = Math.min(currentBlock, fromBlock + deps.maxBlocksPerPoll - 1)
  state.behindAfterPoll = toBlock < currentBlock

  const rawEvents = await deps.queryDepositedEvents(expectedLzDestId, fromBlock, toBlock)
  const events = filterDepositedEventsForEid(rawEvents, expectedLzDestId, deps.warnFn)

  const anyFailed = await deps.processEvents(events, fromBlock, toBlock)
  if (anyFailed) {
    state.consecutiveFailures++
  } else {
    state.consecutiveFailures = 0
    state.lastBlock = toBlock
    await deps.saveCheckpoint(state.lastBlock)
  }
}
