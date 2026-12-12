import { expect } from 'chai'
import {
  handleSessionCreated,
  handleSessionRevoked,
  handleAuthenticated,
  processL2EventBatch,
  syncL2EventChunk,
  MAX_PG_BIGINT,
  type L2EventHandlerDeps,
  type L2EventItem,
} from '../../../src/services/ChainSyncService/l2EventHandlers'

const OWNER = '0x000000000000000000000000000000000000aAaA'
const SESSION = '0x000000000000000000000000000000000000bBbB'

const sampleCreatedArgs = {
  owner: OWNER,
  sessionKey: SESSION,
  expiry: 1_900_000_000n,
  scopeBitmap: 3,
  spendLimit: 1000n,
  perActionTipRate: 10n,
}

const sampleRevokedArgs = {
  owner: OWNER,
  sessionKey: SESSION,
}

const sampleAuthedArgs = {
  cawClientId: 1,
  tokenId: 42,
}

function makeDeps(overrides?: {
  sessionKeyFindUnique?: (args: any) => Promise<any>
  sessionKeyUpsert?: (args: any) => Promise<any>
  sessionKeyUpdateMany?: (args: any) => Promise<any>
  userFindFirst?: (args: any) => Promise<any>
  txQueueUpdateMany?: (args: any) => Promise<{ count: number }>
  txQueueFindMany?: (args: any) => Promise<Array<{ id: any; signedTx: any; payload: any }>>
  txQueueUpdate?: (args: any) => Promise<any>
  networkAuthUpsert?: (args: any) => Promise<any>
  verifyTypedData?: L2EventHandlerDeps['verifyTypedData']
}): L2EventHandlerDeps {
  return {
    db: {
      sessionKey: {
        findUnique: overrides?.sessionKeyFindUnique ?? (async () => null),
        upsert: overrides?.sessionKeyUpsert ?? (async () => ({})),
        updateMany: overrides?.sessionKeyUpdateMany ?? (async () => ({ count: 1 })),
      },
      user: {
        findFirst: overrides?.userFindFirst ?? (async () => ({ tokenId: 42 })),
      },
      txQueue: {
        updateMany: overrides?.txQueueUpdateMany ?? (async () => ({ count: 0 })),
        findMany: overrides?.txQueueFindMany ?? (async () => []),
        update: overrides?.txQueueUpdate ?? (async () => ({})),
      },
      networkAuth: {
        upsert: overrides?.networkAuthUpsert ?? (async () => ({})),
      },
    },
    verifyTypedData: overrides?.verifyTypedData ?? (() => SESSION),
  }
}

