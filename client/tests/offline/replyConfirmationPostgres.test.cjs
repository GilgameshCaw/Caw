const assert = require('node:assert/strict')
const { join } = require('node:path')
const { test } = require('node:test')
const { loadSource } = require('./loadSource.cjs')

// Use a disposable local PostgreSQL schema initialized with prisma db push.
const databaseUrl = process.env.CAW_REPLY_TEST_URL
const src = join(__dirname, '../../src')
const owner = 910001
const author = 910002
const ownerAddress = '0x' + '12'.repeat(20)

function loadPaths(db) {
  const count = loadSource(join(src, 'services/CountManager.ts'), {})
  const text = { default: class { static fromPkg() { return { decompress: () => 'reply' } } }, __esModule: true }
  const hashtags = { async processHashtagsForCaw() {} }
  const poll = { parsePoll() { return null } }
  const api = loadSource(join(src, 'api/routes/actions.ts'), {
    express: require('express'),
    ethers: { ethers: { verifyTypedData: () => ownerAddress } },
    crypto: require('node:crypto'),
    '../../utils/rpcProvider': {},
    smltxt: text,
    '../../prismaClient': { prisma: db },
    '../util/indexerPoke': {},
    '../../services/CountManager': count,
    '../../tools/pollMarker': poll,
    '../sessionStore': {},
    '../middleware/auth': {},
    '../../abi/generated': {},
    '../../abi/addresses': {},
    '../../utils/packActions': {},
    '../freeActionRateLimit': {},
  }).default
  const scheduled = loadSource(join(src, 'services/ScheduledPostProcessor/index.ts'), {
    '../../prismaClient': { prisma: db },
    '../../utils/scheduledPostLogger': { scheduledPostLogger: { log() {}, error(...args) { console.error(...args) }, close() {} } },
    '../../tools/hashtags': hashtags,
    '../CountManager': count,
    smltxt: text,
  }).scheduledPostProcessorService
  const { handleCawAction } = loadSource(join(src, 'services/ActionProcessor/actionHandlers.ts'), {
    '../../prismaClient': { prisma: db },
    '../UserService': {},
    '../../tools/hashtags': hashtags,
    '../NotificationService': {
      NotificationService: { async createMentionNotifications() {}, async createReplyNotification() {} },
    },
    '../ElasticsearchService': { elasticsearchService: { async indexCaw() {} } },
    '../CountManager': count,
    '../../tools/pollMarker': poll,
    '../../api/util/orphanedMedia': {},
    '../../utils/pinnedCount': {},
    '../SponsorService/handleSponsorInvite': {},
  })
  const { markTxQueueFailed } = loadSource(join(src, 'utils/txQueueFailure.ts'), {
    '../services/CountManager': count,
    './decompressActionText': {},
    '../services/NotificationService': { async createNotificationWithGroup() {} },
    './sanitizeFailureReason': { sanitizeFailureReason: reason => reason },
  })
  return { api, scheduled, handleCawAction, markTxQueueFailed }
}

