/**
 * Deleting a caw must lower the usageCount of its hashtags.
 *
 * CawHashtag rows go away with their caw through onDelete: Cascade, but
 * nothing lowered Hashtag.usageCount then. So a failed post that was
 * dismissed (or cleaned up on retry), or an undone quote recaw, kept
 * counting toward its tags. releaseHashtagsForCaws() drops the rows and
 * lowers the counts in the delete's transaction.
 *
 * This test writes rows, so it needs a throwaway database. It SKIPS unless
 * DATABASE_URL points at a caw_test_* database. Example (from client/):
 *
 *   DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/caw_test_hashtags \
 *   npx mocha --import=tsx --exit tests/tools/releaseHashtags.test.ts
 */
import { describe, it, before, after, beforeEach } from 'mocha'
import { expect } from 'chai'

const HAS_TEST_DB = /\/caw_test_[A-Za-z0-9_]*(\?|$)/.test(process.env.DATABASE_URL ?? '')

const USER = 990300
const TAGS = ['relhtaga', 'relhtagb']

;(HAS_TEST_DB ? describe : describe.skip)('releaseHashtagsForCaws', function () {
  this.timeout(30000)

  let prisma: typeof import('../../src/prismaClient').prisma
  let hashtags: typeof import('../../src/tools/hashtags')
  let safe = false

  async function cleanup() {
    await prisma.caw.deleteMany({ where: { userId: USER } })
    await prisma.hashtag.deleteMany({ where: { name: { in: TAGS } } })
    await prisma.user.deleteMany({ where: { tokenId: USER } })
  }

  async function counts() {
    const rows = await prisma.hashtag.findMany({ where: { name: { in: TAGS } }, select: { name: true, usageCount: true } })
    return Object.fromEntries(rows.map(r => [r.name, r.usageCount]))
  }

  async function post(cawonce: number, content: string, status: 'SUCCESS' | 'FAILED' | 'PENDING' = 'SUCCESS') {
    const caw = await prisma.caw.create({ data: { userId: USER, cawonce, content, action: 'CAW', status } })
    await hashtags.processHashtagsForCaw(caw.id, content)
    return caw.id
  }

  before(async () => {
    ;({ prisma } = await import('../../src/prismaClient'))
    hashtags = await import('../../src/tools/hashtags')
    const [{ current_database }] = await prisma.$queryRaw<Array<{ current_database: string }>>`SELECT current_database()`
    if (!/^caw_test_/.test(current_database)) {
      throw new Error(`refusing to run against database "${current_database}" (expected a caw_test_* database)`)
    }
    safe = true
  })

  beforeEach(async () => {
    await cleanup()
    await prisma.user.create({ data: { tokenId: USER, id: USER, username: 'relht_test_user' } })
  })

  after(async () => {
    if (safe) await cleanup()
    await prisma?.$disconnect()
  })

  it('lowers the count of each tag of the deleted caw, and only those', async () => {
    const failed = await post(1, 'oops #relhtagA #relhtagB', 'FAILED')
    const kept = await post(2, 'still here #relhtagA')
    expect(await counts()).to.deep.equal({ relhtaga: 2, relhtagb: 1 })

    await prisma.$transaction(async (tx) => {
      await hashtags.releaseHashtagsForCaws(tx, [failed])
      await tx.caw.delete({ where: { id: failed } })
    })

    expect(await counts()).to.deep.equal({ relhtaga: 1, relhtagb: 0 })
    expect(await prisma.cawHashtag.count({ where: { cawId: kept } })).to.equal(1)
  })

  it('handles several caws sharing a tag in one call', async () => {
    const a = await post(1, '#relhtagA one', 'FAILED')
    const b = await post(2, '#relhtagA two', 'FAILED')
    await post(3, '#relhtagA three')
    await hashtags.releaseHashtagsForCaws(prisma, [a, b])
    expect((await counts()).relhtaga).to.equal(1)
  })

  it('changes nothing when called again, or when the cascade runs after it', async () => {
    const failed = await post(1, '#relhtagA #relhtagB', 'FAILED')
    await hashtags.releaseHashtagsForCaws(prisma, [failed])
    await hashtags.releaseHashtagsForCaws(prisma, [failed])
    await prisma.caw.delete({ where: { id: failed } })
    expect(await counts()).to.deep.equal({ relhtaga: 0, relhtagb: 0 })
  })

  it('never goes below zero', async () => {
    const failed = await post(1, '#relhtagA', 'FAILED')
    await prisma.hashtag.update({ where: { name: 'relhtaga' }, data: { usageCount: 0 } })
    await hashtags.releaseHashtagsForCaws(prisma, [failed])
    expect((await counts()).relhtaga).to.equal(0)
  })

  it('is a no-op for an empty list or caws without tags', async () => {
    await post(1, '#relhtagA')
    const plain = await post(2, 'no tags here')
    await hashtags.releaseHashtagsForCaws(prisma, [])
    await hashtags.releaseHashtagsForCaws(prisma, [plain])
    expect((await counts()).relhtaga).to.equal(1)
  })

  it('removeHashtagsForCaw lowers the counts too', async () => {
    const id = await post(1, '#relhtagA #relhtagB')
    await hashtags.removeHashtagsForCaw(id)
    expect(await counts()).to.deep.equal({ relhtaga: 0, relhtagb: 0 })
    expect(await prisma.cawHashtag.count({ where: { cawId: id } })).to.equal(0)
  })

  // A FAILED caw can be confirmed by the indexer (set to SUCCESS) while a
  // delete path is cleaning it up. The delete must then leave it, tags and all.
  it('leaves a caw that was confirmed after it was selected', async () => {
    const id = await post(1, 'late #relhtagA', 'FAILED')
    const deleted = await prisma.$transaction(async (tx) => {
      const seen = await tx.caw.findMany({ where: { id, status: 'FAILED' }, select: { id: true } })
      expect(seen).to.have.length(1)
      // Another connection confirms it and commits.
      await prisma.caw.update({ where: { id }, data: { status: 'SUCCESS' } })
      const locked = await hashtags.lockCawsForDelete(tx, seen.map(c => c.id), 'FAILED')
      await hashtags.releaseHashtagsForCaws(tx, locked)
      return tx.caw.deleteMany({ where: { id: { in: locked }, status: 'FAILED' } })
    })
    expect(deleted.count).to.equal(0)
    expect((await counts()).relhtaga).to.equal(1)
    expect(await prisma.cawHashtag.count({ where: { cawId: id } })).to.equal(1)
  })

  it('makes a confirmation that comes after the lock wait for the delete', async () => {
    const id = await post(1, 'late #relhtagA', 'FAILED')
    const order: string[] = []
    let confirm: Promise<{ count: number }> | undefined
    await prisma.$transaction(async (tx) => {
      const locked = await hashtags.lockCawsForDelete(tx, [id], 'FAILED')
      expect(locked).to.deep.equal([id])
      confirm = prisma.caw.updateMany({ where: { id, status: 'FAILED' }, data: { status: 'SUCCESS' } })
        .then(r => { order.push('confirm'); return r })
      await new Promise(r => setTimeout(r, 300))
      await hashtags.releaseHashtagsForCaws(tx, locked)
      await tx.caw.deleteMany({ where: { id: { in: locked }, status: 'FAILED' } })
      order.push('delete')
    })
    expect((await confirm!).count).to.equal(0)
    expect(order).to.deep.equal(['delete', 'confirm'])
    expect((await counts()).relhtaga).to.equal(0)
  })
})