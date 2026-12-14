import { expect } from 'chai'
import {
  rebuildSubmitterView,
  resolveReplicationChainMeta,
  resolveChallengeGasLimit,
  resolveArchiveEventFilter,
  reconcileUncertainRelayTx,
} from '../../../src/services/ValidatorService/index'
import { releaseChallengeLock } from '../../../src/utils/challengeLock'
import { packActions, bytesToHex } from '../../../src/utils/packActions'
import { foldCheckpointHashes } from '../../../src/utils/foldCheckpointHashes'
import { buildCheckpointMerkleTree } from '../../../src/utils/checkpointMerkle'

function buildSampleBatch(actionCount: number) {
  const actions = Array.from({ length: actionCount }, (_, i) => ({
    actionType: 1,
    senderId: 100 + i,
    receiverId: 0,
    receiverCawonce: 0,
    networkId: 1,
    cawonce: i + 1,
    recipients: [] as number[],
    amounts: [0n],
    text: '0x6869',
  }))
  const packedBytes = packActions(actions)
  const packedActions = bytesToHex(packedBytes)
  const r = Array.from({ length: actionCount }, (_, i) =>
    '0x' + (i + 1).toString(16).padStart(64, '0'),
  )
  return { packedBytes, packedActions, r }
}

describe('ValidatorService slashing monitor fixes', () => {
  it('uses submitted.entryHash so a forged entryHash + coherent merkleRoot is classified as Mode B (not bypassed as Mode A)', () => {
    const startCp = 2
    const endCp = 2
    const interval = 2
    const { packedBytes, packedActions, r } = buildSampleBatch(interval)

    const FAKE_ENTRY_HASH = '0x' + 'aa'.repeat(32)
    const HONEST_ENTRY_HASH = '0x' + 'bb'.repeat(32)

    // Submitter builds a coherent merkleRoot starting from FAKE_ENTRY_HASH
    const forgedHashes = foldCheckpointHashes(
      packedBytes,
      r,
      FAKE_ENTRY_HASH,
      startCp,
      endCp,
      interval,
    )!
    const forgedTree = buildCheckpointMerkleTree([startCp], forgedHashes)

    // Sanity check: folding from HONEST_ENTRY_HASH yields a different root
    const honestFold = foldCheckpointHashes(
      packedBytes,
      r,
      HONEST_ENTRY_HASH,
      startCp,
      endCp,
      interval,
    )!
    const honestTree = buildCheckpointMerkleTree([startCp], honestFold)
    expect(honestTree.root.toLowerCase()).to.not.equal(forgedTree.root.toLowerCase())

    const view = rebuildSubmitterView(
      { packedActions, r, entryHash: FAKE_ENTRY_HASH },
      forgedTree.root,
      startCp,
      endCp,
      interval,
    )

    expect(view.modeA).to.equal(false)
    expect(view.entryHash).to.equal(FAKE_ENTRY_HASH)
    expect(view.submitterTree.root.toLowerCase()).to.equal(forgedTree.root.toLowerCase())
  })

  it('detects Mode A when submitted.entryHash fold does not match merkleRoot and preserves submitted.entryHash', () => {
    const startCp = 2
    const endCp = 2
    const interval = 2
    const { packedActions, r } = buildSampleBatch(interval)
    const SUBMITTED_ENTRY_HASH = '0x' + 'cc'.repeat(32)
    const BAD_MERKLE_ROOT = '0x' + 'ff'.repeat(32)

    const view = rebuildSubmitterView(
      { packedActions, r, entryHash: SUBMITTED_ENTRY_HASH },
      BAD_MERKLE_ROOT,
      startCp,
      endCp,
      interval,
    )

    expect(view.modeA).to.equal(true)
    expect(view.entryHash).to.equal(SUBMITTED_ENTRY_HASH)
  })

  it('resolves dynamic LayerZero V2 lzEid for all supported replication chains and throws on unknown chain', () => {
    expect(resolveReplicationChainMeta('arbitrum-sepolia').lzEid).to.equal(40231)
    expect(resolveReplicationChainMeta('arbitrum-one').lzEid).to.equal(30110)
    expect(resolveReplicationChainMeta('arbitrum').lzEid).to.equal(30110)
    expect(resolveReplicationChainMeta('base-sepolia').lzEid).to.equal(40245)
    expect(resolveReplicationChainMeta('base').lzEid).to.equal(30184)
    expect(() => resolveReplicationChainMeta('unknown-chain')).to.throw(
      /REPLICATION_CHAIN="unknown-chain"/,
    )
  })

  it('does not false-slash an honest submission (submitted.entryHash === honestEntryHash and coherent merkleRoot)', () => {
    const startCp = 2
    const endCp = 2
    const interval = 2
    const { packedBytes, packedActions, r } = buildSampleBatch(interval)
    const HONEST_ENTRY_HASH = '0x' + 'bb'.repeat(32)

    const honestHashes = foldCheckpointHashes(
      packedBytes,
      r,
      HONEST_ENTRY_HASH,
      startCp,
      endCp,
      interval,
    )!
    const honestTree = buildCheckpointMerkleTree([startCp], honestHashes)

    const view = rebuildSubmitterView(
      { packedActions, r, entryHash: HONEST_ENTRY_HASH },
      honestTree.root,
      startCp,
      endCp,
      interval,
    )

    expect(view.modeA).to.equal(false)
    expect(view.entryHash).to.equal(HONEST_ENTRY_HASH)
    // Mode B comparison against canonical L2 hashes produces 0 mismatches
    const mismatches = view.submitterHashes.filter(
      (h, i) => h.toLowerCase() !== honestHashes[i].toLowerCase(),
    )
    expect(mismatches).to.deep.equal([])
  })

  it('estimates and clamps resolveChallenge gasLimit (+20%, [500_000n, 10_000_000n], fallback 1_500_000n)', async () => {
    // Normal: 800_000n * 1.2 = 960_000n
    const normal = await resolveChallengeGasLimit(
      { resolveChallenge: { estimateGas: async () => 800_000n } },
      1n,
      2,
      '0x' + '11'.repeat(32),
      [],
    )
    expect(normal).to.equal(960_000n)

    // Lower clamp: 200_000n * 1.2 = 240_000n -> 500_000n
    const low = await resolveChallengeGasLimit(
      { resolveChallenge: { estimateGas: async () => 200_000n } },
      1n,
      2,
      '0x' + '11'.repeat(32),
      [],
    )
    expect(low).to.equal(500_000n)

    // Upper clamp: 9_000_000n * 1.2 = 10_800_000n -> 10_000_000n
    const high = await resolveChallengeGasLimit(
      { resolveChallenge: { estimateGas: async () => 9_000_000n } },
      1n,
      2,
      '0x' + '11'.repeat(32),
      [],
    )
    expect(high).to.equal(10_000_000n)

    // Fallback when estimateGas is undefined
    const fallback = await resolveChallengeGasLimit(
      { resolveChallenge: {} },
      1n,
      2,
      '0x' + '11'.repeat(32),
      [],
    )
    expect(fallback).to.equal(1_500_000n)

    // Raw estimate > MAX_RESOLVE_CHALLENGE_GAS_LIMIT (10_500_000n) must throw instead of truncating
    let capErr: Error | null = null
    try {
      await resolveChallengeGasLimit(
        { resolveChallenge: { estimateGas: async () => 10_500_000n } },
        1n,
        2,
        '0x' + '11'.repeat(32),
        [],
      )
    } catch (e: any) {
      capErr = e
    }
    expect(capErr?.message).to.include('exceeds MAX_RESOLVE_CHALLENGE_GAS_LIMIT')
  })

  it('sets expiresAt=epoch 0 on releaseChallengeLock error outcome, preserves expiresAt on success, scopes by holder, and handles missing lock ({ count: 0 }) safely', async () => {
    const updates: Array<{ where: any; data: any }> = []
    const updateManys: Array<{ where: any; data: any }> = []
    const mockDb = {
      challengeLock: {
        update: async (args: { where: any; data: any }) => {
          updates.push(args)
          return args
        },
        updateMany: async (args: { where: any; data: any }) => {
          updateManys.push(args)
          return { count: args.where.holder === '0xmissing_holder' ? 0 : 1 }
        },
      },
    }

    // Without holder: falls back to update({ where: { key } })
    await releaseChallengeLock('resolve', 10, 2, 'error', undefined, undefined, mockDb as any)
    expect(updates).to.have.lengthOf(1)
    expect(updates[0].data.outcome).to.equal('error')
    expect(updates[0].data.expiresAt).to.be.instanceOf(Date)
    expect(updates[0].data.expiresAt.getTime()).to.equal(0)

    await releaseChallengeLock('resolve', 10, 2, 'success', '0xtxhash', undefined, mockDb as any)
    expect(updates).to.have.lengthOf(2)
    expect(updates[1].data.outcome).to.equal('success')
    expect(updates[1].data.txHash).to.equal('0xtxhash')
    expect('expiresAt' in updates[1].data).to.equal(false)

    // With holder: uses updateMany({ where: { key, holder } }) to avoid clobbering another node's lock
    await releaseChallengeLock('resolve', 10, 2, 'error', undefined, '0xholder_a', mockDb as any)
    expect(updateManys).to.have.lengthOf(1)
    expect(updateManys[0].where).to.deep.equal({ key: 'resolve:10:2', holder: '0xholder_a' })
    expect(updateManys[0].data.outcome).to.equal('error')
    expect(updateManys[0].data.expiresAt.getTime()).to.equal(0)

    // Missing lock ({ count: 0 }) completes safely without throwing
    await releaseChallengeLock('resolve', 10, 2, 'error', undefined, '0xmissing_holder', mockDb as any)
    expect(updateManys).to.have.lengthOf(2)
    expect(updateManys[1].where).to.deep.equal({ key: 'resolve:10:2', holder: '0xmissing_holder' })

    // preserveExpiry: true keeps existing TTL intact even on outcome='error'
    await releaseChallengeLock('relayBatch', 10, 0, 'error', '0xpending_tx', '0xholder_a', mockDb as any, {
      preserveExpiry: true,
    })
    expect(updateManys).to.have.lengthOf(3)
    expect(updateManys[2].data.outcome).to.equal('error')
    expect(updateManys[2].data.txHash).to.equal('0xpending_tx')
    expect('expiresAt' in updateManys[2].data).to.equal(false)
  })

  it('resolves ethers v6 DeferredTopicFilter via getTopicFilter() and preserves plain filter fallback', async () => {
    const SUBMISSION_CREATED_TOPIC = '0x' + 'ab'.repeat(32)
    const deferredFilter = {
      getTopicFilter: async () => [SUBMISSION_CREATED_TOPIC],
    }
    const resolved = await resolveArchiveEventFilter('0xArchiveAddress', deferredFilter)
    expect(resolved.address).to.equal('0xArchiveAddress')
    expect(resolved.topics).to.deep.equal([SUBMISSION_CREATED_TOPIC])

    // Plain { address, topics } fallback still works
    const plain = await resolveArchiveEventFilter('0xArchiveAddress', {
      address: '0xCustomArchive',
      topics: [SUBMISSION_CREATED_TOPIC],
    })
    expect(plain.address).to.equal('0xCustomArchive')
    expect(plain.topics).to.deep.equal([SUBMISSION_CREATED_TOPIC])
  })

  it('reconciles uncertain relayBatch txs across pre-send error, confirmed (status=1), reverted (status=0), and pending/null', async () => {
    const calls: Array<{
      outcome: 'success' | 'error'
      txHash?: string
      preserveExpiry?: boolean
    }> = []
    const mockRelease: any = async (
      _kind: string,
      _subId: any,
      _cpId: any,
      outcome: 'success' | 'error',
      txHash?: string,
      _holder?: string,
      _db?: any,
      options?: { preserveExpiry?: boolean },
    ) => {
      calls.push({ outcome, txHash, preserveExpiry: options?.preserveExpiry })
    }

    // (a) Pre-send error (no sentTxHash) -> immediate release
    const preSend = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async () => null },
      sentTxHash: undefined,
      submissionId: 55,
      holder: '0xholder',
      releaseLock: mockRelease,
    })
    expect(preSend.outcome).to.equal('error_released')
    expect(calls[0]).to.deep.equal({ outcome: 'error', txHash: undefined, preserveExpiry: undefined })

    // (b) Sent tx confirmed on-chain (status=1) -> mark success
    const confirmed = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async () => ({ status: 1 }) },
      sentTxHash: '0xconfirmed_tx',
      submissionId: 55,
      holder: '0xholder',
      releaseLock: mockRelease,
    })
    expect(confirmed.outcome).to.equal('confirmed_success')
    expect(calls[1]).to.deep.equal({ outcome: 'success', txHash: '0xconfirmed_tx', preserveExpiry: undefined })

    // (c) Sent tx reverted on-chain (status=0) -> immediate release for retry
    const reverted = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async () => ({ status: 0 }) },
      sentTxHash: '0xreverted_tx',
      submissionId: 55,
      holder: '0xholder',
      releaseLock: mockRelease,
    })
    expect(reverted.outcome).to.equal('reverted_released')
    expect(calls[2]).to.deep.equal({ outcome: 'error', txHash: '0xreverted_tx', preserveExpiry: undefined })

    // (d) Sent tx still pending (null receipt) or lookup error -> preserveExpiry: true
    const pending = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async () => null },
      sentTxHash: '0xpending_tx',
      submissionId: 55,
      holder: '0xholder',
      releaseLock: mockRelease,
    })
    expect(pending.outcome).to.equal('pending_preserved')
    expect(calls[3]).to.deep.equal({ outcome: 'error', txHash: '0xpending_tx', preserveExpiry: true })

    const rpcErr = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async () => { throw new Error('RPC timeout') } },
      sentTxHash: '0xunknown_tx',
      submissionId: 55,
      holder: '0xholder',
      releaseLock: mockRelease,
    })
    expect(rpcErr.outcome).to.equal('pending_preserved')
    expect(calls[4]).to.deep.equal({ outcome: 'error', txHash: '0xunknown_tx', preserveExpiry: true })
  })
})