const cases = [
  { mode: 'ordinary' }, { mode: 'scheduled' }, { mode: 'direct confirmation' },
  { mode: 'ordinary', concurrent: true }, { mode: 'scheduled', concurrent: true },
]
for (const { mode, concurrent } of cases) {
  const scenario = concurrent ? 'overlapping late confirmations' : 'repeated confirmation'
  test(`${mode} reply retains one row and count after ${scenario}`, {
    skip: !databaseUrl && 'CAW_REPLY_TEST_URL must point to a disposable schema',
    timeout: 10_000,
  }, async t => {
    const url = new URL(databaseUrl)
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    assert.match(url.searchParams.get('schema') ?? '', /^caw_reply_test_\w+$/)
    const { PrismaClient } = require('@prisma/client')
    const db = new PrismaClient({ datasourceUrl: url.toString() })
    let seeded = false
    try {
      const { api, scheduled, handleCawAction, markTxQueueFailed } = loadPaths(db)
      await db.user.createMany({ data: [
        { id: owner, tokenId: owner, username: 'fixture_parent' },
        { id: author, tokenId: author, username: 'fixture_reply', address: ownerAddress },
      ] })
      seeded = true
      const parent = await db.caw.create({
        data: { userId: owner, cawonce: 4, action: 'CAW', content: 'parent' },
      })
      const data = { senderId: author, receiverId: owner, receiverCawonce: 4, cawonce: 1, actionType: 0, text: '0x', amounts: [] }
      const signedAction = { data, domain: {}, types: { ActionData: [] }, signature: `0x${'11'.repeat(65)}` }
      if (mode === 'ordinary') {
        const batch = api.stack.find(layer => layer.route?.path === '/batch').route.stack[0].handle
        let code, body
        await batch({ body: { actions: [signedAction] }, headers: {}, get() {} }, {
          status(value) { code = value; return this },
          json(value) { body = value; return this },
        })
        assert.equal(code, 201, JSON.stringify(body))
        assert.equal(body.results[0].status, 'queued', JSON.stringify(body))
      } else if (mode === 'scheduled') {
        const row = await db.scheduledCaw.create({
          data: { userId: author, content: 'reply', cawonce: 1, scheduledAt: new Date(0), signedAction },
        })
        t.mock.method(global, 'setInterval', () => 1)
        let finished
        const tick = new Promise(resolve => { finished = resolve })
        const service = scheduled.start({}, { declareLoop() {}, heartbeat: finished })
        await tick
        await service.stop()
        const published = await db.scheduledCaw.findUniqueOrThrow({ where: { id: row.id } })
        assert.equal(published.status, 'published')
      }

      const confirm = (wrap = tx => tx) => db.$transaction(tx => handleCawAction(
        wrap(tx), { actionType: 'CAW', cawonce: 1 }, { ...data, text: 'confirmed reply' }, author, parent.id,
      ))
      const snapshot = async () => {
        const post = await db.caw.findUniqueOrThrow({ where: { id: parent.id } })
        const replies = await db.reply.findMany({ where: { cawId: parent.id } })
        return { commentCount: post.commentCount, pending: replies.map(reply => reply.pending) }
      }
      if (mode !== 'direct confirmation') {
        assert.deepEqual(await snapshot(), { commentCount: 1, pending: [true] })
      }
      if (concurrent) {
        const queue = await db.txQueue.findFirstOrThrow({ where: { senderId: author } })
        await markTxQueueFailed(db, queue.id, 'Transaction reverted', author, data)
        assert.equal((await db.txQueue.findUniqueOrThrow({ where: { id: queue.id } })).status, 'failed')
        assert.deepEqual(await snapshot(), { commentCount: 1, pending: [true] })
        const statuses = []
        let release
        const bothRead = new Promise(resolve => { release = resolve })
        const wrap = tx => {
          const caw = new Proxy(tx.caw, {
            get(target, key) {
              if (key !== 'findUnique') return Reflect.get(target, key)
              return async args => {
                const result = await target.findUnique(args)
                if (args.select?.status) {
                  statuses.push(result.status)
                  if (statuses.length === 2) release()
                  await bothRead
                }
                return result
              }
            },
          })
          return new Proxy(tx, {
            get(target, key) { return key === 'caw' ? caw : Reflect.get(target, key) },
          })
        }
        const confirmations = await Promise.allSettled([confirm(wrap), confirm(wrap)])
        for (const confirmation of confirmations) {
          if (confirmation.status === 'rejected') throw confirmation.reason
        }
        assert.deepEqual(statuses, ['FAILED', 'FAILED'])
        const reply = await db.caw.findUniqueOrThrow({
          where: { userId_cawonce: { userId: author, cawonce: 1 } },
        })
        assert.equal(reply.status, 'SUCCESS')
      } else {
        await confirm()
        assert.deepEqual(await snapshot(), { commentCount: 1, pending: [false] })
        await confirm()
      }
      assert.deepEqual(await snapshot(), { commentCount: 1, pending: [false] })
    } finally {
      try {
        if (seeded) {
          await db.reply.deleteMany({ where: { userId: author } })
          await db.scheduledCaw.deleteMany({ where: { userId: author } })
          await db.txQueue.deleteMany({ where: { senderId: author } })
          await db.caw.deleteMany({ where: { userId: { in: [owner, author] } } })
          await db.user.deleteMany({ where: { tokenId: { in: [owner, author] } } })
        }
      } finally { await db.$disconnect() }
    }
  })
}
