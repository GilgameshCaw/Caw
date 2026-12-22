import assert from 'node:assert/strict'
import { Interface, keccak256, solidityPacked, toUtf8Bytes } from 'ethers'
import {
  clearArchiveDecodeCache,
  decodeArchiveSubmissionFromTx,
  decodeArchiveSubmissionFromTxDetailed,
  matchesArchiveCommitments,
  probeTraceCapability,
  rebuildSubmitterView,
  type ArchiveSubmissionExpected,
  type TraceProbeState,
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

  it('10. Tier 2 skips 65 header-identical decoys (only packedActions differs) and decodes the real submitReplication', async () => {
    const fakePacked = '0x' + 'ff'.repeat(2 + 32 * 25)
    const headerCloneDecoy = ARCHIVE_SUBMIT_IFACE.encodeFunctionData('submitReplication', [
      1,
      1n,
      1n,
      fakePacked,
      r,
      fraudulentRoot,
      entryHash,
    ])
    const sixtyFiveClones = Array.from({ length: 65 }, () => headerCloneDecoy.slice(2)).join('')
    const outerData = '0x12345678' + sixtyFiveClones + innerSubmitCalldata.slice(2)

    const fullExpected: ArchiveSubmissionExpected = {
      ...expected,
      networkId: 1,
      startCheckpointId: 1,
      endCheckpointId: 1,
      merkleRoot: fraudulentRoot,
    }
    const decoded = await decodeArchiveSubmissionFromTx(
      { getTransaction: async () => ({ data: outerData }) },
      '0xheader-clones-65',
      fullExpected,
      archiveAddr,
    )
    assert.ok(decoded, 'must continue past 65 header-identical decoys with mismatched packedHash')
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
  })

  it('11. demotes consecutive transient_error after 3 failures to unsupported_trace (stopping heartbeatDegraded escalation)', async () => {
    const attackData = WRAPPER_IFACE.encodeFunctionData('attack', [])
    const timeoutProvider = {
      getTransaction: async () => ({ data: attackData }),
      send: async () => {
        throw new Error('ETIMEDOUT: upstream RPC timed out')
      },
    }

    const r1 = await decodeArchiveSubmissionFromTxDetailed(timeoutProvider, '0xdemote', expected, archiveAddr, 1000)
    const r2 = await decodeArchiveSubmissionFromTxDetailed(timeoutProvider, '0xdemote', expected, archiveAddr, 2000)
    const r3 = await decodeArchiveSubmissionFromTxDetailed(timeoutProvider, '0xdemote', expected, archiveAddr, 3000)
    const r4 = await decodeArchiveSubmissionFromTxDetailed(timeoutProvider, '0xdemote', expected, archiveAddr, 4000)

    assert.equal(r1.status, 'transient_error')
    assert.equal(r2.status, 'transient_error')
    assert.equal(r3.status, 'transient_error')
    assert.equal(r4.status, 'unsupported_trace', '4th consecutive transient failure must demote to unsupported_trace')
  })

  it('12. classifies HTTP 403, -32600, and unknown trace errors as unsupported_trace and isolates cache keys per (txHash, packedHash, rHash, entryHash)', async () => {
    const attackData = WRAPPER_IFACE.encodeFunctionData('attack', [])
    const errors: any[] = [
      Object.assign(new Error('Forbidden'), { status: 403 }),
      Object.assign(new Error('Invalid Request'), { code: -32600 }),
      new Error('some completely unknown provider error'),
    ]

    for (let i = 0; i < errors.length; i++) {
      const res = await decodeArchiveSubmissionFromTxDetailed(
        {
          getTransaction: async () => ({ data: attackData }),
          send: async () => {
            throw errors[i]
          },
        },
        `0xerr-class-${i}`,
        expected,
        archiveAddr,
      )
      assert.equal(res.status, 'unsupported_trace')
    }

    // Same txHash with two distinct ActionsArchived commitments must not collide in cache
    const secondR = Array.from({ length: 32 }, (_, i) => keccak256(toUtf8Bytes(`r2-${i}`)))
    const secondExpected = makeExpected(packedActions, secondR, entryHash)
    const secondCalldata = ARCHIVE_SUBMIT_IFACE.encodeFunctionData('submitReplication', [
      1,
      1n,
      1n,
      packedActions,
      secondR,
      fraudulentRoot,
      entryHash,
    ])
    const multiData = '0x12345678' + innerSubmitCalldata.slice(2) + secondCalldata.slice(2)
    const multiProvider = { getTransaction: async () => ({ data: multiData }) }

    const firstRes = await decodeArchiveSubmissionFromTxDetailed(multiProvider, '0xmulti-tx', expected, archiveAddr)
    const secondRes = await decodeArchiveSubmissionFromTxDetailed(multiProvider, '0xmulti-tx', secondExpected, archiveAddr)
    assert.equal(firstRes.status, 'decoded')
    assert.equal(secondRes.status, 'decoded')
    if (firstRes.status === 'decoded' && secondRes.status === 'decoded') {
      assert.deepEqual(firstRes.submission.r, r)
      assert.deepEqual(secondRes.submission.r, secondR)
    }
  })

  it('13. decodes non-canonical ABI offsets (r placed before packedActions) embedded in a wrapper', async () => {
    const padWord = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0')
    const strip0x = (h: string) => (h.startsWith('0x') ? h.slice(2) : h)

    const selector = strip0x(ARCHIVE_SUBMIT_IFACE.getFunction('submitReplication')!.selector)
    // Head is 7 words = 224 bytes (0xe0).
    // Place `r` FIRST at offset 224 (0xe0): length word (32B) + 32 * 32B = 1056B.
    // Place `packedActions` AFTER `r` at offset 224 + 1056 = 1280 (0x500).
    const rOffset = 7 * 32 // 224
    const rTail = padWord(r.length) + r.map(strip0x).join('')
    const rTailBytes = rTail.length / 2
    const packedOffset = rOffset + rTailBytes
    const packedRaw = strip0x(packedActions)
    const packedByteLen = packedRaw.length / 2
    const packedPad = (32 - (packedByteLen % 32)) % 32
    const packedTail = padWord(packedByteLen) + packedRaw + '00'.repeat(packedPad)

    const nonCanonicalCalldata =
      '0x' +
      selector +
      padWord(1) + // networkId
      padWord(1) + // startCheckpointId
      padWord(1) + // endCheckpointId
      padWord(packedOffset) + // packedActions offset (AFTER r!)
      padWord(rOffset) + // r offset (BEFORE packedActions!)
      strip0x(fraudulentRoot) + // merkleRoot
      strip0x(entryHash) + // entryHash
      rTail +
      packedTail

    const outerData = '0x12345678' + strip0x(nonCanonicalCalldata)
    const fullExpected: ArchiveSubmissionExpected = {
      ...expected,
      networkId: 1,
      startCheckpointId: 1,
      endCheckpointId: 1,
      merkleRoot: fraudulentRoot,
    }

    const decoded = await decodeArchiveSubmissionFromTx(
      { getTransaction: async () => ({ data: outerData }) },
      '0xnon-canonical',
      fullExpected,
      archiveAddr,
    )
    assert.ok(decoded, 'Tier 2 must decode non-canonical ABI layout where r precedes packedActions')
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
  })

  it('14. probeTraceCapability handles tx-not-found (supported), -32601 (unsupported + 4h re-warn), and timeout (transient retry)', async () => {
    // 1. tx not found -> supported
    const s1: TraceProbeState = { status: 'unknown', lastWarnedAt: 0 }
    let calls1 = 0
    const p1 = {
      send: async () => {
        calls1++
        throw new Error('transaction 0x00... not found')
      },
    }
    assert.equal(await probeTraceCapability(p1, s1, 1000, () => assert.fail('must not warn')), 'supported')
    assert.equal(await probeTraceCapability(p1, s1, 2000, () => assert.fail('must not warn')), 'supported')
    assert.equal(calls1, 1, 'once supported, probe must not run again')

    // 2. -32601 -> unsupported + warn immediately, suppress within 4h, re-warn at 4h
    const s2: TraceProbeState = { status: 'unknown', lastWarnedAt: 0 }
    const warnings: string[] = []
    const p2 = {
      send: async () => {
        const err: any = new Error('method not found')
        err.code = -32601
        throw err
      },
    }
    assert.equal(await probeTraceCapability(p2, s2, 10_000, (m) => warnings.push(m)), 'unsupported')
    assert.equal(warnings.length, 1)
    assert.equal(await probeTraceCapability(p2, s2, 10_000 + 60_000, (m) => warnings.push(m)), 'unsupported')
    assert.equal(warnings.length, 1, 'must not re-warn within 4h')
    assert.equal(await probeTraceCapability(p2, s2, 10_000 + 4 * 60 * 60 * 1000, (m) => warnings.push(m)), 'unsupported')
    assert.equal(warnings.length, 2, 'must re-warn after 4h')

    // 3. timeout -> transient (remains unknown, no warning, retried next cycle)
    const s3: TraceProbeState = { status: 'unknown', lastWarnedAt: 0 }
    let calls3 = 0
    const p3 = {
      send: async () => {
        calls3++
        throw new Error('ETIMEDOUT')
      },
    }
    assert.equal(await probeTraceCapability(p3, s3, 1000, () => assert.fail('must not warn on transient')), 'transient')
    assert.equal(s3.status, 'unknown')
    assert.equal(await probeTraceCapability(p3, s3, 2000, () => assert.fail('must not warn on transient')), 'transient')
    assert.equal(calls3, 2, 'transient error must retry on next cycle')
  })

  it('15. backs off failedArchiveDecodeCache TTL from 5m -> 15m -> 60m', async () => {
    let traceCalls = 0
    const attackData = WRAPPER_IFACE.encodeFunctionData('attack', [])
    const provider = {
      getTransaction: async () => ({ data: attackData }),
      send: async () => {
        traceCalls++
        const err: any = new Error('method not found')
        err.code = -32601
        throw err
      },
    }

    const t0 = 1_000_000
    // 1st failure -> 5m TTL
    await decodeArchiveSubmissionFromTxDetailed(provider, '0xbackoff', expected, archiveAddr, t0)
    assert.equal(traceCalls, 1)
    // Still cached at +4m59s
    await decodeArchiveSubmissionFromTxDetailed(provider, '0xbackoff', expected, archiveAddr, t0 + 5 * 60_000 - 1)
    assert.equal(traceCalls, 1)
    // Expired at +5m -> 2nd failure -> 15m TTL
    const t1 = t0 + 5 * 60_000
    await decodeArchiveSubmissionFromTxDetailed(provider, '0xbackoff', expected, archiveAddr, t1)
    assert.equal(traceCalls, 2)
    // Still cached at +14m59s
    await decodeArchiveSubmissionFromTxDetailed(provider, '0xbackoff', expected, archiveAddr, t1 + 15 * 60_000 - 1)
    assert.equal(traceCalls, 2)
    // Expired at +15m -> 3rd failure -> 60m TTL
    const t2 = t1 + 15 * 60_000
    await decodeArchiveSubmissionFromTxDetailed(provider, '0xbackoff', expected, archiveAddr, t2)
    assert.equal(traceCalls, 3)
    // Still cached at +59m59s
    await decodeArchiveSubmissionFromTxDetailed(provider, '0xbackoff', expected, archiveAddr, t2 + 60 * 60_000 - 1)
    assert.equal(traceCalls, 3)
    // Expired at +60m -> 4th failure
    await decodeArchiveSubmissionFromTxDetailed(provider, '0xbackoff', expected, archiveAddr, t2 + 60 * 60_000)
    assert.equal(traceCalls, 4)
  })

  it('16. Tier 2 survives malformed dynamic offset words (e.g. 0xffffffff) with matching static header and decodes the real submitReplication behind it', async () => {
    const padWord = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0')
    const strip0x = (h: string) => (h.startsWith('0x') ? h.slice(2) : h)

    const selector = strip0x(ARCHIVE_SUBMIT_IFACE.getFunction('submitReplication')!.selector)
    // Matching 5 static header values, but out-of-bounds dynamic offsets (0xffffffff)
    const malformedHead =
      selector +
      padWord(1) + // networkId
      padWord(1) + // startCheckpointId
      padWord(1) + // endCheckpointId
      padWord(0xffffffff) + // out-of-bounds packedActions offset
      padWord(0xffffffff) + // out-of-bounds r offset
      strip0x(fraudulentRoot) + // merkleRoot
      strip0x(entryHash) // entryHash

    const outerData = '0x12345678' + malformedHead + strip0x(innerSubmitCalldata)
    const fullExpected: ArchiveSubmissionExpected = {
      ...expected,
      networkId: 1,
      startCheckpointId: 1,
      endCheckpointId: 1,
      merkleRoot: fraudulentRoot,
    }

    const decoded = await decodeArchiveSubmissionFromTx(
      { getTransaction: async () => ({ data: outerData }) },
      '0xmalformed-offsets',
      fullExpected,
      archiveAddr,
    )
    assert.ok(decoded, 'malformed out-of-bounds dynamic offsets must not abort Tier 2 scan')
    assert.equal(decoded.packedActions, packedActions)
    assert.deepEqual(decoded.r, r)
    assert.equal(decoded.entryHash, entryHash)
  })
})
