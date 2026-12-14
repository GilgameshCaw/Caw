import assert from 'node:assert/strict'
import { prisma } from '../../../src/prismaClient'
import {
  rollbackFailedFollowFromTxQueue,
  type FailedTxQueueRecordLike,
} from '../../../src/services/DataCleaner/failedFollowRollback'

const dbName = (process.env.DATABASE_URL || '').split('?')[0].split('/').pop() || ''
const describeDb = dbName.startsWith('caw_test_') ? describe : describe.skip

interface FollowRow {
  id: number
  followerId: number
  followingId: number
  status: 'PENDING' | 'SUCCESS' | 'FAILED'
  action: 'FOLLOW' | 'UNFOLLOW'
  updatedAt: Date
}

interface TxQueueRow {
  id: number
  senderId: number
  status: string
  createdAt: Date
  updatedAt: Date
  payload: any
}

function createInMemoryPrisma(opts?: {
  follows?: FollowRow[]
  txQueue?: TxQueueRow[]
  onBeforeUpdateMany?: (follows: Map<string, FollowRow>) => void
}) {
  const keyOf = (followerId: number, followingId: number) => `${followerId}:${followingId}`
  let follows = new Map<string, FollowRow>()
  for (const f of opts?.follows ?? []) {
    follows.set(keyOf(f.followerId, f.followingId), { ...f, updatedAt: new Date(f.updatedAt) })
  }
  const txQueue: TxQueueRow[] = (opts?.txQueue ?? []).map((t) => ({
    ...t,
    createdAt: new Date(t.createdAt),
    updatedAt: new Date(t.updatedAt),
  }))

  let nextFollowId = 100
  const txQueueFindManyWheres: any[] = []

  const prismaClient = {
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      // Snapshot for transactional rollback on error
      const snapshot = new Map<string, FollowRow>()
      for (const [k, v] of follows.entries()) {
        snapshot.set(k, { ...v, updatedAt: new Date(v.updatedAt) })
      }
      const tx = {
        follow: {
          findUnique: async ({ where }: any) => {
            const k = keyOf(where.followerId_followingId.followerId, where.followerId_followingId.followingId)
            const row = follows.get(k)
            return row ? { ...row, updatedAt: new Date(row.updatedAt) } : null
          },
          updateMany: async ({ where, data }: any) => {
            opts?.onBeforeUpdateMany?.(follows)
            let count = 0
            for (const row of follows.values()) {
              if (
                row.id === where.id &&
                row.status === where.status &&
                row.action === where.action &&
                row.updatedAt.getTime() === where.updatedAt.getTime()
              ) {
                if (data.status !== undefined) row.status = data.status
                if (data.action !== undefined) row.action = data.action
                row.updatedAt = new Date(row.updatedAt.getTime() + 1)
                count++
              }
            }
            return { count }
          },
          upsert: async ({ where, create, update }: any) => {
            const k = keyOf(where.followerId_followingId.followerId, where.followerId_followingId.followingId)
            const existing = follows.get(k)
            if (!existing) {
              const created: FollowRow = {
                id: nextFollowId++,
                followerId: create.followerId,
                followingId: create.followingId,
                status: create.status,
                action: create.action,
                updatedAt: new Date(),
              }
              follows.set(k, created)
              return { ...created }
            }
            if (update.status !== undefined) existing.status = update.status
            if (update.action !== undefined) existing.action = update.action
            existing.updatedAt = new Date(existing.updatedAt.getTime() + 1)
            return { ...existing }
          },
        },
        txQueue: {
          findMany: async ({ where }: any) => {
            txQueueFindManyWheres.push(where)
            return txQueue
              .filter((row) => {
                if (where?.senderId !== undefined && row.senderId !== where.senderId) return false
                if (where?.OR) {
                  return where.OR.some((cond: any) => {
                    if (cond.createdAt?.gt) {
                      return row.createdAt.getTime() > cond.createdAt.gt.getTime()
                    }
                    if (cond.createdAt instanceof Date && cond.id?.gt !== undefined) {
                      return row.createdAt.getTime() === cond.createdAt.getTime() && row.id > cond.id.gt
                    }
                    return false
                  })
                }
                return true
              })
              .map((row) => ({ id: row.id, payload: row.payload }))
          },
        },
      }
      try {
        return await fn(tx)
      } catch (err) {
        follows = snapshot
        throw err
      }
    },
  }

  return {
    prismaClient,
    txQueueFindManyWheres,
    getFollow: (followerId: number, followingId: number) => follows.get(keyOf(followerId, followingId)),
  }
}

