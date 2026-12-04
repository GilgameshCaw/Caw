const { it } = require('node:test')
const { loadSource } = require('./loadSource.cjs')
const assert = require('node:assert/strict')
const { join } = require('node:path')
const turn = () => new Promise(resolve => setImmediate(resolve))
const load = (_path, imports) => loadSource(join(__dirname, '../../src/prismaClient.ts'), imports)


it('keeps concurrent query retries waiting for one shared reconnect', async () => {
  const opened = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const attempts = []
  let connected = false
  let connects = 0
  let disconnects = 0
  const { prisma } = load('prismaClient.ts', { '@prisma/client': {
    PrismaClient: class {
      user = { findUnique: async id => {
        attempts.push(id)
        if (!connected) throw Error('Engine is not yet connected')
        return { id }
      } }
      async $disconnect() { disconnects++ }
      async $connect() {
        connects++
        opened.resolve()
        await resume.promise
        connected = true
      }
    },
  } })
  const first = prisma.user.findUnique(1)
  await opened.promise
  const second = prisma.user.findUnique(2)
  const settled = Promise.allSettled([first, second])
  try {
    await turn()
    assert.deepEqual(attempts, [1, 2])
  } finally {
    resume.resolve()
    await settled
  }
  assert.deepEqual(await settled, [
    { status: 'fulfilled', value: { id: 1 } },
    { status: 'fulfilled', value: { id: 2 } },
  ])
  assert.deepEqual(attempts, [1, 2, 1, 2])
  assert.deepEqual([connects, disconnects], [1, 1])
})

it('allows another reconnect after the first connection attempt fails', async () => {
  let connects = 0
  let queries = 0
  let connected = false
  const { prisma } = load('prismaClient.ts', { '@prisma/client': {
    PrismaClient: class {
      user = { findUnique: async () => {
        queries++
        if (!connected) throw Error('Engine is not yet connected')
        return { id: 1 }
      } }
      async $disconnect() {}
      async $connect() {
        if (++connects === 1) throw Error('temporary connection failure')
        connected = true
      }
    },
  } })
  await assert.rejects(prisma.user.findUnique(), /Engine is not yet connected/)
  assert.deepEqual(await prisma.user.findUnique(), { id: 1 })
  assert.deepEqual({ connects, queries }, { connects: 2, queries: 4 })
})

it('retries two P1017 reads after the same reconnect completes', async () => {
  const reconnectStarted = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const closed = Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' })
  const attempts = []
  let connects = 0
  let connected = false
  const { prisma } = load('prismaClient.ts', { '@prisma/client': {
    PrismaClient: class {
      user = { findUnique: async id => {
        attempts.push(id)
        if (!connected) throw closed
        return { id }
      } }
      async $disconnect() {}
      async $connect() {
        connects++
        reconnectStarted.resolve()
        await resume.promise
        connected = true
      }
    },
  } })
  const first = prisma.user.findUnique(1)
  // The read must start a reconnect instead of rejecting with P1017.
  const started = await Promise.race([reconnectStarted.promise.then(() => true), first.then(() => false, () => false)])
  assert.equal(started, true)
  const second = prisma.user.findUnique(2)
  const reads = Promise.all([first, second])
  try {
    await turn()
    assert.deepEqual(attempts, [1, 2])
    assert.equal(connects, 1)
  } finally {
    resume.resolve()
    await reads
  }
  assert.deepEqual(await reads, [{ id: 1 }, { id: 2 }])
  assert.deepEqual(attempts, [1, 2, 1, 2])
})

for (const [label, error] of [
  ['P1017', Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' })],
  ['engine disconnection', new Error('Engine is not running')],
]) {
  it(`reconnects after a write sees ${label} without replaying the write`, async () => {
    let committed = 0
    let connects = 0
    const { prisma } = load('prismaClient.ts', { '@prisma/client': {
      PrismaClient: class {
        user = {
          create: async () => {
            committed++
            if (committed === 1) throw error
            return { id: committed }
          },
          count: async () => committed,
        }
        async $disconnect() {}
        async $connect() { connects++ }
      },
    } })
    // The write may have committed before losing its response.
    await assert.rejects(prisma.user.create({}), actual => actual === error)
    assert.equal(connects, 1)
    assert.equal(await prisma.user.count(), 1)
  })
}
