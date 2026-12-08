import { expect } from 'chai'
import fs from 'node:fs'
import path from 'node:path'
import { ethers } from 'ethers'
import * as generatedAbis from '../../src/abi/generated'

/**
 * Hand-written human-readable ABI fragments for external (non-CAW) protocols
 * that intentionally do not exist in `client/src/abi/generated.ts`.
 *
 * Keyed by canonical signature (`<type> <sighash>`).
 */
const EXTERNAL_PROTOCOL_EXCLUSIONS: ReadonlyMap<string, string> = new Map([
  // Uniswap V2 Pair (ChainSyncService)
  ['function getReserves()', 'Uniswap V2 Pair'],
  ['function token0()', 'Uniswap V2 Pair'],

  // LayerZero EndpointV2 / ReceiveUln302 (LzRelayService)
  ['event PacketSent(bytes,bytes,address)', 'LayerZero EndpointV2'],
  ['function verifiable((uint32,bytes32,uint64),address)', 'LayerZero EndpointV2'],
  ['function inboundPayloadHash(address,uint32,bytes32,uint64)', 'LayerZero EndpointV2'],
  ['function lazyInboundNonce(address,uint32,bytes32)', 'LayerZero EndpointV2'],
  ['function lzReceive((uint32,bytes32,uint64),address,bytes32,bytes,bytes)', 'LayerZero EndpointV2'],
  ['function getReceiveLibrary(address,uint32)', 'LayerZero EndpointV2'],
  ['function commitVerification(bytes,bytes32)', 'LayerZero ReceiveUln302'],
])

/**
 * CAW contracts not yet exported in `client/src/abi/generated.ts`.
 * If `CawActionsERC1271` is added to `generated.ts` in the future, the
 * "no stale exclusions" assertion below will prompt removing this entry.
 */
const UNEXPORTED_CAW_CONTRACT_EXCLUSIONS: ReadonlyMap<string, string> = new Map([
  [
    'function processActionsERC1271(uint32,bytes,bytes[],bytes32[],uint256,uint256)',
    'solidity/contracts/CawActionsERC1271.sol (not exported in generated.ts)',
  ],
])

const CLIENT_ROOT = path.resolve(__dirname, '../..')
const SRC_ROOT = path.join(CLIENT_ROOT, 'src')
const GENERATED_ABI_PATH = path.join(SRC_ROOT, 'abi', 'generated.ts')
const CHAIN_SYNC_PATH = path.join(SRC_ROOT, 'services', 'ChainSyncService', 'index.ts')

interface ExtractedAbiItem {
  file: string
  raw: string
  kind: 'function' | 'event' | 'error'
  canonicalKey: string
  hash: string // 4-byte selector for function/error, 32-byte topicHash for event
}

function collectGeneratedIndex(): {
  selectors: Map<string, string[]>
  topics: Map<string, string[]>
} {
  const selectors = new Map<string, string[]>()
  const topics = new Map<string, string[]>()

  const ns: Record<string, unknown> =
    (generatedAbis as Record<string, unknown>).default &&
    typeof (generatedAbis as Record<string, unknown>).default === 'object'
      ? ((generatedAbis as Record<string, unknown>).default as Record<string, unknown>)
      : (generatedAbis as Record<string, unknown>)

  for (const [exportName, exportVal] of Object.entries(ns)) {
    if (!Array.isArray(exportVal)) continue
    const iface = new ethers.Interface(exportVal as ethers.InterfaceAbi)
    for (const frag of iface.fragments) {
      if (frag.type === 'function') {
        const fn = frag as ethers.FunctionFragment
        const list = selectors.get(fn.selector) ?? []
        list.push(`${exportName}.${fn.format('sighash')}`)
        selectors.set(fn.selector, list)
      } else if (frag.type === 'error') {
        const err = frag as ethers.ErrorFragment
        const list = selectors.get(err.selector) ?? []
        list.push(`${exportName}.error ${err.format('sighash')}`)
        selectors.set(err.selector, list)
      } else if (frag.type === 'event') {
        const ev = frag as ethers.EventFragment
        const list = topics.get(ev.topicHash) ?? []
        list.push(`${exportName}.event ${ev.format('sighash')}`)
        topics.set(ev.topicHash, list)
      }
    }
  }

  return { selectors, topics }
}

function walkSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(fullPath))
    } else if (
      /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) &&
      !entry.name.includes('.test.') &&
      !entry.name.includes('.spec.') &&
      fullPath !== GENERATED_ABI_PATH
    ) {
      results.push(fullPath)
    }
  }
  return results
}

function extractHumanReadableAbis(files: string[]): ExtractedAbiItem[] {
  const literalRegex =
    /(['"`])((?:function|event|error)\s+[A-Za-z_][A-Za-z0-9_]*\s*\([^'"`]*\)(?:[^'"`]*))\1/g
  const items: ExtractedAbiItem[] = []

  for (const filePath of files) {
    const relPath = path.relative(CLIENT_ROOT, filePath)
    const content = fs.readFileSync(filePath, 'utf8')
    for (const match of content.matchAll(literalRegex)) {
      const raw = match[2].replace(/\s+/g, ' ').trim()
      try {
        const iface = new ethers.Interface([raw])
        const frag = iface.fragments[0]
        if (!frag) continue
        if (frag.type === 'function') {
          const fn = frag as ethers.FunctionFragment
          items.push({
            file: relPath,
            raw,
            kind: 'function',
            canonicalKey: `function ${fn.format('sighash')}`,
            hash: fn.selector,
          })
        } else if (frag.type === 'error') {
          const err = frag as ethers.ErrorFragment
          items.push({
            file: relPath,
            raw,
            kind: 'error',
            canonicalKey: `error ${err.format('sighash')}`,
            hash: err.selector,
          })
        } else if (frag.type === 'event') {
          const ev = frag as ethers.EventFragment
          items.push({
            file: relPath,
            raw,
            kind: 'event',
            canonicalKey: `event ${ev.format('sighash')}`,
            hash: ev.topicHash,
          })
        }
      } catch {
        // Ignore non-ABI string literals that happen to match the broad regex
      }
    }
  }

  return items
}

function extractNetworkFeeEventAbiFromSource(): string[] {
  const src = fs.readFileSync(CHAIN_SYNC_PATH, 'utf8')
  const blockMatch = src.match(/NETWORK_FEE_EVENT_ABI\s*=\s*\[([\s\S]*?)\]\s*as const/)
  if (!blockMatch) {
    throw new Error(`Could not locate NETWORK_FEE_EVENT_ABI in ${CHAIN_SYNC_PATH}`)
  }
  const fragments: string[] = []
  const strRegex = /'((?:event|function|error)\s+[^']+)'/g
  for (const m of blockMatch[1].matchAll(strRegex)) {
    fragments.push(m[1])
  }
  return fragments
}

describe('Hand-written ABI parity with client/src/abi/generated.ts', () => {
  const { selectors, topics } = collectGeneratedIndex()
  const sourceFiles = walkSourceFiles(SRC_ROOT)
  const extracted = extractHumanReadableAbis(sourceFiles)

  it('matches every non-excluded hand-written CAW ABI selector/topicHash against generated.ts', () => {
    expect(extracted.length).to.be.greaterThan(50)

    const mismatches: string[] = []
    for (const item of extracted) {
      if (
        EXTERNAL_PROTOCOL_EXCLUSIONS.has(item.canonicalKey) ||
        UNEXPORTED_CAW_CONTRACT_EXCLUSIONS.has(item.canonicalKey)
      ) {
        continue
      }

      const found =
        item.kind === 'event' ? topics.has(item.hash) : selectors.has(item.hash)

      if (!found) {
        mismatches.push(`${item.file}: ${item.canonicalKey} (${item.hash})`)
      }
    }

    expect(
      mismatches,
      `Found hand-written ABI fragments whose selector/topicHash does not exist in generated.ts:\n${mismatches.join('\n')}`,
    ).to.deep.equal([])
  })

  it('keeps exclusion lists minimal (no stale entries and no CAW generated.ts items excluded)', () => {
    const seenKeys = new Set(extracted.map((item) => item.canonicalKey))
    const allExclusions = [
      ...EXTERNAL_PROTOCOL_EXCLUSIONS.keys(),
      ...UNEXPORTED_CAW_CONTRACT_EXCLUSIONS.keys(),
    ]

    for (const key of allExclusions) {
      expect(seenKeys.has(key), `Stale exclusion not found in client/src: ${key}`).to.equal(true)

      const iface = new ethers.Interface([key])
      const frag = iface.fragments[0]
      const inGenerated =
        frag.type === 'event'
          ? topics.has((frag as ethers.EventFragment).topicHash)
          : selectors.has((frag as ethers.FunctionFragment | ethers.ErrorFragment).selector)

      expect(
        inGenerated,
        `Exclusion exists in generated.ts and must not be excluded: ${key}`,
      ).to.equal(false)
    }
  })

  describe('ChainSyncService NETWORK_FEE_EVENT_ABI NetworkCreated regression', () => {
    const networkFeeEventAbi = extractNetworkFeeEventAbiFromSource()
    const handWrittenIface = new ethers.Interface(networkFeeEventAbi)
    const generatedIface = new ethers.Interface(
      generatedAbis.cawNetworkManagerAbi as unknown as ethers.InterfaceAbi,
    )

    it('matches CawNetworkManager.NetworkCreated topicHash exactly', () => {
      const handWrittenEvent = handWrittenIface.getEvent('NetworkCreated')
      const generatedEvent = generatedIface.getEvent('NetworkCreated')

      expect(handWrittenEvent).to.not.equal(null)
      expect(generatedEvent).to.not.equal(null)
      expect(handWrittenEvent!.topicHash).to.equal(generatedEvent!.topicHash)
    })

    it('decodes a 16-field NetworkCreated log (including tipTargetWei and tipCeilingWei)', () => {
      const generatedEvent = generatedIface.getEvent('NetworkCreated')!
      const sampleNetwork = {
        id: 7,
        storageChainEid: 40245,
        name: 'TestNet',
        feeAddress: '0x1111111111111111111111111111111111111111',
        ownerAddress: '0x2222222222222222222222222222222222222222',
        withdrawFee: 1000n,
        depositFee: 2000n,
        mintFee: 3000n,
        authFee: 4000n,
        creationBlock: 123456n,
        withdrawFeeCeiling: 10000n,
        depositFeeCeiling: 20000n,
        authFeeCeiling: 30000n,
        mintFeeCeiling: 40000n,
        tipTargetWei: 500000000000000n,
        tipCeilingWei: 1000000000000000n,
      }

      const encoded = generatedIface.encodeEventLog(generatedEvent, [
        sampleNetwork.id,
        sampleNetwork,
      ])

      const parsed = handWrittenIface.parseLog({
        topics: [...encoded.topics],
        data: encoded.data,
      })

      expect(parsed).to.not.equal(null)
      expect(parsed!.name).to.equal('NetworkCreated')
      expect(Number(parsed!.args.networkId)).to.equal(sampleNetwork.id)

      const net = parsed!.args.network
      expect(Number(net.id)).to.equal(sampleNetwork.id)
      expect(Number(net.storageChainEid)).to.equal(sampleNetwork.storageChainEid)
      expect(net.name).to.equal(sampleNetwork.name)
      expect(net.feeAddress.toLowerCase()).to.equal(sampleNetwork.feeAddress.toLowerCase())
      expect(net.ownerAddress.toLowerCase()).to.equal(sampleNetwork.ownerAddress.toLowerCase())
      expect(net.withdrawFee).to.equal(sampleNetwork.withdrawFee)
      expect(net.depositFee).to.equal(sampleNetwork.depositFee)
      expect(net.mintFee).to.equal(sampleNetwork.mintFee)
      expect(net.authFee).to.equal(sampleNetwork.authFee)
      expect(net.creationBlock).to.equal(sampleNetwork.creationBlock)
      expect(net.withdrawFeeCeiling).to.equal(sampleNetwork.withdrawFeeCeiling)
      expect(net.depositFeeCeiling).to.equal(sampleNetwork.depositFeeCeiling)
      expect(net.authFeeCeiling).to.equal(sampleNetwork.authFeeCeiling)
      expect(net.mintFeeCeiling).to.equal(sampleNetwork.mintFeeCeiling)
      expect(net.tipTargetWei).to.equal(sampleNetwork.tipTargetWei)
      expect(net.tipCeilingWei).to.equal(sampleNetwork.tipCeilingWei)
    })
  })
})