describe('DataCleaner failedFollowRollback', () => {
  const t1 = new Date('2026-12-14T10:00:00Z')
  const t2 = new Date('2026-12-14T10:05:00Z')
  const t3 = new Date('2026-12-14T10:10:00Z')

  it('1. stale FOLLOW failure does not clobber a newer PENDING UNFOLLOW', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 1, followerId: 10, followingId: 20, status: 'PENDING', action: 'UNFOLLOW', updatedAt: t1 }],
    })
    const statusCalls: any[] = []
    const txRecord: FailedTxQueueRecordLike = { id: 1, createdAt: t1, updatedAt: t2 }

    const res = await rollbackFailedFollowFromTxQueue(
      txRecord,
      { actionType: 4, senderId: 10, receiverId: 20 },
      {
        prismaClient: db.prismaClient,
        onStatusChanged: async (...args) => { statusCalls.push(args) },
      },
    )

    assert.deepEqual(res, { rolledBack: false, reason: 'state_mismatch' })
    assert.equal(db.getFollow(10, 20)?.status, 'PENDING')
    assert.equal(db.getFollow(10, 20)?.action, 'UNFOLLOW')
    assert.equal(statusCalls.length, 0)
  })

  it('2. stale UNFOLLOW failure does not mark a newer PENDING FOLLOW as SUCCESS', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 2, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t1 }],
    })
    const statusCalls: any[] = []
    const txRecord: FailedTxQueueRecordLike = { id: 2, createdAt: t1, updatedAt: t2 }

    const res = await rollbackFailedFollowFromTxQueue(
      txRecord,
      { actionType: 5, senderId: 10, receiverId: 20 },
      {
        prismaClient: db.prismaClient,
        onStatusChanged: async (...args) => { statusCalls.push(args) },
      },
    )

    assert.deepEqual(res, { rolledBack: false, reason: 'state_mismatch' })
    assert.equal(db.getFollow(10, 20)?.status, 'PENDING')
    assert.equal(db.getFollow(10, 20)?.action, 'FOLLOW')
    assert.equal(statusCalls.length, 0)
  })

  it('3. protects a newer same-action operation via both updatedAt guard and newer TxQueue guard', async () => {
    // (a) pending.updatedAt > txRecord.updatedAt
    const dbTime = createInMemoryPrisma({
      follows: [{ id: 3, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t3 }],
    })
    const resTime = await rollbackFailedFollowFromTxQueue(
      { id: 10, createdAt: t1, updatedAt: t2 },
      { actionType: 'follow', senderId: 10, receiverId: 20 },
      { prismaClient: dbTime.prismaClient, onStatusChanged: async () => {} },
    )
    assert.deepEqual(resTime, { rolledBack: false, reason: 'newer_follow_row' })
    assert.equal(dbTime.getFollow(10, 20)?.status, 'PENDING')

    // (b) Old tx failed late (txRecord.updatedAt = t3 >= pending.updatedAt = t2),
    // but a newer non-retried TxQueue row exists (createdAt = t2 > t1)
    const dbQueue = createInMemoryPrisma({
      follows: [{ id: 4, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t2 }],
      txQueue: [
        {
          id: 20,
          senderId: 10,
          status: 'pending',
          createdAt: t2,
          updatedAt: t2,
          payload: { data: { actionType: 4, senderId: 10, receiverId: 20 } },
        },
      ],
    })
    const resQueue = await rollbackFailedFollowFromTxQueue(
      { id: 10, createdAt: t1, updatedAt: t3 },
      { actionType: 4, senderId: 10, receiverId: 20 },
      { prismaClient: dbQueue.prismaClient, onStatusChanged: async () => {} },
    )
    assert.deepEqual(resQueue, { rolledBack: false, reason: 'newer_txqueue_exists' })
    assert.equal(dbQueue.getFollow(10, 20)?.status, 'PENDING')
    assert.equal(dbQueue.txQueueFindManyWheres.length, 1)
    assert.equal(dbQueue.txQueueFindManyWheres[0].senderId, 10)
  })

  it('4. legitimate FOLLOW failure marks status=FAILED, scopes txQueue query by senderId, and ignores other users newer TxQueue rows', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 5, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t1 }],
      txQueue: [
        {
          id: 99,
          senderId: 999,
          status: 'pending',
          createdAt: t2,
          updatedAt: t2,
          payload: { data: { actionType: 4, senderId: 999, receiverId: 20 } },
        },
      ],
    })
    const statusCalls: any[] = []

    const res = await rollbackFailedFollowFromTxQueue(
      { id: 10, createdAt: t1, updatedAt: t2 },
      { actionType: 4, senderId: 10, receiverId: 20 },
      {
        prismaClient: db.prismaClient,
        onStatusChanged: async (tx, model, id, from, to, meta) => {
          assert.ok(tx)
          statusCalls.push({ model, id, from, to, meta })
        },
      },
    )

    assert.deepEqual(res, { rolledBack: true, action: 'FOLLOW' })
    assert.equal(db.getFollow(10, 20)?.status, 'FAILED')
    assert.equal(db.txQueueFindManyWheres.length, 1)
    assert.equal(db.txQueueFindManyWheres[0].senderId, 10)
    assert.deepEqual(statusCalls, [
      { model: 'follow', id: 5, from: 'PENDING', to: 'FAILED', meta: { followerId: 10, followingId: 20 } },
    ])
  })

  it('5. legitimate UNFOLLOW failure reverts to SUCCESS/FOLLOW and calls countManager.onStatusChanged(PENDING -> SUCCESS-undo) once in tx', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 6, followerId: 10, followingId: 20, status: 'PENDING', action: 'UNFOLLOW', updatedAt: t1 }],
    })
    const statusCalls: any[] = []

    const res = await rollbackFailedFollowFromTxQueue(
      { id: 11, createdAt: t1, updatedAt: t2 },
      { actionType: 'unfollow', senderId: 10, receiverId: 20 },
      {
        prismaClient: db.prismaClient,
        onStatusChanged: async (tx, model, id, from, to, meta) => {
          assert.ok(tx)
          statusCalls.push({ model, id, from, to, meta })
        },
      },
    )

    assert.deepEqual(res, { rolledBack: true, action: 'UNFOLLOW' })
    assert.equal(db.getFollow(10, 20)?.status, 'SUCCESS')
    assert.equal(db.getFollow(10, 20)?.action, 'FOLLOW')
    assert.deepEqual(statusCalls, [
      { model: 'follow', id: 6, from: 'PENDING', to: 'SUCCESS-undo', meta: { followerId: 10, followingId: 20 } },
    ])
  })

  it('6. repeated processing of the same failed TxQueue row does not double-update counts', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 7, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t1 }],
    })
    const statusCalls: any[] = []
    const txRecord: FailedTxQueueRecordLike = { id: 12, createdAt: t1, updatedAt: t2 }

    const res1 = await rollbackFailedFollowFromTxQueue(
      txRecord,
      { actionType: 4, senderId: 10, receiverId: 20 },
      { prismaClient: db.prismaClient, onStatusChanged: async (...a) => { statusCalls.push(a) } },
    )
    const res2 = await rollbackFailedFollowFromTxQueue(
      txRecord,
      { actionType: 4, senderId: 10, receiverId: 20 },
      { prismaClient: db.prismaClient, onStatusChanged: async (...a) => { statusCalls.push(a) } },
    )

    assert.deepEqual(res1, { rolledBack: true, action: 'FOLLOW' })
    assert.deepEqual(res2, { rolledBack: false, reason: 'state_mismatch' })
    assert.equal(statusCalls.length, 1)
  })

  it('7. concurrent update between findUnique and CAS updateMany returns count=0 and skips countManager', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 8, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t1 }],
      onBeforeUpdateMany: (follows) => {
        const row = follows.get('10:20')!
        row.updatedAt = t3 // concurrent re-submit bumped updatedAt
      },
    })
    const statusCalls: any[] = []

    const res = await rollbackFailedFollowFromTxQueue(
      { id: 13, createdAt: t1, updatedAt: t2 },
      { actionType: 4, senderId: 10, receiverId: 20 },
      { prismaClient: db.prismaClient, onStatusChanged: async (...a) => { statusCalls.push(a) } },
    )

    assert.deepEqual(res, { rolledBack: false, reason: 'cas_conflict' })
    assert.equal(db.getFollow(10, 20)?.status, 'PENDING')
    assert.equal(statusCalls.length, 0)
  })

  it('8. re-following from FAILED status succeeds via upsert to PENDING/FOLLOW and confirms to SUCCESS without unique error', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 9, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t1 }],
    })

    // First follow fails -> marked FAILED (row kept)
    await rollbackFailedFollowFromTxQueue(
      { id: 14, createdAt: t1, updatedAt: t2 },
      { actionType: 4, senderId: 10, receiverId: 20 },
      { prismaClient: db.prismaClient, onStatusChanged: async () => {} },
    )
    assert.equal(db.getFollow(10, 20)?.status, 'FAILED')

    // User re-follows via upsert -> transitions FAILED -> PENDING/FOLLOW, then confirms to SUCCESS
    await db.prismaClient.$transaction(async (tx) => {
      const pending = await tx.follow.upsert({
        where: { followerId_followingId: { followerId: 10, followingId: 20 } },
        create: { followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW' },
        update: { status: 'PENDING', action: 'FOLLOW' },
      })
      assert.equal(pending.status, 'PENDING')
      assert.equal(pending.action, 'FOLLOW')

      const confirmed = await tx.follow.upsert({
        where: { followerId_followingId: { followerId: 10, followingId: 20 } },
        create: { followerId: 10, followingId: 20, status: 'SUCCESS', action: 'FOLLOW' },
        update: { status: 'SUCCESS', action: 'FOLLOW' },
      })
      assert.equal(confirmed.status, 'SUCCESS')
      assert.equal(confirmed.action, 'FOLLOW')
    })

    assert.equal(db.getFollow(10, 20)?.status, 'SUCCESS')
    assert.equal(db.getFollow(10, 20)?.action, 'FOLLOW')
  })

  it('9. countManager.onStatusChanged failure propagates error and rolls back DB update', async () => {
    const db = createInMemoryPrisma({
      follows: [{ id: 10, followerId: 10, followingId: 20, status: 'PENDING', action: 'FOLLOW', updatedAt: t1 }],
    })

    await assert.rejects(
      () =>
        rollbackFailedFollowFromTxQueue(
          { id: 15, createdAt: t1, updatedAt: t2 },
          { actionType: 4, senderId: 10, receiverId: 20 },
          {
            prismaClient: db.prismaClient,
            onStatusChanged: async () => {
              throw new Error('countManager write failed')
            },
          },
        ),
      /countManager write failed/,
    )

    // Transaction rolled back: Follow row must still be PENDING
    assert.equal(db.getFollow(10, 20)?.status, 'PENDING')
  })
})

