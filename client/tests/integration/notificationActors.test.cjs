// Run against a disposable PostgreSQL schema with `node -r tsx/cjs --test`.
const assert = require('node:assert/strict')
const Module = require('node:module')
const { after, before, test } = require('node:test')

const url = process.env.CAW_NOTIFICATION_TEST_DATABASE_URL
let db, feed, actorList, single, multiple
const recipient = 1000001
const jin = 1000002
const ten = 1000003
const other = 1000004
const hidden = 1000005
const blocked = 1000006
const tokenIds = [recipient, jin, ten, other, hidden, blocked]

async function call(handler, query) {
  let code
  let body
  const res = {
    status(value) { code = value; return this },
    json(value) { body = value; return this },
  }
  await handler({ query: { userId: String(recipient), ...query } }, res)
  assert.equal(code, undefined, JSON.stringify(body))
  return body
}

async function makeGroup(groupKey, actors) {
  const group = await db.notificationGroup.create({
    data: { userId: recipient, type: 'REPLY', targetKey: groupKey, latestNotificationId: 0, count: actors.length },
  })
  let latest
  for (const actorId of actors) {
    latest = await db.notification.create({
      data: { userId: recipient, type: 'REPLY', actorId, groupId: group.id, groupKey,
        hidden: actorId === hidden, createdAt: new Date('2026-01-01T00:00:00Z') },
    })
  }
  await db.notificationGroup.update({ where: { id: group.id }, data: { latestNotificationId: latest.id } })
  return group.id
}

let seeded = false
before(async () => {
  if (!url) return
  const prisma = require(process.env.CAW_NOTIFICATION_TEST_PRISMA_CLIENT ?? '@prisma/client')
  db = new prisma.PrismaClient({ datasourceUrl: url })
  const originalLoad = Module._load
  Module._load = function (id, parent, ...args) {
    if (/[/\\]api[/\\](routes[/\\]notifications|shared[/\\]blockUtils)\.ts$/.test(parent?.filename ?? '')) {
      if (id === '../../prismaClient') return { prisma: db }
      if (id === '@prisma/client') return prisma
      if (id === '../middleware/auth') return { requireAuth: () => (_req, _res, next) => next() }
      if (id === '../../services/NotificationService') return {}
    }
    return originalLoad.call(this, id, parent, ...args)
  }
  try {
    const router = require('../../src/api/routes/notifications.ts').default
    const handler = path => router.stack.find(layer => layer.route?.path === path).route.stack.at(-1).handle
    feed = handler('/')
    actorList = handler('/group-actors')
  } finally {
    Module._load = originalLoad
  }
  await db.user.createMany({ data: tokenIds.map(id => ({ id, tokenId: id, username: 'notification_test_' + id })) })
  seeded = true
  await db.block.create({ data: { blockerId: recipient, blockedId: blocked } })
  single = await makeGroup('single-actor', [jin, jin, jin, jin])
  multiple = await makeGroup('multiple-actors', [ten, jin, other, other, ten, hidden, blocked, jin])
})

after(async () => {
  if (!db) return
  try {
    if (seeded) {
      await db.notification.deleteMany({ where: { userId: recipient } })
      await db.notificationGroup.deleteMany({ where: { userId: recipient } })
      await db.block.deleteMany({ where: { blockerId: recipient } })
      await db.user.deleteMany({ where: { tokenId: { in: tokenIds } } })
    }
  } finally { await db.$disconnect() }
})

test('four replies by the same actor keep four events and show one actor', { skip: !url }, async () => {
  const { notifications } = await call(feed, {})
  const row = notifications.find(item => item.groupId === single)
  assert.equal(row.count, 4)
  assert.equal(row.actorCount, 1)
  assert.deepEqual(row.additionalActors, [])
})

test('the actor endpoint returns a repeated actor only once', { skip: !url }, async () => {
  const list = await call(actorList, { groupId: String(single) })
  assert.deepEqual(list.actors.map(actor => actor.tokenId), [jin])
  const legacy = await call(actorList, { groupKey: 'single-actor', type: 'REPLY' })
  assert.deepEqual(legacy.actors.map(actor => actor.tokenId), [jin])
})

test('the feed counts distinct visible actors', { skip: !url }, async () => {
  const { notifications } = await call(feed, {})
  const row = notifications.find(item => item.groupId === multiple)
  assert.equal(row.actorCount, 3)
  assert.deepEqual(row.additionalActors.map(actor => actor.tokenId), [ten, other])
})

test('the actor endpoint paginates distinct visible actors before applying the cursor', { skip: !url }, async () => {
  const first = await call(actorList, { groupId: String(multiple), limit: '2' })
  assert.deepEqual(first.actors.map(actor => actor.tokenId), [jin, ten])
  assert.ok(first.nextCursor)
  const second = await call(actorList, { groupId: String(multiple), limit: '2', cursor: first.nextCursor })
  assert.deepEqual(second.actors.map(actor => actor.tokenId), [other])
  assert.equal(second.nextCursor, undefined)
})
