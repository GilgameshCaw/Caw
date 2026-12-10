import assert from 'node:assert/strict'
import Redis from 'ioredis'

function makeReq(headerValue: string | undefined, sessionData?: any): any {
  return {
    header(name: string) {
      if (name.toLowerCase() === 'x-user-id') return headerValue
      return undefined
    },
    ...(sessionData !== undefined ? { sessionData } : {}),
  }
}

describe('resolveVerifiedViewerTokenId and GET /api/search blocklist isolation', () => {
  let origRedisConnect: typeof Redis.prototype.connect
  let resolveVerifiedViewerTokenId: typeof import('../../src/api/util/verifiedViewer').resolveVerifiedViewerTokenId
  let searchHandler: (req: any, res: any) => Promise<any>
  let prisma: any
  let elasticsearchService: any

  let origCawFindMany: any
  let origUserFindMany: any
  let origBlockFindMany: any
  let origDmIdentityFindMany: any
  let origEsIsReady: any
  let origEsStartReconnect: any

  before(async () => {
    origRedisConnect = Redis.prototype.connect
    ;(Redis.prototype as any).connect = async function () {
      return undefined
    }

    const viewerMod = await import('../../src/api/util/verifiedViewer')
    resolveVerifiedViewerTokenId = viewerMod.resolveVerifiedViewerTokenId

    const prismaMod = await import('../../src/prismaClient')
    prisma = prismaMod.prisma
    const esMod = await import('../../src/services/ElasticsearchService')
    elasticsearchService = esMod.elasticsearchService
    const searchMod = await import('../../src/api/routes/search')
    const router: any = searchMod.default
    const layer = router.stack.find(
      (l: any) => l.route?.path === '/' && l.route?.methods?.get
    )
    assert.ok(layer, 'GET / route should exist on searchRouter')
    searchHandler = layer.route.stack[layer.route.stack.length - 1].handle

    origCawFindMany = prisma.caw.findMany
    origUserFindMany = prisma.user.findMany
    origBlockFindMany = prisma.block.findMany
    origDmIdentityFindMany = prisma.dmIdentity.findMany
    origEsIsReady = elasticsearchService.isReady
    origEsStartReconnect = (elasticsearchService as any).scheduleReconnect
    ;(elasticsearchService as any).scheduleReconnect = () => {}
    ;(elasticsearchService as any).maxReconnectAttempts = 0
  })

  afterEach(() => {
    prisma.caw.findMany = origCawFindMany
    prisma.user.findMany = origUserFindMany
    prisma.block.findMany = origBlockFindMany
    prisma.dmIdentity.findMany = origDmIdentityFindMany
    elasticsearchService.isReady = origEsIsReady
  })

  after(async () => {
    Redis.prototype.connect = origRedisConnect
    if ((elasticsearchService as any)?.reconnectInterval) {
      clearInterval((elasticsearchService as any).reconnectInterval)
      ;(elasticsearchService as any).reconnectInterval = null
    }
    if ((elasticsearchService as any)?.client?.close) {
      await (elasticsearchService as any).client.close()
    }
  })

  it('returns undefined without calling loadSession when x-user-id header is missing', async () => {
    let called = false
    const result = await resolveVerifiedViewerTokenId(makeReq(undefined), async () => {
      called = true
    })
    assert.equal(result, undefined)
    assert.equal(called, false)
  })

  it('returns undefined without calling loadSession for invalid x-user-id values', async () => {
    for (const bad of ['0', '-1', 'abc', '12.3', '12abc', '', '   ']) {
      let called = false
      const result = await resolveVerifiedViewerTokenId(makeReq(bad), async () => {
        called = true
      })
      assert.equal(result, undefined, `expected undefined for x-user-id=${JSON.stringify(bad)}`)
      assert.equal(called, false, `loadSession should not be called for ${JSON.stringify(bad)}`)
    }
  })

  it('returns undefined when unauthenticated (sessionData = null)', async () => {
    let called = false
    const req = makeReq('42')
    const result = await resolveVerifiedViewerTokenId(req, async (r) => {
      called = true
      r.sessionData = null
    })
    assert.equal(called, true)
    assert.equal(result, undefined)
  })

  it('returns undefined when authenticated session does not authorize the requested tokenId', async () => {
    const req = makeReq('42', { authorizedTokenIds: [10] })
    let called = false
    const result = await resolveVerifiedViewerTokenId(req, async () => {
      called = true
    })
    assert.equal(called, false)
    assert.equal(result, undefined)
  })

  it('returns tokenId when authenticated session authorizes it', async () => {
    const req = makeReq('42', { authorizedTokenIds: [10, 42] })
    const result = await resolveVerifiedViewerTokenId(req, async () => {
      throw new Error('should not reload already-populated sessionData')
    })
    assert.equal(result, 42)
  })

  it('returns undefined when loadSession throws (e.g. Redis outage)', async () => {
    const req = makeReq('42')
    const result = await resolveVerifiedViewerTokenId(req, async () => {
      throw new Error('ECONNREFUSED')
    })
    assert.equal(result, undefined)
  })

  describe('GET /api/search route wiring', () => {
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

    it('does not leak blocklist for unauthenticated x-user-id on type=caws and type=users', async () => {
      elasticsearchService.isReady = () => false
      let blockLookups = 0
      prisma.block.findMany = async () => {
        blockLookups++
        return [{ blockedId: 99 }]
      }
      prisma.dmIdentity.findMany = async () => []
      prisma.caw.findMany = async () => [
        {
          id: 1,
          cawId: '1',
          userId: 99,
          content: 'hello world',
          createdAt: new Date(),
          user: { tokenId: 99, username: 'blocked_user', image: null },
          parent: null,
        },
      ]
      prisma.user.findMany = async () => [
        { tokenId: 99, username: 'blocked_user', image: null, bio: null, followersCount: 0 },
      ]

      // type=caws with spoofed x-user-id=42 and unauthenticated sessionData=null
      const cawsRes = makeMockRes()
      await searchHandler(
        {
          query: { q: 'hello', type: 'caws' },
          header: (n: string) => (n.toLowerCase() === 'x-user-id' ? '42' : undefined),
          sessionData: null,
        },
        cawsRes.res
      )
      assert.equal(cawsRes.getStatus(), 200)
      assert.equal(cawsRes.getBody().items.length, 1)
      assert.equal(cawsRes.getBody().items[0].user.id, 99)

      // type=users with spoofed x-user-id=42 and unauthenticated sessionData=null
      const usersRes = makeMockRes()
      await searchHandler(
        {
          query: { q: 'blocked', type: 'users' },
          header: (n: string) => (n.toLowerCase() === 'x-user-id' ? '42' : undefined),
          sessionData: null,
        },
        usersRes.res
      )
      assert.equal(usersRes.getStatus(), 200)
      assert.equal(usersRes.getBody().users.length, 1)
      assert.equal(usersRes.getBody().users[0].tokenId, 99)
      assert.equal(blockLookups, 0)
    })

    it('filters blocked users/caws when x-user-id is authorized by the session', async () => {
      elasticsearchService.isReady = () => false
      prisma.block.findMany = async ({ where }: any) => {
        assert.equal(where.blockerId, 42)
        return [{ blockedId: 99 }]
      }
      prisma.dmIdentity.findMany = async () => []
      prisma.caw.findMany = async () => [
        {
          id: 1,
          cawId: '1',
          userId: 99,
          content: 'hello world',
          createdAt: new Date(),
          user: { tokenId: 99, username: 'blocked_user', image: null },
          parent: null,
        },
        {
          id: 2,
          cawId: '2',
          userId: 100,
          content: 'hello public',
          createdAt: new Date(),
          user: { tokenId: 100, username: 'visible_user', image: null },
          parent: null,
        },
      ]
      prisma.user.findMany = async () => [
        { tokenId: 99, username: 'blocked_user', image: null, bio: null, followersCount: 0 },
        { tokenId: 100, username: 'visible_user', image: null, bio: null, followersCount: 0 },
      ]

      // type=caws with verified session authorizing tokenId 42
      const cawsRes = makeMockRes()
      await searchHandler(
        {
          query: { q: 'hello', type: 'caws' },
          header: (n: string) => (n.toLowerCase() === 'x-user-id' ? '42' : undefined),
          sessionData: { authorizedTokenIds: [42] },
        },
        cawsRes.res
      )
      assert.equal(cawsRes.getStatus(), 200)
      assert.equal(cawsRes.getBody().items.length, 1)
      assert.equal(cawsRes.getBody().items[0].user.id, 100)

      // type=users with verified session authorizing tokenId 42
      const usersRes = makeMockRes()
      await searchHandler(
        {
          query: { q: 'user', type: 'users' },
          header: (n: string) => (n.toLowerCase() === 'x-user-id' ? '42' : undefined),
          sessionData: { authorizedTokenIds: [42] },
        },
        usersRes.res
      )
      assert.equal(usersRes.getStatus(), 200)
      assert.equal(usersRes.getBody().users.length, 1)
      assert.equal(usersRes.getBody().users[0].tokenId, 100)
    })
  })
})
