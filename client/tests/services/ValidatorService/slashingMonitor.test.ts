import { expect } from 'chai'
import { keccak256 } from 'ethers'
import {
  rebuildSubmitterView,
  resolveReplicationChainMeta,
  resolveChallengeGasLimit,
  resolveArchiveEventFilter,
  reconcileUncertainRelayTx,
  sendRelayChallengeWithPrecomputedHash,
} from '../../../src/services/ValidatorService/index'
import {
  releaseChallengeLock,
  tryClaimChallengeLockWithState,
} from '../../../src/utils/challengeLock'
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
      cacheBypassDelayMs: 0,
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
      cacheBypassDelayMs: 0,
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
      cacheBypassDelayMs: 0,
    })
    expect(pending.outcome).to.equal('pending_preserved')
    expect(calls[3]).to.deep.equal({ outcome: 'error', txHash: '0xpending_tx', preserveExpiry: true })

    const rpcErr = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async () => { throw new Error('RPC timeout') } },
      sentTxHash: '0xunknown_tx',
      submissionId: 55,
      holder: '0xholder',
      releaseLock: mockRelease,
      cacheBypassDelayMs: 0,
    })
    expect(rpcErr.outcome).to.equal('pending_preserved')
    expect(calls[4]).to.deep.equal({ outcome: 'error', txHash: '0xunknown_tx', preserveExpiry: true })
  })

  it('waits cacheBypassDelayMs before querying getTransactionReceipt to bypass ethers v6 250ms cache (602-R02-F01)', async () => {
    const start = Date.now()
    let queriedAt = 0
    const mockRelease: any = async () => true

    const res = await reconcileUncertainRelayTx({
      provider: {
        getTransactionReceipt: async () => {
          queriedAt = Date.now()
          return { status: 1 }
        },
      },
      sentTxHash: '0xdelayed_confirmed_tx',
      submissionId: 77,
      holder: '0xholder',
      releaseLock: mockRelease,
      cacheBypassDelayMs: 30,
    })

    expect(res.outcome).to.equal('confirmed_success')
    expect(res.dbUpdated).to.equal(true)
    expect(queriedAt - start).to.be.at.least(20)
  })

  it('precomputes keccak256(signedTx) before broadcastTransaction so lost broadcast responses reconcile as confirmed_success, while pre-sign errors release immediately (602-R01B-F01 Part A)', async () => {
    const fakeSignedTx = '0x02f8650180843b9aca00843b9aca008252089411111111111111111111111111111111111111118080c080a0' + 'aa'.repeat(32) + 'a0' + 'bb'.repeat(32)
    const expectedHash = keccak256(fakeSignedTx)
    const releaseCalls: Array<{ outcome: string; txHash?: string }> = []
    const mockRelease: any = async (
      _k: string,
      _s: any,
      _c: any,
      outcome: string,
      txHash?: string,
    ) => {
      releaseCalls.push({ outcome, txHash })
      return true
    }

    // (1) signTransaction succeeds, broadcastTransaction drops HTTP response -> sentTxHash is preserved
    let sentTxHash: string | undefined
    const relayFn: any = async () => { throw new Error('should not use fallback') }
    relayFn.populateTransaction = async () => ({ to: '0xRelay', data: '0x1234' })

    let broadcastErr: any = null
    try {
      await sendRelayChallengeWithPrecomputedHash({
        relayContract: { relayChallengeBatch: relayFn },
        signer: {
          populateTransaction: async (req) => ({ ...req, nonce: 1 }),
          signTransaction: async () => fakeSignedTx,
        },
        provider: {
          broadcastTransaction: async () => { throw new Error('socket hang up') },
        },
        destEid: 40231,
        submissionId: 88,
        networkId: 1,
        checkpointIds: [2],
        overrides: { value: 1000n, gasLimit: 260_000n },
        onTxHashComputed: (h) => { sentTxHash = h },
      })
    } catch (e) {
      broadcastErr = e
    }

    expect(broadcastErr).to.be.an('error')
    expect(sentTxHash).to.equal(expectedHash)

    const reconciled = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async (h) => (h === expectedHash ? { status: 1 } : null) },
      sentTxHash,
      submissionId: 88,
      holder: '0xholder',
      releaseLock: mockRelease,
      cacheBypassDelayMs: 0,
    })
    expect(reconciled.outcome).to.equal('confirmed_success')
    expect(releaseCalls[0]).to.deep.equal({ outcome: 'success', txHash: expectedHash })

    // (2) signTransaction throws before broadcast -> sentTxHash stays undefined -> immediate error_released
    let preSignHash: string | undefined
    let signErr: any = null
    try {
      await sendRelayChallengeWithPrecomputedHash({
        relayContract: { relayChallengeBatch: relayFn },
        signer: {
          populateTransaction: async (req) => req,
          signTransaction: async () => { throw new Error('KMS signing failed') },
        },
        provider: {
          broadcastTransaction: async () => { throw new Error('must not be called') },
        },
        destEid: 40231,
        submissionId: 88,
        networkId: 1,
        checkpointIds: [2],
        overrides: { value: 1000n, gasLimit: 260_000n },
        onTxHashComputed: (h) => { preSignHash = h },
      })
    } catch (e) {
      signErr = e
    }

    expect(signErr).to.be.an('error')
    expect(preSignHash).to.equal(undefined)

    const preSignReconciled = await reconcileUncertainRelayTx({
      provider: { getTransactionReceipt: async () => null },
      sentTxHash: preSignHash,
      submissionId: 88,
      holder: '0xholder',
      releaseLock: mockRelease,
      cacheBypassDelayMs: 0,
    })
    expect(preSignReconciled.outcome).to.equal('error_released')
    expect(releaseCalls[1]).to.deep.equal({ outcome: 'error', txHash: undefined })
  })

  it('returns previousTxHash on expired lock takeover (with CAS) and reconciles confirmed, reverted, mempool-pending, receipt-error, and dropped txs (602-R01B-F01 Part B)', async () => {
    const expiredRow = {
      expiresAt: new Date(Date.now() - 60_000),
      txHash: '0xprev_expired_tx',
    }
    const updateManyWheres: any[] = []
    const mockDb = {
      challengeLock: {
        create: async () => {
          const err: any = new Error('Unique constraint')
          err.code = 'P2002'
          throw err
        },
        findUnique: async () => expiredRow,
        updateMany: async ({ where }: any) => {
          updateManyWheres.push(where)
          return { count: 1 }
        },
      },
    }

    const claim = await tryClaimChallengeLockWithState(
      'relayBatch',
      99,
      0,
      '0xnew_holder',
      600_000,
      mockDb as any,
    )
    expect(claim).to.deep.equal({ claimed: true, previousTxHash: '0xprev_expired_tx' })
    expect(updateManyWheres).to.have.lengthOf(1)
    expect(updateManyWheres[0]).to.deep.equal({
      key: 'relayBatch:99:0',
      expiresAt: expiredRow.expiresAt,
      txHash: expiredRow.txHash,
    })

    let releaseCalls = 0
    const mockRelease: any = async () => {
      releaseCalls++
      return true
    }

    // (1) status=1 -> confirmed_success (releases as success)
    const confirmed = await reconcileUncertainRelayTx({
      provider: {
        getTransactionReceipt: async () => ({ status: 1 }),
        getTransaction: async () => null,
      },
      sentTxHash: claim.previousTxHash!,
      submissionId: 99,
      holder: '0xnew_holder',
      releaseLock: mockRelease,
      checkExpiredLock: true,
      cacheBypassDelayMs: 0,
    })
    expect(confirmed.outcome).to.equal('confirmed_success')
    expect(releaseCalls).to.equal(1)

    // (2) status=0 with checkExpiredLock=true -> reverted_released WITHOUT releasing the newly acquired lock
    const revertedExpired = await reconcileUncertainRelayTx({
      provider: {
        getTransactionReceipt: async () => ({ status: 0 }),
        getTransaction: async () => null,
      },
      sentTxHash: claim.previousTxHash!,
      submissionId: 99,
      holder: '0xnew_holder',
      releaseLock: mockRelease,
      checkExpiredLock: true,
      cacheBypassDelayMs: 0,
    })
    expect(revertedExpired.outcome).to.equal('reverted_released')
    expect(releaseCalls).to.equal(1) // unchanged

    // (3) receipt=null + getTransaction non-null (still in mempool) -> pending_preserved
    const inMempool = await reconcileUncertainRelayTx({
      provider: {
        getTransactionReceipt: async () => null,
        getTransaction: async () => ({ hash: claim.previousTxHash }),
      },
      sentTxHash: claim.previousTxHash!,
      submissionId: 99,
      holder: '0xnew_holder',
      releaseLock: mockRelease,
      checkExpiredLock: true,
      cacheBypassDelayMs: 0,
    })
    expect(inMempool.outcome).to.equal('pending_preserved')
    expect(releaseCalls).to.equal(2)

    // (4) getTransactionReceipt throws -> pending_preserved even if getTransaction would return null
    let getTxCalledOnReceiptErr = false
    const receiptErr = await reconcileUncertainRelayTx({
      provider: {
        getTransactionReceipt: async () => { throw new Error('RPC 503') },
        getTransaction: async () => {
          getTxCalledOnReceiptErr = true
          return null
        },
      },
      sentTxHash: claim.previousTxHash!,
      submissionId: 99,
      holder: '0xnew_holder',
      releaseLock: mockRelease,
      checkExpiredLock: true,
      cacheBypassDelayMs: 0,
    })
    expect(receiptErr.outcome).to.equal('pending_preserved')
    expect(getTxCalledOnReceiptErr).to.equal(false)
    expect(releaseCalls).to.equal(3)

    // (5) receipt=null + getTransaction=null (dropped / never reached) -> dropped_can_retry
    const dropped = await reconcileUncertainRelayTx({
      provider: {
        getTransactionReceipt: async () => null,
        getTransaction: async () => null,
      },
      sentTxHash: claim.previousTxHash!,
      submissionId: 99,
      holder: '0xnew_holder',
      releaseLock: mockRelease,
      checkExpiredLock: true,
      cacheBypassDelayMs: 0,
    })
    expect(dropped.outcome).to.equal('dropped_can_retry')
    expect(releaseCalls).to.equal(3) // unchanged
  })

  it('returns true on releaseChallengeLock DB success, false on { count: 0 }, and false on DB error', async () => {
    const okDb = {
      challengeLock: {
        updateMany: async () => ({ count: 1 }),
        update: async () => ({}),
      },
    }
    const zeroCountDb = {
      challengeLock: {
        updateMany: async () => ({ count: 0 }),
        update: async () => ({}),
      },
    }
    const failDb = {
      challengeLock: {
        updateMany: async () => { throw new Error('DB connection lost') },
        update: async () => { throw new Error('DB connection lost') },
      },
    }

    const ok = await releaseChallengeLock('relayBatch', 101, 0, 'success', '0xtx', '0xholder', okDb as any)
    expect(ok).to.equal(true)

    const missed = await releaseChallengeLock('relayBatch', 101, 0, 'success', '0xtx', '0xwrong_holder', zeroCountDb as any)
    expect(missed).to.equal(false)

    const failed = await releaseChallengeLock('relayBatch', 101, 0, 'error', undefined, '0xholder', failDb as any)
    expect(failed).to.equal(false)
  })

  it('guards populate..broadcastTransaction inside runWithWalletLock and executes wait() outside the lock', async () => {
    const fakeSignedTx = '0x02f8650180843b9aca00843b9aca008252089411111111111111111111111111111111111111118080c080a0' + 'cc'.repeat(32) + 'a0' + 'dd'.repeat(32)
    const expectedHash = keccak256(fakeSignedTx)
    const events: string[] = []
    let lockHeld = false

    const relayFn: any = async () => { throw new Error('should not use fallback') }
    relayFn.populateTransaction = async () => {
      events.push(`contract.populate:${lockHeld}`)
      return { to: '0xRelay', data: '0x1234' }
    }

    const res = await sendRelayChallengeWithPrecomputedHash({
      relayContract: { relayChallengeBatch: relayFn },
      signer: {
        populateTransaction: async (req) => {
          events.push(`signer.populate:${lockHeld}`)
          return { ...req, nonce: 42 }
        },
        signTransaction: async () => {
          events.push(`signer.sign:${lockHeld}`)
          return fakeSignedTx
        },
      },
      provider: {
        broadcastTransaction: async () => {
          events.push(`provider.broadcast:${lockHeld}`)
          return {
            hash: expectedHash,
            wait: async () => {
              events.push(`tx.wait:${lockHeld}`)
              return { hash: expectedHash }
            },
          }
        },
      },
      destEid: 40231,
      submissionId: 102,
      networkId: 1,
      checkpointIds: [2],
      overrides: { value: 1000n, gasLimit: 260_000n },
      onTxHashComputed: () => { events.push(`onTxHash:${lockHeld}`) },
      runWithWalletLock: async (fn) => {
        lockHeld = true
        try {
          return await fn()
        } finally {
          lockHeld = false
        }
      },
    })

    expect(res.txHash).to.equal(expectedHash)
    expect(res.receipt?.hash).to.equal(expectedHash)
    expect(events).to.deep.equal([
      'contract.populate:true',
      'signer.populate:true',
      'signer.sign:true',
      'onTxHash:true',
      'provider.broadcast:true',
      'tx.wait:false',
    ])
  })
})
