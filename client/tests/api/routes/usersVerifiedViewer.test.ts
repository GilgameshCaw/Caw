import { expect } from 'chai'
import express, { type Request } from 'express'
import type http from 'http'
import Redis from 'ioredis'

// Track top-level ioredis clients instantiated by imported modules and stub
// Redis.prototype.get for session lookup so Mocha exits naturally without --exit.
const trackedRedisClients = new Set<Redis>()
const originalRedisConnect = Redis.prototype.connect
const originalRedisGet = Redis.prototype.get
const sessionMap = new Map<string, string>()

Redis.prototype.connect = function (this: Redis, ...args: any[]) {
  if (!trackedRedisClients.has(this)) {
    trackedRedisClients.add(this)
    this.on('error', () => {})
  }
  return originalRedisConnect.apply(this, args as [])
}

Redis.prototype.get = (async function (this: Redis, key: string) {
  for (const [token, payload] of sessionMap.entries()) {
    if (String(key).endsWith(token)) return payload
  }
  return null
}) as any

type UserViewerAuthModule = typeof import('../../../src/api/util/userViewerAuth')

function makeMockReq(headerVal: string | undefined, sessionData?: any): Request {
  const req: any = {
    header: (name: string) => (name.toLowerCase() === 'x-user-id' ? headerVal : undefined),
    sessionData,
  }
  return req as Request
}

