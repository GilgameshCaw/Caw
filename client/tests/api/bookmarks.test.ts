import '../helpers/isolatedEnv'
import { expect } from 'chai'
import request from 'supertest'
import { addAuthorization, createSession, deleteSession, pruneTokenIdFromAllSessions } from '../../src/api/sessionStore'
import {
  createTestApp,
  cleanDatabase,
  createTestUser,
  createTestCaw,
  createTestBookmark,
  prisma
} from '../helpers/test-setup'

describe('/api/bookmarks', () => {
  const app = createTestApp()
  let testUser: Awaited<ReturnType<typeof createTestUser>>
  let testCaw: Awaited<ReturnType<typeof createTestCaw>>
  let sessionToken: string | undefined

  beforeEach(async () => {
    sessionToken = undefined
    testUser = await createTestUser()
    testCaw = await createTestCaw(testUser.tokenId)
    sessionToken = (await createSession()).token
    await addAuthorization(sessionToken, testUser.address, [testUser.tokenId])
  })

  afterEach(async () => {
    try {
      if (sessionToken) {
        await deleteSession(sessionToken)
        await pruneTokenIdFromAllSessions(testUser.tokenId)
      }
    } finally {
      await cleanDatabase()
    }
  })

  describe('GET /api/bookmarks', () => {
    it('should return empty array when no bookmarks', async () => {
      const res = await request(app)
        .get('/api/bookmarks')
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .expect(200)

      expect(res.body).to.have.property('bookmarks')
      expect(res.body.bookmarks).to.be.an('array')
      expect(res.body.bookmarks).to.have.lengthOf(0)
    })

    it('should require authentication', async () => {
      await request(app)
        .get('/api/bookmarks')
        .expect(401)
    })

    it('should return user bookmarks', async () => {
      // Create bookmarks
      const caw1 = await createTestCaw(testUser.tokenId, { content: 'Bookmarked 1' })
      const caw2 = await createTestCaw(testUser.tokenId, { content: 'Bookmarked 2' })
      await createTestBookmark(testUser.tokenId, caw1.id)
      await createTestBookmark(testUser.tokenId, caw2.id)

      const res = await request(app)
        .get('/api/bookmarks')
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .expect(200)

      expect(res.body.bookmarks).to.have.lengthOf(2)
      expect(res.body.bookmarks[0]).to.have.property('isBookmarked', true)
    })

    it('should support pagination', async () => {
      // Create 15 bookmarks
      for (let i = 0; i < 15; i++) {
        const caw = await createTestCaw(testUser.tokenId, { content: `Caw ${i}` })
        await createTestBookmark(testUser.tokenId, caw.id)
      }

      const res = await request(app)
        .get('/api/bookmarks?limit=5')
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .expect(200)

      expect(res.body.bookmarks).to.have.lengthOf(5)
      expect(res.body).to.have.property('nextCursor')
    })
  })

  describe('POST /api/bookmarks/:cawId', () => {
    it('should create a bookmark', async () => {
      const res = await request(app)
        .post(`/api/bookmarks/${testCaw.id}`)
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .send({})
        .expect(201)

      expect(res.body.bookmark).to.include({ userId: testUser.tokenId, cawId: testCaw.id })

      // Verify bookmark was created
      const bookmark = await prisma.bookmark.findFirst({
        where: { userId: testUser.tokenId, cawId: testCaw.id }
      })
      expect(bookmark).to.not.be.null
    })

    it('should require authentication', async () => {
      await request(app)
        .post(`/api/bookmarks/${testCaw.id}`)
        .send({})
        .expect(401)
    })

    it('should handle duplicate bookmarks', async () => {
      await createTestBookmark(testUser.tokenId, testCaw.id)
      const res = await request(app)
        .post(`/api/bookmarks/${testCaw.id}`)
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .send({})
        .expect(200)

      expect(res.body).to.have.property('alreadyExists', true)
      expect(res.body.bookmark).to.include({ userId: testUser.tokenId, cawId: testCaw.id })
      const count = await prisma.bookmark.count({ where: { userId: testUser.tokenId, cawId: testCaw.id } })
      expect(count).to.equal(1)
    })

    it('should return 404 for non-existent caw', async () => {
      await request(app)
        .post('/api/bookmarks/2147483647')
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .send({})
        .expect(404)
    })
  })

  describe('DELETE /api/bookmarks/:cawId', () => {
    it('should remove a bookmark', async () => {
      // Create bookmark
      await createTestBookmark(testUser.tokenId, testCaw.id)

      const res = await request(app)
        .delete(`/api/bookmarks/${testCaw.id}`)
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .expect(200)

      expect(res.body).to.have.property('success', true)

      // Verify bookmark was removed
      const bookmark = await prisma.bookmark.findFirst({
        where: { userId: testUser.tokenId, cawId: testCaw.id }
      })
      expect(bookmark).to.be.null
    })

    it('should require authentication', async () => {
      await request(app)
        .delete(`/api/bookmarks/${testCaw.id}`)
        .expect(401)
    })

    it('should handle non-existent bookmark', async () => {
      const res = await request(app)
        .delete(`/api/bookmarks/${testCaw.id}`)
        .set('x-user-id', testUser.tokenId.toString())
        .set('x-session-token', sessionToken!)
        .expect(200)

      expect(res.body).to.have.property('success', true)
    })
  })
})