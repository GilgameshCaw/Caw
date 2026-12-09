import { expect } from 'chai'
import {
  matchPathway,
  processPathway,
  runRelayPollCycle,
} from '../../../src/services/LzRelayService/index'

const SENDER_L1 = '0x1111111111111111111111111111111111111111'
const RECEIVER_L2 = '0x2222222222222222222222222222222222222222'
const OTHER_RECEIVER_L2 = '0x3333333333333333333333333333333333333333'
const RECEIVE_LIB = '0x4444444444444444444444444444444444444444'
const SRC_EID = 40161
const DST_EID = 40245

function addressToBytes32(addr: string): string {
  return '0x' + addr.toLowerCase().replace(/^0x/, '').padStart(64, '0')
}

function makePathway() {
  return {
    label: 'TestPathway',
    senderL1: SENDER_L1,
    receiverL2: RECEIVER_L2,
    srcEid: SRC_EID,
    dstEid: DST_EID,
  }
}

function makePacket(nonce: bigint = 1n, receiverAddress: string = RECEIVER_L2) {
  return {
    nonce,
    srcEid: SRC_EID,
    sender32: addressToBytes32(SENDER_L1),
    senderAddress: SENDER_L1.toLowerCase(),
    dstEid: DST_EID,
    receiverAddress: receiverAddress.toLowerCase(),
    guid: new Uint8Array(32).fill(0xaa),
    message: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    header: new Uint8Array(81).fill(0x11),
    payloadHash: '0x' + '22'.repeat(32),
    blockNumber: 100,
    blockTimestamp: Math.floor(Date.now() / 1000) - 3600,
  }
}

function makeMapKey(packet: ReturnType<typeof makePacket>): string {
  return `${packet.srcEid}:${packet.sender32}:${packet.receiverAddress}:${packet.nonce}`
}

function createMockL2Endpoint(opts: {
  estimateGas?: () => Promise<bigint>
  onLzReceive?: (overrides: any) => void
}) {
  let lzReceiveCalls = 0
  let lastOverrides: any = null

  const lzReceiveFn: any = async (
    _origin: any,
    _receiver: string,
    _guid: string,
    _message: string,
    _extraData: string,
    overrides: any,
  ) => {
    lzReceiveCalls++
    lastOverrides = overrides
    opts.onLzReceive?.(overrides)
    return {
      hash: '0xlzreceive_tx',
      wait: async () => ({ hash: '0xlzreceive_tx', gasUsed: 123_456n }),
    }
  }
  if (opts.estimateGas) {
    lzReceiveFn.estimateGas = opts.estimateGas
  }

  const endpoint: any = {
    getReceiveLibrary: async () => [RECEIVE_LIB],
    lazyInboundNonce: async () => 0n,
    // Already committed (non-zero payloadHash) so processPathway goes straight to lzReceive
    inboundPayloadHash: async () => '0x' + 'ff'.repeat(32),
    verifiable: async () => true,
    lzReceive: lzReceiveFn,
  }

  return {
    endpoint,
    getLzReceiveCalls: () => lzReceiveCalls,
    getLastOverrides: () => lastOverrides,
  }
}