describeDb('DataCleaner failedFollowRollback (real PostgreSQL integration)', function () {
  this.timeout(15_000)

  const U1 = 97001
  const U2 = 97002
  const U3 = 97003
  const TEST_IDS = [U1, U2, U3]

  const cleanup = async () => {
    await prisma.follow.deleteMany({
      where: {
        OR: [{ followerId: { in: TEST_IDS } }, { followingId: { in: TEST_IDS } }],
      },
    })
    await prisma.txQueue.deleteMany({
      where: { senderId: { in: TEST_IDS } },
    })
    await prisma.user.deleteMany({
      where: { tokenId: { in: TEST_IDS } },
    })
  }

  beforeEach(async () => {
    await cleanup()
    await prisma.user.createMany({
      data: [
        {
          id: U1,
          tokenId: U1,
          username: `test_ffr_${U1}`,
          address: '0x0000000000000000000000000000000000097001',
          followingCount: 1,
          followerCount: 0,
        },
        {
          id: U2,
          tokenId: U2,
          username: `test_ffr_${U2}`,
          address: '0x0000000000000000000000000000000000097002',
          followingCount: 0,
          followerCount: 1,
        },
        {
          id: U3,
          tokenId: U3,
          username: `test_ffr_${U3}`,
          address: '0x0000000000000000000000000000000000097003',
          followingCount: 0,
          followerCount: 0,
        },
      ],
    })
  })

  after(async () => {
    await cleanup()
  })

  it('1. real Prisma + real CountManager: FOLLOW failure decrements counts, UNFOLLOW failure restores counts, and JSONB newer-TxQueue guard works', async () => {
    const t1 = new Date('2026-12-14T10:00:00Z')
    const t2 = new Date('2026-12-14T10:05:00Z')
    const t3 = new Date('2026-12-14T10:10:00Z')

    // (a) Newer TxQueue for another user (U3) must NOT block U1 -> U2 rollback
    await prisma.txQueue.create({
      data: {
        senderId: U3,
        status: 'pending',
        signedTx: '0x01',
        createdAt: t2,
        updatedAt: t2,
        payload: { data: { actionType: 4, senderId: U3, receiverId: U2 } },
      },
    })

    await prisma.follow.create({
      data: {
        followerId: U1,
        followingId: U2,
        action: 'FOLLOW',
        status: 'PENDING',
        createdAt: t1,
        updatedAt: t1,
      },
    })

    const followRes = await rollbackFailedFollowFromTxQueue(
      { id: 1, createdAt: t1, updatedAt: t2 },
      { actionType: 4, senderId: U1, receiverId: U2 },
    )
    assert.deepEqual(followRes, { rolledBack: true, action: 'FOLLOW' })

    const followAfter = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: U1, followingId: U2 } },
    })
    assert.equal(followAfter?.status, 'FAILED')

    const u1AfterFollowFail = await prisma.user.findUnique({ where: { tokenId: U1 } })
    const u2AfterFollowFail = await prisma.user.findUnique({ where: { tokenId: U2 } })
    assert.equal(u1AfterFollowFail?.followingCount, 0)
    assert.equal(u2AfterFollowFail?.followerCount, 0)

    // (b) UNFOLLOW failure restores status=SUCCESS, action=FOLLOW and increments counts by 1
    await prisma.follow.update({
      where: { followerId_followingId: { followerId: U1, followingId: U2 } },
      data: { action: 'UNFOLLOW', status: 'PENDING', updatedAt: t1 },
    })

    const unfollowRes = await rollbackFailedFollowFromTxQueue(
      { id: 2, createdAt: t1, updatedAt: t2 },
      { actionType: 5, senderId: U1, receiverId: U2 },
    )
    assert.deepEqual(unfollowRes, { rolledBack: true, action: 'UNFOLLOW' })

    const unfollowAfter = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: U1, followingId: U2 } },
    })
    assert.equal(unfollowAfter?.status, 'SUCCESS')
    assert.equal(unfollowAfter?.action, 'FOLLOW')

    const u1AfterUnfollowFail = await prisma.user.findUnique({ where: { tokenId: U1 } })
    const u2AfterUnfollowFail = await prisma.user.findUnique({ where: { tokenId: U2 } })
    assert.equal(u1AfterUnfollowFail?.followingCount, 1)
    assert.equal(u2AfterUnfollowFail?.followerCount, 1)

    // (c) Newer JSONB TxQueue row for same senderId=U1 & receiverId=U2 blocks rollback
    await prisma.follow.update({
      where: { followerId_followingId: { followerId: U1, followingId: U2 } },
      data: { action: 'FOLLOW', status: 'PENDING', updatedAt: t2 },
    })
    await prisma.txQueue.create({
      data: {
        senderId: U1,
        status: 'pending',
        signedTx: '0x02',
        createdAt: t2,
        updatedAt: t2,
        payload: { data: { actionType: 'follow', senderId: U1, receiverId: U2 } },
      },
    })

    const blockedRes = await rollbackFailedFollowFromTxQueue(
      { id: 3, createdAt: t1, updatedAt: t3 },
      { actionType: 4, senderId: U1, receiverId: U2 },
    )
    assert.deepEqual(blockedRes, { rolledBack: false, reason: 'newer_txqueue_exists' })

    const stillPending = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: U1, followingId: U2 } },
    })
    assert.equal(stillPending?.status, 'PENDING')
  })

  it('2. rolls back PostgreSQL Follow update when countManager.onStatusChanged throws inside prisma.$transaction', async () => {
    const t1 = new Date('2026-12-14T10:00:00Z')
    const t2 = new Date('2026-12-14T10:05:00Z')

    await prisma.follow.create({
      data: {
        followerId: U1,
        followingId: U2,
        action: 'FOLLOW',
        status: 'PENDING',
        createdAt: t1,
        updatedAt: t1,
      },
    })

    await assert.rejects(
      () =>
        rollbackFailedFollowFromTxQueue(
          { id: 10, createdAt: t1, updatedAt: t2 },
          { actionType: 4, senderId: U1, receiverId: U2 },
          {
            onStatusChanged: async () => {
              throw new Error('simulated countManager failure')
            },
          },
        ),
      /simulated countManager failure/,
    )

    const row = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: U1, followingId: U2 } },
    })
    assert.equal(row?.status, 'PENDING')
  })

  it('3. concurrent external Follow update between txQueue.findMany and CAS updateMany returns cas_conflict under PostgreSQL READ COMMITTED', async () => {
    const t1 = new Date('2026-12-14T10:00:00Z')
    const t2 = new Date('2026-12-14T10:05:00Z')
    const t3 = new Date('2026-12-14T10:10:00Z')

    await prisma.follow.create({
      data: {
        followerId: U1,
        followingId: U2,
        action: 'FOLLOW',
        status: 'PENDING',
        createdAt: t1,
        updatedAt: t1,
      },
    })

    let statusChangedCalled = false
    const instrumentedPrisma = {
      $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
        return await prisma.$transaction(async (realTx) => {
          const wrappedTx = {
            follow: realTx.follow,
            txQueue: {
              findMany: async (args: any) => {
                const rows = await realTx.txQueue.findMany(args)
                // Simulate concurrent submission on an external connection right before CAS updateMany
                await prisma.follow.update({
                  where: { followerId_followingId: { followerId: U1, followingId: U2 } },
                  data: { action: 'UNFOLLOW', status: 'PENDING', updatedAt: t3 },
                })
                return rows
              },
            },
          }
          return await fn(wrappedTx)
        })
      },
    }

    const res = await rollbackFailedFollowFromTxQueue(
      { id: 11, createdAt: t1, updatedAt: t2 },
      { actionType: 4, senderId: U1, receiverId: U2 },
      {
        prismaClient: instrumentedPrisma,
        onStatusChanged: async () => {
          statusChangedCalled = true
        },
      },
    )

    assert.deepEqual(res, { rolledBack: false, reason: 'cas_conflict' })
    assert.equal(statusChangedCalled, false)

    const row = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: U1, followingId: U2 } },
    })
    assert.equal(row?.status, 'PENDING')
    assert.equal(row?.action, 'UNFOLLOW')
  })
})
