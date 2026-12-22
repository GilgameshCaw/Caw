/**
 * POST /api/caws/:id/dismiss through the real router and a real session:
 *
 *  - dismissing a FAILED post lowers only its own hashtags' usageCount and
 *    removes its CawHashtag rows;
 *  - a post that was confirmed (SUCCESS) before the dismiss arrives answers
 *    404 and keeps its tags and counts;
 *  - another user's session cannot dismiss the post.
 *
 * The session is a real one in the test Redis (db 15, see isolatedEnv). The test
 * writes rows, so it only runs against a database whose name starts with
 * "caw_test_" (a schema-only copy: pg_dump -s), and it skips itself when another
 * test file in the same run has already changed DATABASE_URL.
 *
 *   NETWORK_ID=1 CLIENT_ID=1 DATABASE_URL='postgresql://.../caw_test_dismiss' \
 *     npx mocha --import=tsx --exit tests/api/routes/dismissHashtags.test.ts
 */
import { describe, it, before, after } from 'mocha'
import { expect } from 'chai'
import express from 'express'
import request from 'supertest'

const HAS_TEST_DB = /\/caw_test_[A-Za-z0-9_]*(\?|$)/.test(process.env.DATABASE_URL ?? '')

const BASE = 990800
const owner = { tokenId: BASE, username: 'dh_owner' }
const other = { tokenId: BASE + 1, username: 'dh_other' }
const TOKENS = [owner.tokenId, other.tokenId]
const addrOf = (tokenId: number) => '0x' + String(tokenId).padStart(40, '0')
const TAG_A = 'dismisstaga'   // on the failed post and on a confirmed post
const TAG_B = 'dismisstagb'   // only on the failed post
const TAG_C = 'dismisstagc'   // only on the post confirmed before the dismiss

;(HAS_TEST_DB ? describe : describe.skip)('POST /api/caws/:id/dismiss releases only the dismissed post\'s hashtags', function () {
  this.timeout(30000)
  let app: express.Express
  let prisma: any
  let store: any
  let ownerToken = ''
  let otherToken = ''
  let failedId: number
  let confirmedId: number
  let lateId: number
  let started = false

  async function wipe() {
    const users = { in: TOKENS }
    const cawIds = (await prisma.caw.findMany({ where: { userId: users }, select: { id: true } })).map((c: any) => c.id)
    await prisma.cawHashtag.deleteMany({ where: { cawId: { in: cawIds } } })
    await prisma.hashtag.deleteMany({ where: { name: { in: [TAG_A, TAG_B, TAG_C] } } })
    await prisma.caw.deleteMany({ where: { id: { in: cawIds } } })
    await prisma.user.deleteMany({ where: { tokenId: users } })
  }

  async function counts() {
    const rows = await prisma.hashtag.findMany({ where: { name: { in: [TAG_A, TAG_B, TAG_C] } }, select: { name: true, usageCount: true } })
    return Object.fromEntries(rows.map((r: any) => [r.name, r.usageCount]))
  }

  async function tagRows(cawId: number) {
    return prisma.cawHashtag.count({ where: { cawId } })
  }

  before(async function () {
    try {
      await import('../../helpers/isolatedEnv')
    } catch {
      return this.skip()
    }
    ;({ prisma } = await import('../../../src/prismaClient'))
    store = await import('../../../src/api/sessionStore')
    try {
      ;({ token: ownerToken } = await store.createSession())
      await store.addAuthorization(ownerToken, addrOf(owner.tokenId), [owner.tokenId])
      ;({ token: otherToken } = await store.createSession())
      await store.addAuthorization(otherToken, addrOf(other.tokenId), [other.tokenId])
    } catch {
      return this.skip()
    }
    const cawsRouter = (await import('../../../src/api/routes/caws')).default
    app = express()
    app.use(express.json())
    app.use('/api/caws', cawsRouter)

    await wipe()
    for (const u of [owner, other]) {
      await prisma.user.create({ data: { id: u.tokenId, tokenId: u.tokenId, username: u.username, address: addrOf(u.tokenId) } })
    }
    const a = await prisma.hashtag.create({ data: { name: TAG_A, usageCount: 2 } })
    const b = await prisma.hashtag.create({ data: { name: TAG_B, usageCount: 1 } })
    const c = await prisma.hashtag.create({ data: { name: TAG_C, usageCount: 1 } })

    const failed = await prisma.caw.create({ data: { userId: owner.tokenId, content: `f #${TAG_A} #${TAG_B}`, action: 'CAW', cawonce: 1, status: 'FAILED' } })
    const confirmed = await prisma.caw.create({ data: { userId: owner.tokenId, content: `ok #${TAG_A}`, action: 'CAW', cawonce: 2, status: 'SUCCESS' } })
    // Failed earlier, then confirmed by the indexer before the dismiss arrived.
    const late = await prisma.caw.create({ data: { userId: owner.tokenId, content: `late #${TAG_C}`, action: 'CAW', cawonce: 3, status: 'SUCCESS' } })
    failedId = failed.id; confirmedId = confirmed.id; lateId = late.id
    await prisma.cawHashtag.createMany({ data: [
      { cawId: failed.id, hashtagId: a.id },
      { cawId: failed.id, hashtagId: b.id },
      { cawId: confirmed.id, hashtagId: a.id },
      { cawId: late.id, hashtagId: c.id },
    ] })
    started = true
  })

  after(async () => {
    if (!started) { if (prisma) await prisma.$disconnect(); return }
    for (const t of TOKENS) await store.pruneTokenIdFromAllSessions(t)
    await store.deleteSession(ownerToken)
    await store.deleteSession(otherToken)
    await wipe()
    await prisma.$disconnect()
  })

  const dismiss = (cawId: number, token: string, asUser: number) =>
    request(app).post(`/api/caws/${cawId}/dismiss`).set('x-user-id', String(asUser)).set('x-session-token', token)

  it('refuses another user\'s session and changes nothing', async () => {
    const res = await dismiss(failedId, otherToken, other.tokenId)
    expect(res.status).to.be.oneOf([401, 403])
    expect(await counts()).to.deep.equal({ [TAG_A]: 2, [TAG_B]: 1, [TAG_C]: 1 })
    expect(await tagRows(failedId)).to.equal(2)
  })

  it('answers 404 for a post confirmed before the dismiss, and keeps its tags', async () => {
    await dismiss(lateId, ownerToken, owner.tokenId).expect(404)
    expect(await prisma.caw.findUnique({ where: { id: lateId } })).to.not.equal(null)
    expect(await tagRows(lateId)).to.equal(1)
    expect((await counts())[TAG_C]).to.equal(1)
  })

  it('dismissing the failed post lowers only its own tags', async () => {
    await dismiss(failedId, ownerToken, owner.tokenId).expect(200)
    expect(await prisma.caw.findUnique({ where: { id: failedId } })).to.equal(null)
    expect(await tagRows(failedId)).to.equal(0)
    expect(await counts()).to.deep.equal({ [TAG_A]: 1, [TAG_B]: 0, [TAG_C]: 1 })
    expect(await tagRows(confirmedId)).to.equal(1)
  })

  it('a second dismiss of the same post is refused and does not lower again', async () => {
    // The caw is gone, so requireAuth's owner lookup finds nobody (400).
    const res = await dismiss(failedId, ownerToken, owner.tokenId)
    expect(res.status).to.be.oneOf([400, 404])
    expect(await counts()).to.deep.equal({ [TAG_A]: 1, [TAG_B]: 0, [TAG_C]: 1 })
  })
})
