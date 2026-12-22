// A failed "delete post" (hide:caw:) must not leave the post hidden locally.
//
// POST /api/actions hides the caw and lowers cawCount before the action is
// submitted. If the hide then fails on chain, the post is still live on chain
// and on every other node, but markTxQueueFailed's cleanup handled tip / vote
// / pin and never put the post back.
//
// The cleanup runs against an in-memory fake of the Prisma calls it makes,
// so no database is touched.

import { expect } from 'chai'
import SmlTxt from 'smltxt'
import { markTxQueueFailed } from '../../src/utils/txQueueFailure'

const sml = SmlTxt.fromPkg()
const compress = (s: string) => '0x' + Buffer.from(sml.compress(s)).toString('hex')

const SENDER = 7
const CAWONCE = 3

function makeDb(opts: {
  status?: string
  moderation?: string[]           // moderator action types on the caw, oldest first
  confirmedTexts?: string[]       // plaintexts of confirmed OTHER actions by the sender
  queuedTexts?: string[]          // plaintexts of other non-terminal TxQueue rows
  isReply?: boolean
  landedOwnCawonce?: boolean       // an Action row exists at the failed hide's own cawonce
} = {}) {
  const db = {
    caw: { id: 100, userId: SENDER, cawonce: CAWONCE, action: 'CAW', status: opts.status ?? 'HIDDEN', createdAt: new Date(1_700_000_000_000) },
    cawCount: 4,
    failedRow: { id: 1, status: 'processing' },
    locked: [] as number[],
    actionScans: [] as any[],
  }
  const queued = (opts.queuedTexts ?? []).map((t, i) => ({ id: 10 + i, payload: { data: { text: compress(t) } } }))
  const prisma: any = {
    async $transaction(cb: any) { return cb(prisma) },
    async $executeRawUnsafe() { return 0 },
    async $queryRaw(strings: TemplateStringsArray, ...values: any[]) {
      if (strings.join('?').includes('FOR UPDATE')) db.locked.push(values[0])
      return []
    },
    txQueue: {
      async findUnique() { return { batchId: null } },
      async update({ data }: any) { Object.assign(db.failedRow, data) },
      async findMany({ where }: any) {
        return queued.filter(r => where.id?.not == null || r.id !== where.id.not)
      },
    },
    caw: {
      async findUnique({ where }: any) {
        const k = where.userId_cawonce
        return k.userId === SENDER && k.cawonce === CAWONCE ? { ...db.caw } : null
      },
      async updateMany({ where, data }: any) {
        if (where.id === db.caw.id && where.status === db.caw.status) { db.caw.status = data.status; return { count: 1 } }
        return { count: 0 }
      },
    },
    reply: { async findFirst() { return opts.isReply ? { id: 1 } : null } },
    user: {
      async update({ where, data }: any) {
        if (where.tokenId === SENDER && data.cawCount?.increment) db.cawCount += data.cawCount.increment
      },
    },
    moderatorAction: {
      async findFirst() {
        const m = opts.moderation ?? []
        return m.length ? { type: m[m.length - 1] } : null
      },
    },
    action: {
      async findFirst({ where }: any) { return opts.landedOwnCawonce && where.senderId === SENDER && where.cawonce === 50 ? { id: 9 } : null },
      async findMany(args: any) {
        db.actionScans.push(args)
        return (opts.confirmedTexts ?? []).map(t => ({ data: { text: compress(t) } }))
      },
    },
    notification: { async findFirst() { return null }, async create() { return { id: 1 } } },
    notificationGroup: { async upsert() { return { id: 1 } }, async findFirst() { return null }, async create() { return { id: 1 } }, async update() { return {} } },
  }
  return { db, prisma }
}

async function failHide(prisma: any, reason = 'execution reverted') {
  const realLog = console.log, realWarn = console.warn, realError = console.error
  console.log = console.warn = console.error = () => {}
  try {
    await markTxQueueFailed(prisma, 1, reason, SENDER, {
      actionType: 7, senderId: SENDER, cawonce: 50, text: compress(`hide:caw:${CAWONCE}`),
    })
  } finally {
    console.log = realLog; console.warn = realWarn; console.error = realError
  }
}

describe('markTxQueueFailed / failed post deletion', () => {
  it('puts the post back and restores cawCount when the hide fails', async () => {
    const { db, prisma } = makeDb()
    await failHide(prisma)
    expect(db.failedRow.status).to.equal('failed')
    expect(db.caw.status).to.equal('SUCCESS')
    expect(db.cawCount).to.equal(5)
  })

  it('leaves a reply hidden-count alone (replies never counted)', async () => {
    const { db, prisma } = makeDb({ isReply: true })
    await failHide(prisma)
    expect(db.caw.status).to.equal('SUCCESS')
    expect(db.cawCount).to.equal(4)
  })

  it('keeps it hidden when a moderator hid it', async () => {
    const { db, prisma } = makeDb({ moderation: ['hide_caw'] })
    await failHide(prisma)
    expect(db.caw.status).to.equal('HIDDEN')
    expect(db.cawCount).to.equal(4)
  })

  it('undoes it when the moderator later unhid it', async () => {
    const { db, prisma } = makeDb({ moderation: ['hide_caw', 'unhide_caw'] })
    await failHide(prisma)
    expect(db.caw.status).to.equal('SUCCESS')
  })

  it('keeps it hidden when a hide for it is already confirmed on chain', async () => {
    const { db, prisma } = makeDb({ confirmedTexts: ['vote:1:2', `hide:caw:${CAWONCE}`] })
    await failHide(prisma)
    expect(db.caw.status).to.equal('HIDDEN')
  })

  it('keeps it hidden while another hide for it is still queued', async () => {
    const { db, prisma } = makeDb({ queuedTexts: [`hide:caw:${CAWONCE}`] })
    await failHide(prisma)
    expect(db.caw.status).to.equal('HIDDEN')
  })

  it('keeps it hidden when the failure says the cawonce is already used', async () => {
    const { db, prisma } = makeDb()
    await failHide(prisma, 'Cawonce already used')
    expect(db.caw.status).to.equal('HIDDEN')
  })

  it('keeps it hidden when this very hide landed after all (Action at its own cawonce)', async () => {
    const { db, prisma } = makeDb({ landedOwnCawonce: true })
    await failHide(prisma)
    expect(db.caw.status).to.equal('HIDDEN')
  })

  it('locks the caw row and bounds the confirmed-hide scan', async () => {
    const { db, prisma } = makeDb()
    await failHide(prisma)
    expect(db.locked).to.deep.equal([100])
    expect(db.actionScans).to.have.length(1)
    expect(db.actionScans[0].take).to.equal(200)
    expect(db.actionScans[0].where.createdAt.gte).to.deep.equal(db.caw.createdAt)
  })

  it('ignores a confirmed hide of a different post', async () => {
    const { db, prisma } = makeDb({ confirmedTexts: [`hide:caw:${CAWONCE + 1}`] })
    await failHide(prisma)
    expect(db.caw.status).to.equal('SUCCESS')
  })
})
