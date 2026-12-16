import assert from 'node:assert/strict'
import { Interface, keccak256, solidityPacked, toUtf8Bytes } from 'ethers'
import {
  clearArchiveDecodeCache,
  decodeArchiveSubmissionFromTx,
  decodeArchiveSubmissionFromTxDetailed,
  matchesArchiveCommitments,
  rebuildSubmitterView,
  type ArchiveSubmissionExpected,
} from '../../../src/services/ValidatorService/index'

const ARCHIVE_SUBMIT_IFACE = new Interface([
  'function submitReplication(uint32 networkId, uint256 startCheckpointId, uint256 endCheckpointId, bytes packedActions, bytes32[] r, bytes32 merkleRoot, bytes32 entryHash)',
])

const WRAPPER_IFACE = new Interface([
  'function execute(address target, bytes data)',
  'function attack()',
])

/** Build minimal valid packedActions bytes for `count` empty actions (25 bytes each). */
function buildMinimalPackedActions(count: number): string {
  const buf = new Uint8Array(2 + count * 25)
  buf[0] = (count >> 8) & 0xff
  buf[1] = count & 0xff
  return '0x' + Buffer.from(buf).toString('hex')
}

function makeExpected(packedActions: string, r: string[], entryHash: string): ArchiveSubmissionExpected {
  return {
    packedHash: keccak256(packedActions),
    rHash: keccak256(solidityPacked(['bytes32[]'], [r])),
    entryHash,
  }
}

