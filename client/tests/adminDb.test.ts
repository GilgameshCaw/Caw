import { expect } from 'chai'
import {
  buildListSelect,
  buildValidatedFilterWhere,
  buildWritableFieldSet,
  stripHiddenFields,
} from '../src/api/util/adminDbGuards'

describe('admin-db hardening (G-1)', () => {
  const purchasedMeta = {
    listFields: ['id', 'purchasedByTokenId', 'senderId', 'cawonce', 'codeHash', 'giftCawWei', 'paidCawWei', 'createdAt'],
    hiddenFields: ['codeCiphertext'],
  }

  describe('guard helpers', () => {
    it('buildValidatedFilterWhere accepts valid listFields primitives (string, number, boolean)', () => {
      const res = buildValidatedFilterWhere(
        JSON.stringify({ status: 'pending', senderId: '42', active: true, empty: '' }),
        { listFields: ['status', 'senderId', 'active', 'empty'] },
      )
      expect(res).to.deep.equal({
        ok: true,
        where: { status: 'pending', senderId: 42, active: true },
      })
    })

    it('buildValidatedFilterWhere rejects hiddenFields, unknown/relation fields, nested Prisma operators, arrays, and invalid JSON', () => {
      // Hidden field
      expect(
        buildValidatedFilterWhere(JSON.stringify({ codeCiphertext: 'abc' }), purchasedMeta).ok,
      ).to.equal(false)

      // Unknown / relation field
      expect(
        buildValidatedFilterWhere(JSON.stringify({ user: 'alice' }), purchasedMeta).ok,
      ).to.equal(false)

      // Nested Prisma operator object
      const opRes = buildValidatedFilterWhere(
        JSON.stringify({ codeHash: { contains: 'a' } }),
        purchasedMeta,
      )
      expect(opRes).to.deep.equal({ ok: false, error: 'Filter values must be primitives' })

      // Array value
      const arrRes = buildValidatedFilterWhere(
        JSON.stringify({ senderId: [1, 2] }),
        purchasedMeta,
      )
      expect(arrRes).to.deep.equal({ ok: false, error: 'Filter values must be primitives' })

      // Non-object JSON / invalid JSON
      expect(buildValidatedFilterWhere('[]', purchasedMeta)).to.deep.equal({
        ok: false,
        error: 'Invalid filter parameter',
      })
      expect(buildValidatedFilterWhere('{bad-json', purchasedMeta)).to.deep.equal({
        ok: false,
        error: 'Invalid filter parameter',
      })
    })

    it('stripHiddenFields removes codeCiphertext while preserving public fields', () => {
      const stripped = stripHiddenFields(
        { id: 1, codeHash: '0xabc', codeCiphertext: 'SECRET_CIPHERTEXT' },
        ['codeCiphertext'],
      )
      expect(stripped).to.deep.equal({ id: 1, codeHash: '0xabc' })
      expect('codeCiphertext' in stripped).to.equal(false)
    })

    it('buildListSelect projects only non-hidden listFields when hiddenFields is set, and returns undefined otherwise', () => {
      const select = buildListSelect(purchasedMeta)
      expect(select).to.be.an('object')
      expect(select!.codeHash).to.equal(true)
      expect(select!.codeCiphertext).to.equal(undefined)

      expect(buildListSelect({ listFields: ['id', 'status'] })).to.equal(undefined)
    })

    it('buildWritableFieldSet excludes both blocklist and hiddenFields even if listed in writableFields', () => {
      const blocklist = new Set(['id', 'createdAt', 'updatedAt'])
      const allowed = buildWritableFieldSet(
        {
          listFields: ['id', 'status', 'codeCiphertext', 'createdAt'],
          writableFields: ['id', 'status', 'codeCiphertext', 'updatedAt'],
          hiddenFields: ['codeCiphertext'],
        },
        blocklist,
      )
      expect(Array.from(allowed)).to.deep.equal(['status'])
      expect(allowed.has('codeCiphertext')).to.equal(false)
      expect(allowed.has('id')).to.equal(false)
    })
  })

  describe('actual routes/admin-db.ts route handler wiring', () => {
    let origRedisConnect: any
    let RedisClass: any
    let adminDbRouter: any
    let prismaRef: any

    before(async () => {
      RedisClass = (await import('ioredis')).default
      origRedisConnect = RedisClass.prototype.connect
      RedisClass.prototype.connect = async function () { return undefined }

      const mod = await import('../src/api/routes/admin-db')
      const prismaMod = await import('../src/prismaClient')
      adminDbRouter = mod.default
      prismaRef = prismaMod.prisma
    })

    after(() => {
      if (RedisClass && origRedisConnect) {
        RedisClass.prototype.connect = origRedisConnect
      }
    })

    function getRouteHandler(method: 'get' | 'patch' | 'delete', routePath: string) {
      const layer = adminDbRouter.stack.find(
        (l: any) => l.route?.path === routePath && l.route?.methods?.[method],
      )
      if (!layer) throw new Error(`${method.toUpperCase()} ${routePath} not found on adminDbRouter`)
      return layer.route.stack[layer.route.stack.length - 1].handle
    }

    function makeMockRes() {
      let statusCode = 200
      let body: any = undefined
      const res: any = {
        status(code: number) {
          statusCode = code
          return res
        },
        json(payload: any) {
          body = payload
          return res
        },
      }
      return { res, getStatus: () => statusCode, getBody: () => body }
    }

    it('GET /:model passes explicit select without codeCiphertext and rejects injected filters with 400 before calling findMany', async () => {
      const handler = getRouteHandler('get', '/:model')
      const origFindMany = prismaRef.purchasedInviteCode.findMany
      const origCount = prismaRef.purchasedInviteCode.count
      let findManyCalls = 0
      let lastFindManyArgs: any = null

      prismaRef.purchasedInviteCode.findMany = async (args: any) => {
        findManyCalls++
        lastFindManyArgs = args
        return [{ id: 1, codeHash: '0xabc' }]
      }
      prismaRef.purchasedInviteCode.count = async () => 1

      try {
        // 1) Malicious filter on hidden field -> 400, findMany not called
        const bad1 = makeMockRes()
        await handler(
          {
            params: { model: 'purchasedInviteCode' },
            query: { filter: JSON.stringify({ codeCiphertext: { contains: 'a' } }) },
          },
          bad1.res,
        )
        expect(bad1.getStatus()).to.equal(400)
        expect(findManyCalls).to.equal(0)

        // 2) Nested Prisma operator on allowed field -> 400, findMany not called
        const bad2 = makeMockRes()
        await handler(
          {
            params: { model: 'purchasedInviteCode' },
            query: { filter: JSON.stringify({ codeHash: { not: 'x' } }) },
          },
          bad2.res,
        )
        expect(bad2.getStatus()).to.equal(400)
        expect(findManyCalls).to.equal(0)

        // 3) Valid list request -> explicit select without codeCiphertext
        const okRes = makeMockRes()
        await handler(
          {
            params: { model: 'purchasedInviteCode' },
            query: { filter: JSON.stringify({ codeHash: '0xabc' }) },
          },
          okRes.res,
        )
        expect(okRes.getStatus()).to.equal(200)
        expect(findManyCalls).to.equal(1)
        expect(lastFindManyArgs.select).to.be.an('object')
        expect(lastFindManyArgs.select.codeCiphertext).to.equal(undefined)
        expect(lastFindManyArgs.select.codeHash).to.equal(true)
      } finally {
        prismaRef.purchasedInviteCode.findMany = origFindMany
        prismaRef.purchasedInviteCode.count = origCount
      }
    })

    it('GET /txQueue omits select so virtual listFields do not trigger Prisma errors and payload is preserved', async () => {
      const handler = getRouteHandler('get', '/:model')
      const origFindMany = prismaRef.txQueue.findMany
      const origCount = prismaRef.txQueue.count
      let lastFindManyArgs: any = null

      prismaRef.txQueue.findMany = async (args: any) => {
        lastFindManyArgs = args
        return [{ id: 1, status: 'PENDING', payload: { data: { actionType: 'POST' } } }]
      }
      prismaRef.txQueue.count = async () => 1

      try {
        const res = makeMockRes()
        await handler(
          { params: { model: 'txQueue' }, query: {} },
          res.res,
        )
        expect(res.getStatus()).to.equal(200)
        expect(lastFindManyArgs.select).to.equal(undefined)
        expect(res.getBody().records[0].payload).to.deep.equal({ data: { actionType: 'POST' } })
      } finally {
        prismaRef.txQueue.findMany = origFindMany
        prismaRef.txQueue.count = origCount
      }
    })

    it('GET /:model/:id passes explicit select and strips codeCiphertext from purchasedInviteCode detail response', async () => {
      const handler = getRouteHandler('get', '/:model/:id')
      const origFindUnique = prismaRef.purchasedInviteCode.findUnique
      let lastFindUniqueArgs: any = null

      prismaRef.purchasedInviteCode.findUnique = async (args: any) => {
        lastFindUniqueArgs = args
        return {
          id: 1,
          codeHash: '0xabc',
          codeCiphertext: 'SUPER_SECRET_CIPHERTEXT',
        }
      }

      try {
        const mockRes = makeMockRes()
        await handler(
          { params: { model: 'purchasedInviteCode', id: '1' } },
          mockRes.res,
        )
        expect(mockRes.getStatus()).to.equal(200)
        expect(lastFindUniqueArgs.select).to.be.an('object')
        expect(lastFindUniqueArgs.select.codeCiphertext).to.equal(undefined)
        expect(lastFindUniqueArgs.select.codeHash).to.equal(true)
        expect(mockRes.getBody().record.codeHash).to.equal('0xabc')
        expect('codeCiphertext' in mockRes.getBody().record).to.equal(false)
      } finally {
        prismaRef.purchasedInviteCode.findUnique = origFindUnique
      }
    })

    it('PATCH and DELETE record req.moderatorActorTokenId (not authorizedTokenIds[0]) in ModeratorAction audit log', async () => {
      const patchHandler = getRouteHandler('patch', '/:model/:id')
      const deleteHandler = getRouteHandler('delete', '/:model/:id')

      const origUpdate = prismaRef.txQueue.update
      const origDelete = prismaRef.txQueue.delete
      const origAuditCreate = prismaRef.moderatorAction.create
      const recordedActors: Array<number | null> = []

      prismaRef.txQueue.update = async () => ({ id: 10, status: 'FAILED' })
      prismaRef.txQueue.delete = async () => ({ id: 10 })
      prismaRef.moderatorAction.create = async (args: any) => {
        recordedActors.push(args.data.actorTokenId)
        return { id: 1 }
      }

      try {
        const patchRes = makeMockRes()
        await patchHandler(
          {
            params: { model: 'txQueue', id: '10' },
            body: { status: 'FAILED', reason: 'stuck tx cleanup' },
            moderatorActorTokenId: 777,
            sessionData: { authorizedTokenIds: [111, 777] },
          },
          patchRes.res,
        )
        expect(patchRes.getStatus()).to.equal(200)

        const delRes = makeMockRes()
        await deleteHandler(
          {
            params: { model: 'txQueue', id: '10' },
            body: { reason: 'remove bad row' },
            moderatorActorTokenId: 888,
            sessionData: { authorizedTokenIds: [111, 888] },
          },
          delRes.res,
        )
        expect(delRes.getStatus()).to.equal(200)

        expect(recordedActors).to.deep.equal([777, 888])
      } finally {
        prismaRef.txQueue.update = origUpdate
        prismaRef.txQueue.delete = origDelete
        prismaRef.moderatorAction.create = origAuditCreate
      }
    })

    it('PATCH /purchasedInviteCode/:id rejects read-only model with 403 without calling update', async () => {
      const patchHandler = getRouteHandler('patch', '/:model/:id')
      const origUpdate = prismaRef.purchasedInviteCode.update
      let updateCalls = 0
      prismaRef.purchasedInviteCode.update = async () => {
        updateCalls++
        return {}
      }

      try {
        const res = makeMockRes()
        await patchHandler(
          {
            params: { model: 'purchasedInviteCode', id: '1' },
            body: { codeCiphertext: 'tampered', reason: 'test' },
          },
          res.res,
        )
        expect(res.getStatus()).to.equal(403)
        expect(updateCalls).to.equal(0)
      } finally {
        prismaRef.purchasedInviteCode.update = origUpdate
      }
    })
  })
})
