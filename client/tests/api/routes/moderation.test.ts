import { expect } from 'chai'
import express from 'express'
import request from 'supertest'
import { prisma } from '../../../src/prismaClient'
import moderationRouter from '../../../src/api/routes/moderation'

interface CawRow {
  id: number
  userId: number
  status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'HIDDEN'
  action: 'CAW' | 'RECAW'
}

interface ModActionRow {
  id: number
  actorTokenId: number | null
  type: string
  targetCawId: number
  targetUserId: number
  reason: string | null
  createdAt: Date
}

interface PinnedCawRow {
  id: number
  userId: number
  cawId: number
}

interface ReplyRow {
  id: number
  replyCawId: number
}

interface UserRow {
  tokenId: number
  cawCount: number
  pinnedCawCount: number
}

describe('POST /api/moderation/caws/:id/hide & unhide', () => {
  const db = {
    caws: new Map<number, CawRow>(),
    modActions: [] as ModActionRow[],
    pinnedCaws: [] as PinnedCawRow[],
    replies: [] as ReplyRow[],
    users: new Map<number, UserRow>(),
    nextModActionId: 1,
  }

  let app: express.Express
  const origDelegates: Record<string, any> = {}

  function resetDb() {
    db.caws.clear()
    db.modActions = []
    db.pinnedCaws = []
    db.replies = []
    db.users.clear()
    db.nextModActionId = 1
    db.users.set(1001, { tokenId: 1001, cawCount: 3, pinnedCawCount: 1 })
  }

  before(() => {
    for (const key of ['caw', 'moderatorAction', 'pinnedCaw', 'reply', 'user', '$transaction', '$executeRawUnsafe']) {
      origDelegates[key] = (prisma as any)[key]
    }

    const txClient: any = {
      caw: {
        findUnique: async ({ where }: any) => {
          const row = db.caws.get(where.id)
          return row ? { ...row } : null
        },
        updateMany: async ({ where, data }: any) => {
          const row = db.caws.get(where.id)
          if (!row) return { count: 0 }
          if (where.status && row.status !== where.status) return { count: 0 }
          Object.assign(row, data)
          return { count: 1 }
        },
      },
      pinnedCaw: {
        deleteMany: async ({ where }: any) => {
          const beforeLen = db.pinnedCaws.length
          db.pinnedCaws = db.pinnedCaws.filter(
            (p) => !(p.userId === where.userId && p.cawId === where.cawId)
          )
          return { count: beforeLen - db.pinnedCaws.length }
        },
        count: async ({ where }: any) => {
          return db.pinnedCaws.filter((p) => {
            if (p.userId !== where.userId) return false
            const c = db.caws.get(p.cawId)
            return c && c.status === 'SUCCESS'
          }).length
        },
      },
      reply: {
        findFirst: async ({ where }: any) => {
          const hit = db.replies.find((r) => r.replyCawId === where.replyCawId)
          return hit ? { id: hit.id } : null
        },
      },
      user: {
        update: async ({ where, data }: any) => {
          const u = db.users.get(where.tokenId)
          if (!u) throw new Error('User not found')
          if (typeof data.pinnedCawCount === 'number') u.pinnedCawCount = data.pinnedCawCount
          return { ...u }
        },
        updateMany: async ({ where, data }: any) => {
          const u = db.users.get(where.tokenId)
          if (!u) return { count: 0 }
          if (data.cawCount?.increment) u.cawCount += data.cawCount.increment
          if (typeof data.pinnedCawCount === 'number') u.pinnedCawCount = data.pinnedCawCount
          return { count: 1 }
        },
      },
      moderatorAction: {
        findFirst: async ({ where, orderBy }: any) => {
          let rows = db.modActions.filter(
            (a) => a.targetCawId === where.targetCawId && where.type.in.includes(a.type)
          )
          if (orderBy) {
            rows = rows.sort((a, b) => {
              const dt = b.createdAt.getTime() - a.createdAt.getTime()
              return dt !== 0 ? dt : b.id - a.id
            })
          }
          return rows[0] ? { type: rows[0].type } : null
        },
        create: async ({ data }: any) => {
          const row: ModActionRow = {
            id: db.nextModActionId++,
            actorTokenId: data.actorTokenId ?? null,
            type: data.type,
            targetCawId: data.targetCawId,
            targetUserId: data.targetUserId,
            reason: data.reason ?? null,
            createdAt: new Date(Date.now() + db.nextModActionId * 1000),
          }
          db.modActions.push(row)
          return row
        },
      },
      // CountManager.safeDecrement uses $executeRawUnsafe(sql, amount, idValue)
      $executeRawUnsafe: async (_sql: string, amount: number, tokenId: number) => {
        const u = db.users.get(tokenId)
        if (u) u.cawCount = Math.max(0, u.cawCount - amount)
        return 1
      },
    }

    ;(prisma as any).caw = {
      findUnique: async ({ where }: any) => {
        const row = db.caws.get(where.id)
        return row ? { ...row } : null
      },
      updateMany: txClient.caw.updateMany,
    }
    ;(prisma as any).moderatorAction = {
      findFirst: async ({ where, orderBy }: any) => {
        let rows = db.modActions.filter(
          (a) => a.targetCawId === where.targetCawId && where.type.in.includes(a.type)
        )
        if (orderBy?.createdAt === 'desc') {
          rows = rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        }
        return rows[0] ? { type: rows[0].type } : null
      },
      create: txClient.moderatorAction.create,
    }
    ;(prisma as any).$transaction = async (fn: any) => {
      const snapCaws = new Map(Array.from(db.caws.entries()).map(([k, v]) => [k, { ...v }]))
      const snapModActions = db.modActions.map((a) => ({ ...a }))
      const snapPinned = db.pinnedCaws.map((p) => ({ ...p }))
      const snapUsers = new Map(Array.from(db.users.entries()).map(([k, v]) => [k, { ...v }]))
      const snapNextId = db.nextModActionId
      try {
        return await fn(txClient)
      } catch (err) {
        db.caws = snapCaws
        db.modActions = snapModActions
        db.pinnedCaws = snapPinned
        db.users = snapUsers
        db.nextModActionId = snapNextId
        throw err
      }
    }

    // Stub requireModerator on router layers to isolate route logic from Redis session store
    for (const layer of (moderationRouter as any).stack) {
      if (layer.route?.stack) {
        for (const routeLayer of layer.route.stack) {
          if (routeLayer.name === 'requireModerator') {
            routeLayer.handle = (req: any, _res: any, next: any) => {
              req.moderatorActorTokenId = 9999
              next()
            }
          }
        }
      }
    }

    app = express()
    app.use(express.json())
    app.use('/api/moderation', moderationRouter)
  })

  after(() => {
    for (const [key, val] of Object.entries(origDelegates)) {
      ;(prisma as any)[key] = val
    }
  })

  beforeEach(() => {
    resetDb()
  })

  it('rejects non-integer or out-of-range caw IDs with 400', async () => {
    db.caws.set(30, { id: 30, userId: 1001, status: 'SUCCESS', action: 'CAW' })
    await request(app).post('/api/moderation/caws/30.9/hide').expect(400)
    await request(app).post('/api/moderation/caws/30abc/hide').expect(400)
    await request(app).post('/api/moderation/caws/0/hide').expect(400)
    await request(app).post('/api/moderation/caws/2147483648/hide').expect(400)
    await request(app).post('/api/moderation/caws/2147483647/hide').expect(404)
    await request(app).post('/api/moderation/caws/30.9/unhide').expect(400)
    expect(db.caws.get(30)!.status).to.equal('SUCCESS')
  })

  it('refuses to hide PENDING or FAILED caws with 409', async () => {
    db.caws.set(10, { id: 10, userId: 1001, status: 'PENDING', action: 'CAW' })
    db.caws.set(11, { id: 11, userId: 1001, status: 'FAILED', action: 'CAW' })

    await request(app).post('/api/moderation/caws/10/hide').expect(409)
    await request(app).post('/api/moderation/caws/11/hide').expect(409)
    expect(db.caws.get(10)!.status).to.equal('PENDING')
    expect(db.caws.get(11)!.status).to.equal('FAILED')
    expect(db.modActions).to.have.lengthOf(0)
  })

  it('refuses to re-hide an author-deleted caw so unhide cannot resurrect it', async () => {
    db.caws.set(20, { id: 20, userId: 1001, status: 'HIDDEN', action: 'CAW' })

    await request(app).post('/api/moderation/caws/20/hide').expect(409)
    expect(db.modActions).to.have.lengthOf(0)

    await request(app).post('/api/moderation/caws/20/unhide').expect(409)
    expect(db.caws.get(20)!.status).to.equal('HIDDEN')
  })

  it('unpins pinned caw, decrements cawCount on hide, and restores cawCount on unhide', async () => {
    db.caws.set(30, { id: 30, userId: 1001, status: 'SUCCESS', action: 'CAW' })
    db.pinnedCaws.push({ id: 1, userId: 1001, cawId: 30 })

    await request(app).post('/api/moderation/caws/30/hide').send({ reason: 'spam' }).expect(200)
    expect(db.caws.get(30)!.status).to.equal('HIDDEN')
    expect(db.pinnedCaws).to.have.lengthOf(0)
    expect(db.users.get(1001)!.pinnedCawCount).to.equal(0)
    expect(db.users.get(1001)!.cawCount).to.equal(2)

    // Idempotent re-hide of moderator-hidden caw does not double-decrement cawCount
    await request(app).post('/api/moderation/caws/30/hide').send({ reason: 'recheck' }).expect(200)
    expect(db.users.get(1001)!.cawCount).to.equal(2)
    expect(db.modActions).to.have.lengthOf(2)

    // Unhide restores status and cawCount
    await request(app).post('/api/moderation/caws/30/unhide').send({ reason: 'mistake' }).expect(200)
    expect(db.caws.get(30)!.status).to.equal('SUCCESS')
    expect(db.users.get(1001)!.cawCount).to.equal(3)

    // Unhiding an already-SUCCESS caw is rejected with 409
    await request(app).post('/api/moderation/caws/30/unhide').expect(409)
  })

  it('does not modify cawCount for replies or plain RECAWs on hide/unhide', async () => {
    db.caws.set(40, { id: 40, userId: 1001, status: 'SUCCESS', action: 'CAW' })
    db.replies.push({ id: 1, replyCawId: 40 })
    db.caws.set(41, { id: 41, userId: 1001, status: 'SUCCESS', action: 'RECAW' })

    await request(app).post('/api/moderation/caws/40/hide').expect(200)
    expect(db.users.get(1001)!.cawCount).to.equal(3)
    await request(app).post('/api/moderation/caws/40/unhide').expect(200)
    expect(db.users.get(1001)!.cawCount).to.equal(3)

    await request(app).post('/api/moderation/caws/41/hide').expect(200)
    expect(db.users.get(1001)!.cawCount).to.equal(3)
    await request(app).post('/api/moderation/caws/41/unhide').expect(200)
    expect(db.users.get(1001)!.cawCount).to.equal(3)
  })
})