describe('users verified viewer auth (resolveVerifiedViewerId & 5 GET routes)', () => {
  let resolveVerifiedViewerId: UserViewerAuthModule['resolveVerifiedViewerId']
  let prismaRef: any
  let savedPrismaMethods: Record<string, Record<string, any>> = {}
  let server: http.Server
  let baseUrl: string
  let blockFindManyCalls = 0

  const ALICE = {
    tokenId: 10,
    username: 'alice',
    displayName: 'Alice',
    bio: '',
    avatarUrl: null,
    bannerUrl: null,
    address: '0x0000000000000000000000000000000000000010',
    followersCount: 5,
    followingCount: 3,
    cawCount: 2,
    likesReceivedCount: 1,
    verified: false,
    xBadgeVisible: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  }
  const BOB = {
    ...ALICE,
    tokenId: 20,
    username: 'bob',
    displayName: 'Bob',
    address: '0x0000000000000000000000000000000000000020',
    followersCount: 10,
  }
  const CAROL = {
    ...ALICE,
    tokenId: 30,
    username: 'carol',
    displayName: 'Carol',
    address: '0x0000000000000000000000000000000000000030',
    followersCount: 8,
  }

  before(async () => {
    const authMod = await import('../../../src/api/util/userViewerAuth')
    resolveVerifiedViewerId = authMod.resolveVerifiedViewerId

    const prismaMod = await import('../../../src/prismaClient')
    prismaRef = prismaMod.prisma

    const { default: usersRouter } = await import('../../../src/api/routes/users')

    // Stub Prisma methods used by the 5 public GET endpoints
    const stub = (model: string, method: string, fn: any) => {
      savedPrismaMethods[model] = savedPrismaMethods[model] || {}
      savedPrismaMethods[model][method] = prismaRef[model][method]
      prismaRef[model][method] = fn
    }

    // Alice (10) blocks Bob (20), and Alice (10) follows Carol (30)
    stub('user', 'findUnique', async ({ where }: any) => {
      const u = where.username
      if (u === 'alice') return { ...ALICE }
      if (u === 'bob') return { ...BOB }
      if (u === 'carol') return { ...CAROL }
      return null
    })
    stub('user', 'findMany', async () => [{ ...BOB }, { ...CAROL }, { ...ALICE }])
    stub('block', 'findMany', async ({ where }: any) => {
      blockFindManyCalls++
      // Alice (10) has blocked Bob (20)
      if (where?.blockerId === 10 || where?.OR?.some((c: any) => c.blockerId === 10)) {
        return [{ blockerId: 10, blockedId: 20 }]
      }
      return []
    })
    stub('follow', 'findUnique', async ({ where }: any) => {
      const k = where?.followerId_followingId
      if (k && k.followerId === 10 && k.followingId === 30) {
        return { followerId: 10, followingId: 30 }
      }
      return null
    })
    stub('follow', 'findMany', async ({ where }: any) => {
      // Followers of Bob (20): Carol (30) follows Bob
      if (where?.followingId === 20) {
        return [{ id: 1, followerId: 30, followingId: 20, follower: { ...CAROL } }]
      }
      // Following of Bob (20): Bob follows Carol (30)
      if (where?.followerId === 20) {
        return [{ id: 2, followerId: 20, followingId: 30, following: { ...CAROL } }]
      }
      // Viewer follow lookup for Alice (10): Alice follows Carol (30)
      if (where?.followerId === 10) {
        return [{ followerId: 10, followingId: 30, action: 'FOLLOW', status: 'SUCCESS' }]
      }
      return []
    })
    stub('follow', 'count', async () => 0)
    stub('like', 'count', async () => 0)
    stub('tip', 'findFirst', async () => null)
    stub('caw', 'count', async () => 0)
    if (prismaRef.action) {
      stub('action', 'findMany', async () => [])
      stub('action', 'findFirst', async () => null)
    }
    if (prismaRef.walletXLink) {
      stub('walletXLink', 'findUnique', async () => null)
      stub('walletXLink', 'findMany', async () => [])
    }

    sessionMap.set(
      'tok-alice',
      JSON.stringify({
        address: ALICE.address,
        authorizedTokenIds: [10],
        createdAt: Date.now(),
      }),
    )
    sessionMap.set(
      'tok-carol',
      JSON.stringify({
        address: CAROL.address,
        authorizedTokenIds: [30],
        createdAt: Date.now(),
      }),
    )

    const app = express()
    app.use('/api/users', usersRouter)

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  after(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    }
    for (const [model, methods] of Object.entries(savedPrismaMethods)) {
      for (const [method, orig] of Object.entries(methods)) {
        prismaRef[model][method] = orig
      }
    }
    sessionMap.clear()
    for (const client of trackedRedisClients) {
      client.disconnect()
    }
    trackedRedisClients.clear()
    Redis.prototype.connect = originalRedisConnect
    Redis.prototype.get = originalRedisGet
  })

  describe('unit: resolveVerifiedViewerId', () => {
    it('returns undefined without calling extractSession for missing or malformed x-user-id', async () => {
      let called = 0
      const spy = async () => {
        called++
      }
      const invalidValues: Array<string | undefined> = [
        undefined,
        '',
        '   ',
        'abc',
        '12.5',
        '0',
        '-5',
        '9007199254740992', // Number.MAX_SAFE_INTEGER + 1
      ]
      for (const val of invalidValues) {
        const res = await resolveVerifiedViewerId(makeMockReq(val), spy)
        expect(res, `expected undefined for ${String(val)}`).to.equal(undefined)
      }
      expect(called).to.equal(0)
    })

    it('returns undefined when session is absent (req.sessionData = null)', async () => {
      const req = makeMockReq('10')
      const res = await resolveVerifiedViewerId(req, async (r) => {
        r.sessionData = null
      })
      expect(res).to.equal(undefined)
    })

    it('returns undefined when session does not authorize the requested tokenId', async () => {
      const req = makeMockReq('10')
      const res = await resolveVerifiedViewerId(req, async (r) => {
        r.sessionData = { address: '0x1', authorizedTokenIds: [20, 30], createdAt: Date.now() }
      })
      expect(res).to.equal(undefined)
    })

    it('returns the tokenId when authorizedTokenIds includes it', async () => {
      const req = makeMockReq(' 10 ')
      const res = await resolveVerifiedViewerId(req, async (r) => {
        r.sessionData = { address: '0x1', authorizedTokenIds: [10, 20], createdAt: Date.now() }
      })
      expect(res).to.equal(10)
    })

    it('fails closed (returns undefined) when extractSession throws', async () => {
      const req = makeMockReq('10')
      const res = await resolveVerifiedViewerId(req, async () => {
        throw new Error('redis down')
      })
      expect(res).to.equal(undefined)
    })
  })

  describe('Express integration: 5 public GET routes', () => {
    beforeEach(() => {
      blockFindManyCalls = 0
    })

    it('GET /api/users/:username hides isBlocked for spoofed x-user-id and returns it with no-store for verified session', async () => {
      // Unauthenticated spoofed x-user-id: 10
      const unauth = await fetch(`${baseUrl}/api/users/bob`, {
        headers: { 'x-user-id': '10' },
      })
      expect(unauth.status).to.equal(200)
      const unauthBody = (await unauth.json()) as any
      expect(unauthBody.isBlocked).to.equal(false)
      expect(blockFindManyCalls).to.equal(0)

      // Different user session (Carol=30) spoofing x-user-id: 10
      const wrongSess = await fetch(`${baseUrl}/api/users/bob`, {
        headers: { 'x-user-id': '10', 'x-session-token': 'tok-carol' },
      })
      expect(wrongSess.status).to.equal(200)
      const wrongBody = (await wrongSess.json()) as any
      expect(wrongBody.isBlocked).to.equal(false)
      expect(blockFindManyCalls).to.equal(0)

      // Valid Alice session (10)
      const authed = await fetch(`${baseUrl}/api/users/bob`, {
        headers: { 'x-user-id': '10', 'x-session-token': 'tok-alice' },
      })
      expect(authed.status).to.equal(200)
      expect(authed.headers.get('cache-control')).to.equal('no-store')
      const authedBody = (await authed.json()) as any
      expect(authedBody.isBlocked).to.equal(true)
      expect(blockFindManyCalls).to.be.greaterThan(0)
    })

    it('GET /api/users/top-followed and /search/:query ignore spoofed x-user-id and filter blocked users with no-store for verified session', async () => {
      for (const path of ['/api/users/top-followed', '/api/users/search/b']) {
        const spoofed = await fetch(`${baseUrl}${path}`, {
          headers: { 'x-user-id': '10' },
        })
        expect(spoofed.status).to.equal(200)
        const spoofedJson = (await spoofed.json()) as any
        const spoofedUsers: any[] = Array.isArray(spoofedJson) ? spoofedJson : spoofedJson.users
        expect(spoofedUsers.some((u) => u.tokenId === 20), `expected bob visible on spoofed ${path}`).to.equal(true)

        const authed = await fetch(`${baseUrl}${path}`, {
          headers: { 'x-user-id': '10', 'x-session-token': 'tok-alice' },
        })
        expect(authed.status).to.equal(200)
        expect(authed.headers.get('cache-control')).to.equal('no-store')
        const authedJson = (await authed.json()) as any
        const authedUsers: any[] = Array.isArray(authedJson) ? authedJson : authedJson.users
        expect(authedUsers.some((u) => u.tokenId === 20), `expected bob filtered on authed ${path}`).to.equal(false)
      }
    })

    it('GET /api/users/:username/followers and /following hide viewer follow state for spoofed x-user-id and include it with no-store for verified session', async () => {
      for (const path of ['/api/users/bob/followers', '/api/users/bob/following']) {
        const spoofed = await fetch(`${baseUrl}${path}`, {
          headers: { 'x-user-id': '10' },
        })
        expect(spoofed.status).to.equal(200)
        const spoofedBody = (await spoofed.json()) as any
        const spoofedList: any[] = spoofedBody.items
        const carolSpoofed = spoofedList.find((u) => u.tokenId === 30)
        expect(carolSpoofed?.isFollowing).to.equal(false)

        const authed = await fetch(`${baseUrl}${path}`, {
          headers: { 'x-user-id': '10', 'x-session-token': 'tok-alice' },
        })
        expect(authed.status).to.equal(200)
        expect(authed.headers.get('cache-control')).to.equal('no-store')
        const authedBody = (await authed.json()) as any
        const authedList: any[] = authedBody.items
        const carolAuthed = authedList.find((u) => u.tokenId === 30)
        expect(carolAuthed?.isFollowing).to.equal(true)
      }
    })

    it('sets Vary: Cookie, x-session-token, x-user-id on all 5 public GET routes (both unauthenticated and authenticated)', async () => {
      const paths = [
        '/api/users/top-followed',
        '/api/users/bob',
        '/api/users/bob/followers',
        '/api/users/bob/following',
        '/api/users/search/b',
      ]
      for (const path of paths) {
        for (const headers of [
          {},
          { 'x-user-id': '10', 'x-session-token': 'tok-alice' },
        ] as Array<Record<string, string>>) {
          const res = await fetch(`${baseUrl}${path}`, { headers })
          expect(res.status, `unexpected status on ${path}`).to.equal(200)
          const vary = (res.headers.get('vary') || '').toLowerCase()
          expect(vary, `missing Cookie in Vary on ${path}`).to.include('cookie')
          expect(vary, `missing x-session-token in Vary on ${path}`).to.include('x-session-token')
          expect(vary, `missing x-user-id in Vary on ${path}`).to.include('x-user-id')
        }
      }
    })
  })
})
