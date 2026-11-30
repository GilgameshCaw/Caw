import '../helpers/isolatedEnv'
import { expect } from 'chai'
import request from 'supertest'
import { cleanDatabase, createTestApp, createTestCaw, createTestUser } from '../helpers/test-setup'

describe('/api/caws', () => {
  const app = createTestApp()
  let user: Awaited<ReturnType<typeof createTestUser>>
  let caw: Awaited<ReturnType<typeof createTestCaw>>

  beforeEach(async () => {
    user = await createTestUser()
    caw = await createTestCaw(user.tokenId)
  })

  afterEach(cleanDatabase)

  it('lists posts', async () => {
    const second = await createTestCaw(user.tokenId)
    const third = await createTestCaw(user.tokenId)
    const { body } = await request(app).get('/api/caws').query({ user: user.username }).expect(200)

    expect(body.items.map((item: { id: string }) => item.id))
      .to.have.members([caw, second, third].map(post => String(post.id)))
  })

  it('paginates the feed without repeating the cursor item', async () => {
    for (let i = 0; i < 25; i++) await createTestCaw(user.tokenId)
    const query = { limit: 10, user: user.username }
    const first = await request(app).get('/api/caws').query(query).expect(200)

    expect(first.body.items).to.have.length(10)
    expect(first.body.nextCursor).to.equal(Number(first.body.items[9].id))
    const second = await request(app).get('/api/caws')
      .query({ ...query, cursor: first.body.nextCursor }).expect(200)
    expect(second.body.items).to.have.length(10)
    const firstIds = new Set(first.body.items.map((item: { id: string }) => item.id))
    expect(second.body.items.every((item: { id: string }) => !firstIds.has(item.id))).to.equal(true)
  })

  it('filters by username', async () => {
    const other = await createTestUser()
    await createTestCaw(other.tokenId)
    const { body } = await request(app).get('/api/caws').query({ user: user.username }).expect(200)
    expect(body.items.map((item: { id: string }) => item.id)).to.deep.equal([String(caw.id)])
  })

  it('excludes replies from the profile feed and includes them in the replies filter', async () => {
    const reply = await createTestCaw(user.tokenId, { originalCawId: caw.id, content: 'Reply' })
    const query = { user: user.username }
    const feed = await request(app).get('/api/caws').query(query).expect(200)
    expect(feed.body.items.map((item: { id: string }) => item.id)).to.deep.equal([String(caw.id)])
    const replies = await request(app).get('/api/caws').query({ ...query, filter: 'replies' }).expect(200)
    expect(replies.body.items.map((item: { id: string }) => item.id)).to.deep.equal([String(reply.id)])
  })

  it('returns a single caw', async () => {
    const { body } = await request(app).get(`/api/caws/${caw.id}`).expect(200)
    expect(body.caw).to.include({ id: String(caw.id), content: caw.content })
  })

  it('returns 404 for a missing caw', async () => {
    await request(app).get('/api/caws/2147483647').expect(404)
  })

  it('includes the author details', async () => {
    const { body } = await request(app).get(`/api/caws/${caw.id}`).expect(200)
    expect(body.caw.user).to.include({ id: user.id, username: user.username })
  })

  it('includes replies in the detail response', async () => {
    const first = await createTestCaw(user.tokenId, { originalCawId: caw.id, content: 'First reply' })
    const second = await createTestCaw(user.tokenId, { originalCawId: caw.id, content: 'Second reply' })
    const { body } = await request(app).get(`/api/caws/${caw.id}`).expect(200)
    expect(body.comments.map((comment: { id: string }) => comment.id))
      .to.deep.equal([String(first.id), String(second.id)])
  })

  it('paginates comments on the detail response', async () => {
    for (let i = 0; i < 15; i++) await createTestCaw(user.tokenId, { originalCawId: caw.id })
    const first = await request(app).get(`/api/caws/${caw.id}`).query({ commentLimit: 5 }).expect(200)
    expect(first.body.comments).to.have.length(5)
    expect(first.body.hasMoreComments).to.equal(true)
    expect(first.body.nextCommentCursor).to.equal(Number(first.body.comments[4].id))

    const second = await request(app).get(`/api/caws/${caw.id}`)
      .query({ commentLimit: 5, commentCursor: first.body.nextCommentCursor }).expect(200)
    expect(second.body.comments).to.have.length(5)
    const firstIds = new Set(first.body.comments.map((comment: { id: string }) => comment.id))
    expect(second.body.comments.every((comment: { id: string }) => !firstIds.has(comment.id))).to.equal(true)
  })

  it('includes the immediate parent and replies in the thread detail', async () => {
    const middle = await createTestCaw(user.tokenId, { originalCawId: caw.id })
    const reply = await createTestCaw(user.tokenId, { originalCawId: middle.id })
    const { body } = await request(app).get(`/api/caws/${middle.id}`).expect(200)
    expect(body.caw.id).to.equal(String(middle.id))
    expect(body.caw.parent.id).to.equal(String(caw.id))
    expect(body.comments.map((comment: { id: string }) => comment.id)).to.deep.equal([String(reply.id)])
  })

  it('includes quotes in detail comments and omits plain recaws', async () => {
    const quote = await createTestCaw(user.tokenId, { originalCawId: caw.id, action: 'RECAW', content: 'Quote' })
    await createTestCaw(user.tokenId, { originalCawId: caw.id, action: 'RECAW', content: '' })
    const { body } = await request(app).get(`/api/caws/${caw.id}`).expect(200)
    expect(body.comments).to.have.length(1)
    expect(body.comments[0]).to.include({ id: String(quote.id), isQuote: true })
  })

  it('returns plain recaws on the recaws endpoint', async () => {
    const other = await createTestUser()
    const recaw = await createTestCaw(other.tokenId, { originalCawId: caw.id, action: 'RECAW', content: '' })
    await createTestCaw(other.tokenId, { originalCawId: caw.id, action: 'RECAW', content: 'Quote' })
    const { body } = await request(app).get(`/api/caws/${caw.id}/recaws`).expect(200)
    expect(body.recaws.map((item: { id: string }) => item.id)).to.deep.equal([String(recaw.id)])
    expect(body.recaws[0].user.tokenId).to.equal(other.tokenId)
  })

  it('returns 404 for an invalid caw ID', async () => {
    await request(app).get('/api/caws/invalid-id').expect(404)
  })

  it('caps the feed at 100 items', async () => {
    for (let i = 0; i < 100; i++) await createTestCaw(user.tokenId)
    const { body } = await request(app).get('/api/caws').query({ limit: 1000, user: user.username }).expect(200)
    expect(body.items).to.have.length(100)
    expect(body.nextCursor).to.equal(Number(body.items[99].id))
  })
})