describe('ChainSyncService L2 event handlers & cursor hold (M6-1)', () => {
  it('(1) returns true and executes SessionCreated, SessionRevoked, Authenticated in order when all succeed', async () => {
    const order: string[] = []
    const deps = makeDeps({
      sessionKeyUpsert: async () => {
        order.push('created:upsert')
        return {}
      },
      sessionKeyUpdateMany: async () => {
        order.push('revoked:updateMany')
        return { count: 1 }
      },
      networkAuthUpsert: async () => {
        order.push('authed:upsert')
        return {}
      },
    })

    const batch: L2EventItem[] = [
      { kind: 'created', ev: { args: sampleCreatedArgs } },
      { kind: 'revoked', ev: { args: sampleRevokedArgs } },
      { kind: 'authed', ev: { args: sampleAuthedArgs } },
    ]

    const ok = await processL2EventBatch(batch, deps)
    expect(ok).to.equal(true)
    expect(order).to.deep.equal(['created:upsert', 'revoked:updateMany', 'authed:upsert'])
  })

  it('(2) returns false and stops processing subsequent events when SessionCreated sessionKey.upsert throws DB error', async () => {
    const calls: string[] = []
    const deps = makeDeps({
      sessionKeyUpsert: async () => {
        calls.push('created:upsert')
        throw new Error('DB connection lost')
      },
      sessionKeyUpdateMany: async () => {
        calls.push('revoked:updateMany')
        return { count: 1 }
      },
      networkAuthUpsert: async () => {
        calls.push('authed:upsert')
        return {}
      },
    })

    const batch: L2EventItem[] = [
      { kind: 'created', ev: { args: sampleCreatedArgs } },
      { kind: 'revoked', ev: { args: sampleRevokedArgs } },
      { kind: 'authed', ev: { args: sampleAuthedArgs } },
    ]

    const ok = await processL2EventBatch(batch, deps)
    expect(ok).to.equal(false)
    expect(calls).to.deep.equal(['created:upsert'])
  })

  it('(3) returns false when inner TxQueue DB operation (txQueue.updateMany) fails in handleSessionCreated', async () => {
    const deps = makeDeps({
      txQueueUpdateMany: async () => {
        throw new Error('lock timeout')
      },
    })

    const ok = await handleSessionCreated(sampleCreatedArgs, deps)
    expect(ok).to.equal(false)
  })

  it('(4) skips bad verifyTypedData rows (poison-pill avoidance) and returns true, but returns false when txQueue.update throws DB error', async () => {
    const badRow = {
      id: 1,
      signedTx: '0xbad',
      payload: {
        domain: { name: 'CAW' },
        types: { ActionData: [{ name: 'sender', type: 'uint256' }] },
        data: { sender: 42 },
      },
    }
    const validRow = {
      id: 2,
      signedTx: '0xgood',
      payload: {
        domain: { name: 'CAW' },
        types: { ActionData: [{ name: 'sender', type: 'uint256' }] },
        data: { sender: 42 },
      },
    }

    // Sub-case A: verifyTypedData throws on badRow, validRow updates cleanly -> true
    const updatedIds: number[] = []
    const depsPoisonPill = makeDeps({
      txQueueFindMany: async () => [badRow, validRow],
      verifyTypedData: (_domain, _types, _data, sig) => {
        if (sig === '0xbad') throw new Error('invalid signature')
        return SESSION
      },
      txQueueUpdate: async (args) => {
        updatedIds.push(args.where.id)
        return {}
      },
    })

    const okPoison = await handleSessionCreated(sampleCreatedArgs, depsPoisonPill)
    expect(okPoison).to.equal(true)
    expect(updatedIds).to.deep.equal([2])

    // Sub-case B: valid signature recovered, but txQueue.update throws DB error -> false
    const depsDbFail = makeDeps({
      txQueueFindMany: async () => [validRow],
      verifyTypedData: () => SESSION,
      txQueueUpdate: async () => {
        throw new Error('deadlock detected')
      },
    })

    const okDbFail = await handleSessionCreated(sampleCreatedArgs, depsDbFail)
    expect(okDbFail).to.equal(false)
  })

  it('(5) returns false when SessionRevoked sessionKey.updateMany throws DB error', async () => {
    const deps = makeDeps({
      sessionKeyUpdateMany: async () => {
        throw new Error('DB read-only')
      },
    })

    const ok = await handleSessionRevoked(sampleRevokedArgs, deps)
    expect(ok).to.equal(false)
  })

  it('(6) returns false when Authenticated networkAuth.upsert throws DB error', async () => {
    const deps = makeDeps({
      networkAuthUpsert: async () => {
        throw new Error('connection reset')
      },
    })

    const ok = await handleAuthenticated(sampleAuthedArgs, deps)
    expect(ok).to.equal(false)
  })

  it('(7) converges cleanly on chunk replay after mid-batch DB failure without reviving revoked key or resetting spent', async () => {
    // Stateful in-memory DB mock
    const sessionKeys = new Map<string, {
      ownerAddress: string
      sessionAddress: string
      expiry: bigint
      scopeBitmap: number
      spendLimit: string
      perActionTipRate: string
      revokedAt: Date | null
      spent: string
      lastSyncedAt: Date
    }>()
    const txQueueRows: Array<{
      id: number
      senderId: number
      status: string
      pendingDepositTxHash: string | null
      pendingQuickSignTxHash: string | null
      reason: string | null
    }> = [
      {
        id: 101,
        senderId: 42,
        status: 'waiting_for_deposit',
        pendingDepositTxHash: null,
        pendingQuickSignTxHash: '0xquicksign_tx_hash',
        reason: 'waiting for quick sign session',
      },
    ]
    const networkAuths = new Map<string, {
      networkId: number
      tokenId: number
      authenticated: boolean
      lastSyncedAt: Date
    }>()

    let authAttempts = 0
    let upsertCount = 0
    let stateRightAfterReplayCreated: { revokedAt: Date | null; spent: string } | null = null

    const deps: L2EventHandlerDeps = {
      db: {
        sessionKey: {
          findUnique: async (args: any) => {
            const { ownerAddress, sessionAddress } = args.where.ownerAddress_sessionAddress
            return sessionKeys.get(`${ownerAddress}:${sessionAddress}`) ?? null
          },
          upsert: async (args: any) => {
            upsertCount++
            const { ownerAddress, sessionAddress } = args.where.ownerAddress_sessionAddress
            const key = `${ownerAddress}:${sessionAddress}`
            const existing = sessionKeys.get(key)
            if (existing) {
              sessionKeys.set(key, {
                ...existing,
                ...args.update,
              })
            } else {
              sessionKeys.set(key, {
                ownerAddress,
                sessionAddress,
                expiry: args.create.expiry,
                scopeBitmap: args.create.scopeBitmap,
                spendLimit: args.create.spendLimit,
                perActionTipRate: args.create.perActionTipRate,
                revokedAt: null,
                spent: '0',
                lastSyncedAt: args.create.lastSyncedAt,
              })
            }
            const after = sessionKeys.get(key)!
            if (upsertCount === 2) {
              // Snapshot right after SessionCreated runs during replay, BEFORE SessionRevoked runs
              stateRightAfterReplayCreated = { revokedAt: after.revokedAt, spent: after.spent }
            }
            return after
          },
          updateMany: async (args: any) => {
            let count = 0
            for (const row of sessionKeys.values()) {
              if (
                row.ownerAddress === args.where.ownerAddress &&
                row.sessionAddress === args.where.sessionAddress &&
                (args.where.revokedAt === null ? row.revokedAt === null : true)
              ) {
                row.revokedAt = args.data.revokedAt
                row.lastSyncedAt = args.data.lastSyncedAt
                count++
              }
            }
            return { count }
          },
        },
        user: {
          findFirst: async (args: any) => {
            return args.where.address === OWNER.toLowerCase() ? { tokenId: 42 } : null
          },
        },
        txQueue: {
          updateMany: async (args: any) => {
            let count = 0
            for (const row of txQueueRows) {
              if (row.senderId !== args.where.senderId) continue
              if (args.where.pendingQuickSignTxHash?.not === null) {
                if (row.pendingQuickSignTxHash === null) continue
                row.pendingQuickSignTxHash = args.data.pendingQuickSignTxHash
                count++
              } else if (
                args.where.status === 'waiting_for_deposit' &&
                args.where.pendingDepositTxHash === null &&
                args.where.pendingQuickSignTxHash === null
              ) {
                if (
                  row.status === 'waiting_for_deposit' &&
                  row.pendingDepositTxHash === null &&
                  row.pendingQuickSignTxHash === null
                ) {
                  row.status = args.data.status
                  row.reason = args.data.reason
                  count++
                }
              }
            }
            return { count }
          },
          findMany: async () => [],
          update: async () => ({}),
        },
        networkAuth: {
          upsert: async (args: any) => {
            authAttempts++
            if (authAttempts === 1) {
              throw new Error('transient DB outage on Authenticated')
            }
            const { networkId, tokenId } = args.where.networkId_tokenId
            const key = `${networkId}:${tokenId}`
            const record = {
              networkId,
              tokenId,
              authenticated: args.create.authenticated,
              lastSyncedAt: args.create.lastSyncedAt,
            }
            networkAuths.set(key, record)
            return record
          },
        },
      },
      verifyTypedData: () => SESSION,
    }

    const batch: L2EventItem[] = [
      { kind: 'created', ev: { blockNumber: 100, index: 0, args: sampleCreatedArgs } },
      { kind: 'revoked', ev: { blockNumber: 100, index: 1, args: sampleRevokedArgs } },
      { kind: 'authed', ev: { blockNumber: 100, index: 2, args: sampleAuthedArgs } },
    ]

    // 1st attempt: SessionCreated + SessionRevoked succeed, Authenticated fails -> false (cursor held)
    const firstOk = await processL2EventBatch(batch, deps)
    expect(firstOk).to.equal(false)

    // Simulate accumulated spend before replay
    const key = `${OWNER.toLowerCase()}:${SESSION.toLowerCase()}`
    sessionKeys.get(key)!.spent = '500'

    // 2nd attempt (replay after DB recovery): entire chunk replays and converges cleanly -> true
    const secondOk = await processL2EventBatch(batch, deps)
    expect(secondOk).to.equal(true)

    // Even right after replayed SessionCreated (before SessionRevoked), revokedAt was never cleared and spent was never reset
    expect(stateRightAfterReplayCreated).to.not.equal(null)
    expect(stateRightAfterReplayCreated!.revokedAt).to.not.equal(null)
    expect(stateRightAfterReplayCreated!.spent).to.equal('500')

    const sessionRow = sessionKeys.get(key)
    expect(sessionRow).to.not.equal(undefined)
    expect(sessionRow!.revokedAt).to.not.equal(null)
    expect(sessionRow!.spent).to.equal('500')

    const authRow = networkAuths.get('1:42')
    expect(authRow).to.not.equal(undefined)
    expect(authRow!.authenticated).to.equal(true)

    expect(txQueueRows[0].pendingQuickSignTxHash).to.equal(null)
    expect(txQueueRows[0].status).to.equal('pending')
  })

  it('(8) clamps uint64 expiry > MAX_PG_BIGINT to MAX_PG_BIGINT and preserves revokedAt/spent on replay', async () => {
    const store = new Map<string, any>()
    const deps = makeDeps({
      sessionKeyFindUnique: async (args: any) => {
        const { ownerAddress, sessionAddress } = args.where.ownerAddress_sessionAddress
        return store.get(`${ownerAddress}:${sessionAddress}`) ?? null
      },
      sessionKeyUpsert: async (args: any) => {
        const { ownerAddress, sessionAddress } = args.where.ownerAddress_sessionAddress
        const key = `${ownerAddress}:${sessionAddress}`
        const existing = store.get(key)
        if (existing) {
          store.set(key, { ...existing, ...args.update })
        } else {
          store.set(key, {
            ...args.create,
            revokedAt: null,
            spent: '0',
          })
        }
        return store.get(key)
      },
    })

    const hugeExpiryArgs = { ...sampleCreatedArgs, expiry: 1n << 63n } // 2^63 (exceeds INT8 max)

    // 1st run: clamped to MAX_PG_BIGINT and returns true (cursor advances)
    const ok1 = await processL2EventBatch([{ kind: 'created', ev: { args: hugeExpiryArgs } }], deps)
    expect(ok1).to.equal(true)

    const key = `${OWNER.toLowerCase()}:${SESSION.toLowerCase()}`
    const row = store.get(key)
    expect(row.expiry).to.equal(MAX_PG_BIGINT)

    // Simulate revocation + spend before replay
    row.revokedAt = new Date('2026-12-12T00:00:00Z')
    row.spent = '777'

    // 2nd run (replay of same huge-expiry event): matches clamped expiry, preserves revokedAt & spent
    const ok2 = await processL2EventBatch([{ kind: 'created', ev: { args: hugeExpiryArgs } }], deps)
    expect(ok2).to.equal(true)
    expect(store.get(key).expiry).to.equal(MAX_PG_BIGINT)
    expect(store.get(key).revokedAt).to.not.equal(null)
    expect(store.get(key).spent).to.equal('777')
  })

  it('(9) holds cursor (fail-closed) and logs CRITICAL on non-retryable DB errors (P2020 / PrismaClientValidationError), and holds cursor without CRITICAL on transient DB errors', async () => {
    const p2020 = Object.assign(new Error('Value out of range for the type'), { code: 'P2020' })
    const validationErr = Object.assign(new Error('Invalid argument'), { name: 'PrismaClientValidationError' })
    const p1001 = Object.assign(new Error('Can not reach database server'), { code: 'P1001' })

    const origError = console.error
    const logged: string[] = []
    console.error = (...args: any[]) => {
      logged.push(args.map(String).join(' '))
    }

    try {
      for (const nonRetryableErr of [p2020, validationErr]) {
        // 1. handleSessionCreated outer catch
        logged.length = 0
        let subsequentCalled = false
        const depsOuter = makeDeps({
          sessionKeyUpsert: async () => { throw nonRetryableErr },
          sessionKeyUpdateMany: async () => { subsequentCalled = true; return { count: 1 } },
        })
        const okOuter = await processL2EventBatch(
          [
            { kind: 'created', ev: { args: sampleCreatedArgs } },
            { kind: 'revoked', ev: { args: sampleRevokedArgs } },
          ],
          depsOuter,
        )
        expect(okOuter).to.equal(false)
        expect(subsequentCalled).to.equal(false)
        expect(logged.some(m => m.includes('[ChainSync:L2Events] CRITICAL:'))).to.equal(true)

        // 2. handleSessionCreated inner txQueueRecovery catch
        logged.length = 0
        const depsInner = makeDeps({
          txQueueUpdateMany: async () => { throw nonRetryableErr },
        })
        expect(await processL2EventBatch([{ kind: 'created', ev: { args: sampleCreatedArgs } }], depsInner)).to.equal(false)
        expect(logged.some(m => m.includes('[ChainSync:L2Events] CRITICAL:'))).to.equal(true)

        // 3. handleSessionRevoked catch
        logged.length = 0
        const depsRevoked = makeDeps({
          sessionKeyUpdateMany: async () => { throw nonRetryableErr },
        })
        expect(await processL2EventBatch([{ kind: 'revoked', ev: { args: sampleRevokedArgs } }], depsRevoked)).to.equal(false)
        expect(logged.some(m => m.includes('[ChainSync:L2Events] CRITICAL:'))).to.equal(true)

        // 4. handleAuthenticated catch
        logged.length = 0
        const depsAuthed = makeDeps({
          networkAuthUpsert: async () => { throw nonRetryableErr },
        })
        expect(await processL2EventBatch([{ kind: 'authed', ev: { args: sampleAuthedArgs } }], depsAuthed)).to.equal(false)
        expect(logged.some(m => m.includes('[ChainSync:L2Events] CRITICAL:'))).to.equal(true)
      }

      // Transient DB error (P1001) -> held, returns false, no CRITICAL log
      logged.length = 0
      const depsTransientP1001 = makeDeps({
        sessionKeyUpsert: async () => { throw p1001 },
      })
      expect(await processL2EventBatch([{ kind: 'created', ev: { args: sampleCreatedArgs } }], depsTransientP1001)).to.equal(false)
      expect(logged.some(m => m.includes('CRITICAL:'))).to.equal(false)

      // Generic Error -> held, returns false, no CRITICAL log
      logged.length = 0
      const depsGeneric = makeDeps({
        networkAuthUpsert: async () => { throw new Error('unexpected DB error') },
      })
      expect(await processL2EventBatch([{ kind: 'authed', ev: { args: sampleAuthedArgs } }], depsGeneric)).to.equal(false)
      expect(logged.some(m => m.includes('CRITICAL:'))).to.equal(false)
    } finally {
      console.error = origError
    }
  })

  it('(10) getLogs failure logs "getLogs failed for range", calls onRpcError, and holds cursor', async () => {
    const errors: string[] = []
    let rpcErrorCalls = 0
    let savedBlock: number | null = null

    const res = await syncL2EventChunk(101, 200, {
      fetchEvents: async () => { throw new Error('RPC rate limit exceeded') },
      processBatch: async () => true,
      saveCheckpoint: async (b) => { savedBlock = b },
      onRpcError: () => { rpcErrorCalls++ },
      logger: {
        warn: () => {},
        error: (...args: any[]) => { errors.push(args.map(String).join(' ')) },
      },
    })

    expect(res.ok).to.equal(false)
    expect(res.failedStage).to.equal('getLogs')
    expect(rpcErrorCalls).to.equal(1)
    expect(savedBlock).to.equal(null)
    expect(errors.some(m => m.includes('getLogs failed for range 101-200'))).to.equal(true)
  })

  it('(11) event processing throw logs "event processing failed for range", does not log getLogs failed, does not call onRpcError, and holds cursor', async () => {
    const errors: string[] = []
    let rpcErrorCalls = 0
    let savedBlock: number | null = null

    const res = await syncL2EventChunk(201, 300, {
      fetchEvents: async () => [{ kind: 'created', ev: { args: sampleCreatedArgs } }],
      processBatch: async () => { throw new Error('unexpected handler crash') },
      saveCheckpoint: async (b) => { savedBlock = b },
      onRpcError: () => { rpcErrorCalls++ },
      logger: {
        warn: () => {},
        error: (...args: any[]) => { errors.push(args.map(String).join(' ')) },
      },
    })

    expect(res.ok).to.equal(false)
    expect(res.failedStage).to.equal('eventProcessing')
    expect(rpcErrorCalls).to.equal(0)
    expect(savedBlock).to.equal(null)
    expect(errors.some(m => m.includes('event processing failed for range 201-300'))).to.equal(true)
    expect(errors.some(m => m.includes('getLogs failed'))).to.equal(false)
  })

  it('(12) checkpoint persistence failure logs "checkpoint persistence failed for range", does not log getLogs failed, does not call onRpcError, and holds cursor', async () => {
    const errors: string[] = []
    let rpcErrorCalls = 0
    let cursorAdvanced = false

    const res = await syncL2EventChunk(301, 400, {
      fetchEvents: async () => [{ kind: 'authed', ev: { args: sampleAuthedArgs } }],
      processBatch: async () => true,
      saveCheckpoint: async () => { throw new Error('ChainData upsert timeout') },
      onRpcError: () => { rpcErrorCalls++ },
      logger: {
        warn: () => {},
        error: (...args: any[]) => { errors.push(args.map(String).join(' ')) },
      },
    })
    if (res.ok) cursorAdvanced = true

    expect(res.ok).to.equal(false)
    expect(res.failedStage).to.equal('checkpoint')
    expect(rpcErrorCalls).to.equal(0)
    expect(cursorAdvanced).to.equal(false)
    expect(errors.some(m => m.includes('checkpoint persistence failed for range 301-400'))).to.equal(true)
    expect(errors.some(m => m.includes('getLogs failed'))).to.equal(false)
  })
})