describe('WRP-01: decodeArchiveSubmissionFromTx 3-tier fallback & commitment verification', () => {
  beforeEach(() => {
    clearArchiveDecodeCache()
  })
  const archiveAddr = '0x1111111111111111111111111111111111111111'
  const otherAddr = '0x2222222222222222222222222222222222222222'
  const entryHash = '0x' + '00'.repeat(32)
  const packedActions = buildMinimalPackedActions(32)
  const r = Array.from({ length: 32 }, (_, i) => keccak256(toUtf8Bytes(`r-${i}`)))
  const fraudulentRoot = keccak256(toUtf8Bytes('fraudulent-merkle-root'))
  const expected = makeExpected(packedActions, r, entryHash)

  const innerSubmitCalldata = ARCHIVE_SUBMIT_IFACE.encodeFunctionData('submitReplication', [
    1,
    1n,
    1n,
    packedActions,
    r,
    fraudulentRoot,
    entryHash,
  ])

  it('1. decodes direct top-level submitReplication call (Tier 1)', async () => {
    let sendCalled = false
    const provider = {
      getTransaction: async () => ({ data: innerSubmitCalldata }),
      send: async () => {
        sendCalled = true
        return null
      },
    }

    const decoded = await decodeArchiveSubmissionFromTx(provider, '0xtier1', expected, archiveAddr)
    assert.ok(decoded)
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
    assert.equal(sendCalled, false, 'Tier 1 hit must not call debug_traceTransaction')
  })

  it('2. decodes wrapper/Multicall embedded submitReplication (Tier 2) and feeds rebuildSubmitterView Mode A/B', async () => {
    const wrappedData = WRAPPER_IFACE.encodeFunctionData('execute', [archiveAddr, innerSubmitCalldata])
    let sendCalled = false
    const provider = {
      getTransaction: async () => ({ data: wrappedData }),
      send: async () => {
        sendCalled = true
        return null
      },
    }

    const decoded = await decodeArchiveSubmissionFromTx(provider, '0xtier2', expected, archiveAddr)
    assert.ok(decoded, 'Tier 2 must recover embedded submitReplication from wrapper calldata')
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
    assert.equal(sendCalled, false, 'Tier 2 hit must not call debug_traceTransaction')

    // Verify Monitor's rebuildSubmitterView succeeds and flags Mode A on fraudulent root
    const rebuilt = rebuildSubmitterView(decoded, fraudulentRoot, 1, 1, 32)
    assert.equal(rebuilt.submitterHashes.length, 1)
    assert.ok(rebuilt.submitterTree)
    assert.equal(rebuilt.modeA, true, 'incoherent fraudulent root must trigger Mode A')
  })

  it('3. decodes 4-byte attack() wrapper via debug_traceTransaction callTracer (Tier 3) and skips reverted subcalls', async () => {
    const attackData = WRAPPER_IFACE.encodeFunctionData('attack', [])
    const decoyPacked = buildMinimalPackedActions(32)
    const decoyR = Array.from({ length: 32 }, (_, i) => keccak256(toUtf8Bytes(`decoy-${i}`)))
    const decoyCalldata = ARCHIVE_SUBMIT_IFACE.encodeFunctionData('submitReplication', [
      1,
      1n,
      1n,
      decoyPacked,
      decoyR,
      fraudulentRoot,
      entryHash,
    ])

    const traceTree = {
      type: 'CALL',
      to: otherAddr,
      input: attackData,
      calls: [
        // Reverted subcall with valid payload — MUST be skipped
        {
          type: 'CALL',
          to: archiveAddr,
          input: innerSubmitCalldata,
          error: 'execution reverted',
        },
        // Non-matching commitment call — MUST be rejected by matchesArchiveCommitments
        {
          type: 'CALL',
          to: archiveAddr,
          input: decoyCalldata,
        },
        // Nested successful call to the real archive — MUST be returned
        {
          type: 'CALL',
          to: otherAddr,
          input: '0x12345678',
          calls: [
            {
              type: 'CALL',
              to: archiveAddr.toUpperCase(),
              input: innerSubmitCalldata,
            },
          ],
        },
      ],
    }

    let traceMethod = ''
    const provider = {
      getTransaction: async () => ({ data: attackData }),
      send: async (method: string) => {
        traceMethod = method
        return traceTree
      },
    }

    const decoded = await decodeArchiveSubmissionFromTx(provider, '0xtier3', expected, archiveAddr)
    assert.equal(traceMethod, 'debug_traceTransaction')
    assert.ok(decoded, 'Tier 3 must recover submitReplication from callTracer')
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
  })

  it('4. returns null gracefully when debug_traceTransaction is unsupported (-32601)', async () => {
    const attackData = WRAPPER_IFACE.encodeFunctionData('attack', [])
    const provider = {
      getTransaction: async () => ({ data: attackData }),
      send: async () => {
        const err: any = new Error('the method debug_traceTransaction does not exist/is not available')
        err.code = -32601
        throw err
      },
    }

    const decoded = await decodeArchiveSubmissionFromTx(provider, '0xunsupported', expected, archiveAddr)
    assert.equal(decoded, null)
  })

  it('5. rejects mismatched commitments in matchesArchiveCommitments and decodeArchiveSubmissionFromTx', async () => {
    const wrongEntryHash = '0x' + '11'.repeat(32)
    const wrongExpected: ArchiveSubmissionExpected = {
      ...expected,
      entryHash: wrongEntryHash,
    }

    assert.equal(matchesArchiveCommitments({ packedActions, r, entryHash }, expected), true)
    assert.equal(matchesArchiveCommitments({ packedActions, r, entryHash }, wrongExpected), false)
    assert.equal(
      matchesArchiveCommitments({ packedActions: '0xdeadbeef', r, entryHash }, expected),
      false,
    )
    assert.equal(
      matchesArchiveCommitments(
        { packedActions, r: [keccak256(toUtf8Bytes('wrong'))], entryHash },
        expected,
      ),
      false,
    )

    const provider = {
      getTransaction: async () => ({ data: innerSubmitCalldata }),
    }
    const decoded = await decodeArchiveSubmissionFromTx(provider, '0xmismatch', wrongExpected, archiveAddr)
    assert.equal(decoded, null, 'mismatched commitment must be rejected even on Tier 1')

    // Tier 2 and Tier 3 must also reject mismatched commitments
    const wrappedData = WRAPPER_IFACE.encodeFunctionData('execute', [archiveAddr, innerSubmitCalldata])
    const wrongPackedExpected: ArchiveSubmissionExpected = {
      ...expected,
      packedHash: keccak256(toUtf8Bytes('wrong-packed')),
    }
    const wrongRHashExpected: ArchiveSubmissionExpected = {
      ...expected,
      rHash: keccak256(toUtf8Bytes('wrong-r')),
    }
    assert.equal(
      await decodeArchiveSubmissionFromTx(
        { getTransaction: async () => ({ data: wrappedData }) },
        '0xtier2-mismatch',
        wrongPackedExpected,
        archiveAddr,
      ),
      null,
      'Tier 2 must reject packedHash mismatch',
    )
    assert.equal(
      await decodeArchiveSubmissionFromTx(
        {
          getTransaction: async () => ({ data: WRAPPER_IFACE.encodeFunctionData('attack', []) }),
          send: async () => ({ type: 'CALL', to: archiveAddr, input: innerSubmitCalldata }),
        },
        '0xtier3-mismatch',
        wrongRHashExpected,
        archiveAddr,
      ),
      null,
      'Tier 3 must reject rHash mismatch',
    )
  })

  it('6. Tier 2 ignores 65 unparseable 4-byte decoy selectors before the real embedded submitReplication', async () => {
    const selectorHex = ARCHIVE_SUBMIT_IFACE.getFunction('submitReplication')!.selector.slice(2)
    // 65 decoy 4-byte selectors (each followed by garbage that fails ABI decoding)
    const decoys = Array.from({ length: 65 }, () => selectorHex + 'deadbeef').join('')
    const outerData = '0x12345678' + decoys + innerSubmitCalldata.slice(2)

    let sendCalled = false
    const provider = {
      getTransaction: async () => ({ data: outerData }),
      send: async () => {
        sendCalled = true
        return null
      },
    }

    const decoded = await decodeArchiveSubmissionFromTx(provider, '0xdecoy65', expected, archiveAddr)
    assert.ok(decoded, '65 decoy 4-byte selectors must not exhaust Tier 2 parsed-candidate cap')
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
    assert.equal(sendCalled, false, 'Tier 2 hit must not call debug_traceTransaction')
  })

  it('7. Tier 2 skips 65 well-formed ABI decoys with mismatched merkleRoot and decodes the real submitReplication behind them', async () => {
    const decoyRoot = keccak256(toUtf8Bytes('decoy-merkle-root'))
    const decoyCalldata = ARCHIVE_SUBMIT_IFACE.encodeFunctionData('submitReplication', [
      1,
      1n,
      1n,
      packedActions,
      r,
      decoyRoot,
      entryHash,
    ])

    // 65 valid ABI-parseable submitReplication calls with wrong merkleRoot, followed by the real call
    const sixtyFiveDecoys = Array.from({ length: 65 }, () => decoyCalldata.slice(2)).join('')
    const outerData = '0x12345678' + sixtyFiveDecoys + innerSubmitCalldata.slice(2)

    let traceCalled = false
    const provider = {
      getTransaction: async () => ({ data: outerData }),
      send: async () => {
        traceCalled = true
        return null
      },
    }

    const fullExpected: ArchiveSubmissionExpected = {
      ...expected,
      networkId: 1,
      startCheckpointId: 1,
      endCheckpointId: 1,
      merkleRoot: fraudulentRoot,
    }
    const decoded = await decodeArchiveSubmissionFromTx(provider, '0x65-well-formed-decoys', fullExpected, archiveAddr)
    assert.ok(decoded, 'Tier 2 must scan past 65 well-formed decoys and recover the real submitReplication')
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
    assert.equal(traceCalled, false, 'Tier 2 hit must not call debug_traceTransaction')
  })

  it('8. distinguishes unsupported_trace (-32601, no heartbeatDegraded) from transient_error (timeout, heartbeatDegraded)', async () => {
    const attackData = WRAPPER_IFACE.encodeFunctionData('attack', [])

    const unsupportedRes = await decodeArchiveSubmissionFromTxDetailed(
      {
        getTransaction: async () => ({ data: attackData }),
        send: async () => {
          const err: any = new Error('method not found: debug_traceTransaction')
          err.code = -32601
          throw err
        },
      },
      '0xstatus-unsupported',
      expected,
      archiveAddr,
    )
    assert.equal(unsupportedRes.status, 'unsupported_trace')

    const transientRes = await decodeArchiveSubmissionFromTxDetailed(
      {
        getTransaction: async () => ({ data: attackData }),
        send: async () => {
          throw new Error('ETIMEDOUT: upstream RPC timed out')
        },
      },
      '0xstatus-transient',
      expected,
      archiveAddr,
    )
    assert.equal(transientRes.status, 'transient_error')
  })

  it('9. memoizes decoded submissions permanently and unsupported_trace with 5-minute TTL', async () => {
    let getTxCalls = 0
    const provider = {
      getTransaction: async () => {
        getTxCalls++
        return { data: innerSubmitCalldata }
      },
    }

    const r1 = await decodeArchiveSubmissionFromTxDetailed(provider, '0xcache-hit', expected, archiveAddr, 1_000)
    const r2 = await decodeArchiveSubmissionFromTxDetailed(provider, '0xcache-hit', expected, archiveAddr, 999_999_999)
    assert.equal(r1.status, 'decoded')
    assert.equal(r2.status, 'decoded')
    assert.equal(getTxCalls, 1, 'second lookup for decoded tx must hit cache without calling getTransaction')

    let traceCalls = 0
    const attackData = WRAPPER_IFACE.encodeFunctionData('attack', [])
    const unsupportedProvider = {
      getTransaction: async () => ({ data: attackData }),
      send: async () => {
        traceCalls++
        const err: any = new Error('unsupported method')
        err.code = -32601
        throw err
      },
    }

    const u1 = await decodeArchiveSubmissionFromTxDetailed(unsupportedProvider, '0xcache-neg', expected, archiveAddr, 10_000)
    const u2 = await decodeArchiveSubmissionFromTxDetailed(unsupportedProvider, '0xcache-neg', expected, archiveAddr, 10_000 + 60_000)
    const u3 = await decodeArchiveSubmissionFromTxDetailed(unsupportedProvider, '0xcache-neg', expected, archiveAddr, 10_000 + 5 * 60_000 + 1)
    assert.equal(u1.status, 'unsupported_trace')
    assert.equal(u2.status, 'unsupported_trace')
    assert.equal(u3.status, 'unsupported_trace')
    assert.equal(traceCalls, 2, 'unsupported_trace must be cached within 5m TTL and retried after expiry')
  })
})