describe('LzRelayService gas limit, poll stall, and receiverL2 filter', () => {
  it('uses dynamic estimateGas with +20% margin (3_000_000n for 2_500_000n and 4_260_000n for cold 3_550_000n bundle) instead of hardcoded 500_000', async () => {
    const pathway = makePathway()
    const packet = makePacket(1n)
    const packetMap = new Map([[makeMapKey(packet), packet]])
    const receiveLibCache = new Map<string, string>()

    const mock = createMockL2Endpoint({
      estimateGas: async () => 2_500_000n,
    })

    await processPathway(
      pathway as any,
      {} as any,
      mock.endpoint,
      {} as any,
      packetMap as any,
      receiveLibCache,
      0,
    )

    expect(mock.getLzReceiveCalls()).to.equal(1)
    expect(mock.getLastOverrides()?.gasLimit).to.equal(3_000_000n)
    expect(packetMap.size).to.equal(0)

    // Cold-state bundle (~3.55M gas, +20% = 4.26M) passes through without cap truncation
    const coldPacket = makePacket(1n)
    const coldMap = new Map([[makeMapKey(coldPacket), coldPacket]])
    const coldMock = createMockL2Endpoint({ estimateGas: async () => 3_550_000n })
    await processPathway(
      pathway as any,
      {} as any,
      coldMock.endpoint,
      {} as any,
      coldMap as any,
      new Map(),
      0,
    )
    expect(coldMock.getLzReceiveCalls()).to.equal(1)
    expect(coldMock.getLastOverrides()?.gasLimit).to.equal(4_260_000n)
  })

  it('clamps estimated gasLimit to [500_000n, 5_000_000n]', async () => {
    const pathway = makePathway()

    // Upper clamp first so Base FAIL is a clear value mismatch (500_000 vs 5_000_000n):
    // 4_500_000n * 1.2 = 5_400_000n -> clamped to 5_000_000n
    const highPacket = makePacket(1n)
    const highMap = new Map([[makeMapKey(highPacket), highPacket]])
    const highMock = createMockL2Endpoint({ estimateGas: async () => 4_500_000n })
    await processPathway(
      pathway as any,
      {} as any,
      highMock.endpoint,
      {} as any,
      highMap as any,
      new Map(),
      0,
    )
    expect(highMock.getLastOverrides()?.gasLimit).to.equal(5_000_000n)

    // Lower clamp: 200_000n * 1.2 = 240_000n -> clamped to 500_000n
    const lowPacket = makePacket(1n)
    const lowMap = new Map([[makeMapKey(lowPacket), lowPacket]])
    const lowMock = createMockL2Endpoint({ estimateGas: async () => 200_000n })
    await processPathway(
      pathway as any,
      {} as any,
      lowMock.endpoint,
      {} as any,
      lowMap as any,
      new Map(),
      0,
    )
    expect(lowMock.getLastOverrides()?.gasLimit).to.equal(500_000n)
  })

  it('aborts without sending lzReceive when raw estimateGas exceeds MAX_LZ_RECEIVE_GAS_LIMIT (5_500_000n)', async () => {
    const pathway = makePathway()
    const packet = makePacket(1n)
    const mapKey = makeMapKey(packet)
    const packetMap = new Map([[mapKey, packet]])

    const mock = createMockL2Endpoint({
      estimateGas: async () => 5_500_000n,
    })

    await processPathway(
      pathway as any,
      {} as any,
      mock.endpoint,
      {} as any,
      packetMap as any,
      new Map(),
      0,
    )

    expect(mock.getLzReceiveCalls()).to.equal(0)
    expect(packetMap.has(mapKey)).to.equal(true)
  })

  it('falls back to FALLBACK_LZ_RECEIVE_GAS_LIMIT (4_500_000n) when estimateGas is undefined', async () => {
    const pathway = makePathway()
    const packet = makePacket(1n)
    const packetMap = new Map([[makeMapKey(packet), packet]])

    const mock = createMockL2Endpoint({}) // no estimateGas method
    await processPathway(
      pathway as any,
      {} as any,
      mock.endpoint,
      {} as any,
      packetMap as any,
      new Map(),
      0,
    )

    expect(mock.getLzReceiveCalls()).to.equal(1)
    expect(mock.getLastOverrides()?.gasLimit).to.equal(4_500_000n)
    expect(packetMap.size).to.equal(0)
  })

  it('does not call lzReceive and keeps packet queued when estimateGas reverts', async () => {
    const pathway = makePathway()
    const packet = makePacket(1n)
    const mapKey = makeMapKey(packet)
    const packetMap = new Map([[mapKey, packet]])

    const mock = createMockL2Endpoint({
      estimateGas: async () => {
        throw new Error('execution reverted: InsufficientBalance')
      },
    })

    await processPathway(
      pathway as any,
      {} as any,
      mock.endpoint,
      {} as any,
      packetMap as any,
      new Map(),
      0,
    )

    expect(mock.getLzReceiveCalls()).to.equal(0)
    expect(packetMap.has(mapKey)).to.equal(true)
  })

  it('still runs processPathway for queued packets when L1 currentBlock <= lastScannedBlock (without calling scanLogs)', async () => {
    const pathway = makePathway()
    const packet = makePacket(1n)
    const packetMap = new Map([[makeMapKey(packet), packet]])
    const mock = createMockL2Endpoint({ estimateGas: async () => 1_000_000n })

    let scanLogsCalls = 0
    const nextLastScanned = await runRelayPollCycle({
      l1Provider: {
        getBlockNumber: async () => 500,
        getBlock: async () => null,
      } as any,
      l1Endpoint: { interface: { parseLog: () => null } } as any,
      l2Provider: {} as any,
      l2Endpoint: mock.endpoint,
      l2Signer: {} as any,
      pathways: [pathway as any],
      packetMap: packetMap as any,
      receiveLibCache: new Map(),
      lastScannedBlock: 500, // currentBlock <= lastScannedBlock
      maxBlocksPerPoll: 100,
      graceMs: 0,
      scanLogs: async () => {
        scanLogsCalls++
        return []
      },
    })

    expect(scanLogsCalls).to.equal(0)
    expect(nextLastScanned).to.equal(500)
    expect(mock.getLzReceiveCalls()).to.equal(1)
    expect(packetMap.size).to.equal(0)
  })

  it('filters packets by receiverL2 case-insensitively in matchPathway', () => {
    const pathway = makePathway()

    const wrongReceiver = matchPathway([pathway as any], {
      senderAddress: SENDER_L1,
      receiverAddress: OTHER_RECEIVER_L2,
      srcEid: SRC_EID,
      dstEid: DST_EID,
    })
    expect(wrongReceiver).to.equal(undefined)

    const matchingMixedCase = matchPathway([pathway as any], {
      senderAddress: SENDER_L1.toUpperCase().replace('0X', '0x'),
      receiverAddress: RECEIVER_L2.toUpperCase().replace('0X', '0x'),
      srcEid: SRC_EID,
      dstEid: DST_EID,
    })
    expect(matchingMixedCase).to.equal(pathway)
  })
})
