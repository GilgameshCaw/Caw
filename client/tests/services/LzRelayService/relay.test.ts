import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  computeSafeCheckpoint,
  deserializePacket,
  getPacketMapKey,
  loadState,
  matchPathway,
  processPathway,
  resolveStateFilePath,
  restorePendingPackets,
  runRelayPollCycle,
  saveState,
  serializePacket,
  type RelayState,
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

function makePacket(nonce: bigint = 1n, receiverAddress: string = RECEIVER_L2, blockNumber = 100) {
  return {
    nonce,
    srcEid: SRC_EID,
    sender32: addressToBytes32(SENDER_L1),
    senderAddress: SENDER_L1.toLowerCase(),
    dstEid: DST_EID,
    receiver32: addressToBytes32(receiverAddress),
    receiverAddress: receiverAddress.toLowerCase(),
    guid: new Uint8Array(32).fill(0xaa),
    message: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    header: new Uint8Array(81).fill(0x11),
    payloadHash: '0x' + '22'.repeat(32),
    blockNumber,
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

describe('LzRelayService durable state, watermark, and pruning', () => {
  it('round-trips pending packets older than 1024 blocks, supports legacy state JSON, and handles corrupt JSON', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-relay-test-'))
    try {
      const stateFile = path.join(tmpDir, 'nested', 'state.json')
      expect(resolveStateFilePath({ LZ_RELAY_STATE_FILE: stateFile })).to.equal(stateFile)

      const oldPacket = makePacket(1n, RECEIVER_L2, 500)
      saveState(
        {
          lastScannedBlock: 2000,
          packets: [serializePacket(oldPacket)],
        },
        stateFile,
      )

      const loaded = loadState(stateFile)
      expect(loaded.lastScannedBlock).to.equal(2000)
      expect(loaded.packets).to.have.lengthOf(1)
      const restored = deserializePacket(loaded.packets![0])
      expect(restored).to.not.equal(null)
      expect(restored!.nonce).to.equal(1n)
      expect(restored!.blockNumber).to.equal(500)
      expect(Array.from(restored!.guid)).to.deep.equal(Array.from(oldPacket.guid))
      expect(Array.from(restored!.message)).to.deep.equal(Array.from(oldPacket.message))
      expect(Array.from(restored!.header)).to.deep.equal(Array.from(oldPacket.header))

      // Legacy format { lastScannedBlock } without packets
      const legacyFile = path.join(tmpDir, 'legacy.json')
      fs.writeFileSync(legacyFile, JSON.stringify({ lastScannedBlock: 1234 }), 'utf8')
      expect(loadState(legacyFile)).to.deep.equal({ lastScannedBlock: 1234 })

      // Corrupt JSON fallback
      const corruptFile = path.join(tmpDir, 'corrupt.json')
      fs.writeFileSync(corruptFile, '{not valid json', 'utf8')
      expect(loadState(corruptFile)).to.deep.equal({ lastScannedBlock: 0 })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('writes state atomically without leaving temporary files behind', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-relay-atomic-'))
    try {
      const stateFile = path.join(tmpDir, 'relay-state.json')
      saveState({ lastScannedBlock: 100 }, stateFile)
      saveState({ lastScannedBlock: 250, packets: [serializePacket(makePacket(2n, RECEIVER_L2, 240))] }, stateFile)

      const entries = fs.readdirSync(tmpDir)
      expect(entries).to.deep.equal(['relay-state.json'])
      const loaded = loadState(stateFile)
      expect(loaded.lastScannedBlock).to.equal(250)
      expect(loaded.packets).to.have.lengthOf(1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('pins persisted watermark to minPendingBlock - 1 while advancing in-memory cursor, then advances to scannedBlock once drained', async () => {
    const pathway = makePathway()
    const pendingPacket = makePacket(1n, RECEIVER_L2, 500)
    const packetMap = new Map([[getPacketMapKey(pendingPacket), pendingPacket]])
    const savedStates: RelayState[] = []

    // Cycle 1: packet not yet verifiable -> remains pending while L1 advances to 2000
    const mockPending = createMockL2Endpoint({})
    mockPending.endpoint.inboundPayloadHash = async () => '0x' + '00'.repeat(32)
    mockPending.endpoint.verifiable = async () => false

    const cursor1 = await runRelayPollCycle({
      l1Provider: { getBlockNumber: async () => 2000, getBlock: async () => null } as any,
      l1Endpoint: { interface: {} } as any,
      l2Provider: {} as any,
      l2Endpoint: mockPending.endpoint,
      l2Signer: {} as any,
      pathways: [pathway as any],
      packetMap: packetMap as any,
      receiveLibCache: new Map(),
      lastScannedBlock: 1500,
      maxBlocksPerPoll: 1000,
      graceMs: 0,
      scanLogs: async () => [],
      onStateSaved: (s) => savedStates.push(s),
    })

    expect(cursor1).to.equal(2000)
    expect(savedStates).to.have.lengthOf(1)
    expect(savedStates[0].lastScannedBlock).to.equal(499)
    expect(savedStates[0].packets).to.have.lengthOf(1)

    // Cycle 2: packet becomes deliverable -> drains packetMap -> persisted watermark advances to 2000
    const mockReady = createMockL2Endpoint({})
    const cursor2 = await runRelayPollCycle({
      l1Provider: { getBlockNumber: async () => 2000, getBlock: async () => null } as any,
      l1Endpoint: { interface: {} } as any,
      l2Provider: {} as any,
      l2Endpoint: mockReady.endpoint,
      l2Signer: {} as any,
      pathways: [pathway as any],
      packetMap: packetMap as any,
      receiveLibCache: new Map(),
      lastScannedBlock: cursor1,
      maxBlocksPerPoll: 1000,
      graceMs: 0,
      scanLogs: async () => [],
      onStateSaved: (s) => savedStates.push(s),
    })

    expect(cursor2).to.equal(2000)
    expect(packetMap.size).to.equal(0)
    expect(savedStates).to.have.lengthOf(2)
    expect(savedStates[1].lastScannedBlock).to.equal(2000)
    expect(savedStates[1].packets).to.deep.equal([])
  })

  it('recovers ordered pathway (nonce 1 -> nonce 2) across restart after block 2000', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-relay-restart-'))
    try {
      const stateFile = path.join(tmpDir, 'state.json')
      const pathway = makePathway()
      const pkt1 = makePacket(1n, RECEIVER_L2, 500)
      const pkt2 = makePacket(2n, RECEIVER_L2, 1950)
      const mapBeforeRestart = new Map([
        [getPacketMapKey(pkt1), pkt1],
        [getPacketMapKey(pkt2), pkt2],
      ])

      // Persist durable state at block 2000 with nonce 1 still pending
      saveState(
        {
          lastScannedBlock: computeSafeCheckpoint(2000, mapBeforeRestart),
          packets: [serializePacket(pkt1), serializePacket(pkt2)],
        },
        stateFile,
      )

      // Simulate restart: load state and restore packetMap
      const loaded = loadState(stateFile)
      expect(loaded.lastScannedBlock).to.equal(499)
      const mapAfterRestart = new Map<string, any>()
      for (const raw of loaded.packets ?? []) {
        const p = deserializePacket(raw)
        if (p) mapAfterRestart.set(getPacketMapKey(p), p)
      }

      const deliveredNonces: bigint[] = []
      const mock = createMockL2Endpoint({})
      mock.endpoint.lzReceive = async (origin: { nonce: bigint }) => {
        deliveredNonces.push(origin.nonce)
        return { hash: `0xtx_${origin.nonce}`, wait: async () => ({ hash: `0xtx_${origin.nonce}`, gasUsed: 100_000n }) }
      }

      await processPathway(
        pathway as any,
        {} as any,
        mock.endpoint,
        {} as any,
        mapAfterRestart,
        new Map(),
        0,
      )

      expect(deliveredNonces).to.deep.equal([1n, 2n])
      expect(mapAfterRestart.size).to.equal(0)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('prunes already-delivered packets (nonce <= lazyInboundNonce) and recovers watermark', async () => {
    const pathway = makePathway()
    const stalePkt1 = makePacket(1n, RECEIVER_L2, 500)
    const packetMap = new Map([[getPacketMapKey(stalePkt1), stalePkt1]])
    const savedStates: RelayState[] = []

    const mock = createMockL2Endpoint({})
    // External relayer already delivered nonce 1
    mock.endpoint.lazyInboundNonce = async () => 1n

    await runRelayPollCycle({
      l1Provider: { getBlockNumber: async () => 2000, getBlock: async () => null } as any,
      l1Endpoint: { interface: {} } as any,
      l2Provider: {} as any,
      l2Endpoint: mock.endpoint,
      l2Signer: {} as any,
      pathways: [pathway as any],
      packetMap: packetMap as any,
      receiveLibCache: new Map(),
      lastScannedBlock: 2000,
      maxBlocksPerPoll: 1000,
      graceMs: 0,
      scanLogs: async () => [],
      onStateSaved: (s) => savedStates.push(s),
    })

    expect(packetMap.size).to.equal(0)
    expect(mock.getLzReceiveCalls()).to.equal(0)
    expect(savedStates).to.have.lengthOf(1)
    expect(savedStates[0].lastScannedBlock).to.equal(2000)
    expect(savedStates[0].packets).to.deep.equal([])
  })

  it('persists updated state when L1 is idle (currentBlock <= lastScannedBlock) but queued packets drain', async () => {
    const pathway = makePathway()
    const pkt = makePacket(1n, RECEIVER_L2, 400)
    const packetMap = new Map([[getPacketMapKey(pkt), pkt]])
    const savedStates: RelayState[] = []
    const mock = createMockL2Endpoint({})

    const nextCursor = await runRelayPollCycle({
      l1Provider: { getBlockNumber: async () => 500, getBlock: async () => null } as any,
      l1Endpoint: { interface: {} } as any,
      l2Provider: {} as any,
      l2Endpoint: mock.endpoint,
      l2Signer: {} as any,
      pathways: [pathway as any],
      packetMap: packetMap as any,
      receiveLibCache: new Map(),
      lastScannedBlock: 500,
      maxBlocksPerPoll: 100,
      graceMs: 0,
      scanLogs: async () => [],
      onStateSaved: (s) => savedStates.push(s),
    })

    expect(nextCursor).to.equal(500)
    expect(packetMap.size).to.equal(0)
    expect(savedStates).to.have.lengthOf(1)
    expect(savedStates[0]).to.deep.equal({
      lastScannedBlock: 500,
      packets: [],
    })
  })

  it('ignores packets belonging to unknown/removed pathways on restore so they cannot pin the watermark', () => {
    const pathway = makePathway()
    const knownPkt = makePacket(2n, RECEIVER_L2, 1000)
    const unknownPkt = makePacket(1n, OTHER_RECEIVER_L2, 100)
    const packetMap = new Map<string, any>()

    const restoredCount = restorePendingPackets(
      {
        lastScannedBlock: 1500,
        packets: [serializePacket(unknownPkt), serializePacket(knownPkt)],
      },
      [pathway as any],
      packetMap,
    )

    expect(restoredCount).to.equal(1)
    expect(packetMap.size).to.equal(1)
    expect(packetMap.has(getPacketMapKey(knownPkt))).to.equal(true)
    expect(packetMap.has(getPacketMapKey(unknownPkt))).to.equal(false)
    // Watermark is pinned to knownPkt (999), NOT unknownPkt (99)
    expect(computeSafeCheckpoint(1500, packetMap)).to.equal(999)
  })
})
