// "Undo repost" (hide:recaw:) when the action fails, and when it lands.
//
// POST /api/actions deletes the sender's RECAW row and lowers the counts
// before the action is submitted.
//  - If the hide then fails on chain, the repost is still live on chain and
//    on every other node. markTxQueueFailed must put it back.
//  - If the hide lands, handleHideAction finds no row left to delete on this
//    node. It must still remove the REPOST notification the repost made.
//
// Both run against in-memory fakes of the Prisma calls they make, so no
// database is touched.

import { expect } from 'chai'
import SmlTxt from 'smltxt'
import { markTxQueueFailed } from '../../src/utils/txQueueFailure'
import {
  saveRecawUndoSnapshot,
  readRecawUndoSnapshot,
  recawUndoSnapshotKey,
} from '../../src/utils/recawUndoSnapshot'

const sml = SmlTxt.fromPkg()
const compress = (s: string) => '0x' + Buffer.from(sml.compress(s)).toString('hex')

const SENDER = 7
const AUTHOR = 9          // author of the reposted caw
const ORIGINAL_ID = 500   // local id of the reposted caw
const ORIGINAL_CAWONCE = 4
const HIDE_CAWONCE = 60   // cawonce of the hide:recaw: action itself
const HIDE_TEXT = `hide:recaw:${AUTHOR}:${ORIGINAL_CAWONCE}`

const recawRow = () => ({
  id: 800,
  userId: SENDER,
  content: '',
  action: 'RECAW',
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  originalCawId: ORIGINAL_ID,
  cawonce: 41,
  commentCount: 0,
  recawCount: 0,
  likeCount: 0,
  hasImage: false,
  hasVideo: false,
  sourceLanguage: null,
  imageData: null,
  status: 'SUCCESS',
  reason: null,
  videoData: null,
  viewCount: 0,
  bookmarkCount: 0,
})

function fakeDb(opts: {
  snapshot?: boolean
  landed?: boolean               // an Action row exists at the hide's cawonce
  queuedTexts?: string[]         // plaintexts of other non-terminal TxQueue rows
  repostedAgain?: boolean        // the sender already has a new RECAW of the post
} = {}) {
  const state = {
    caws: [] as any[],
    chainData: new Map<string, any>(),
    originalRecawCount: 3,
    userRecawCount: 5,
    notifications: [{ id: 70, actorId: SENDER, userId: AUTHOR, type: 'REPOST', cawId: ORIGINAL_ID, groupId: 90 }],
    groups: new Map<number, any>([[90, { id: 90, count: 1, latestNotificationId: 70 }]]),
  }
  if (opts.repostedAgain) state.caws.push({ ...recawRow(), id: 801, cawonce: 61, status: 'PENDING' })
  const queued = (opts.queuedTexts ?? []).map((t, i) => ({ id: 10 + i, payload: { data: { text: compress(t) } } }))

  const db: any = {
    async $transaction(cb: any) { return cb(db) },
    chainData: {
      async upsert({ where, create, update }: any) {
        state.chainData.set(where.key, { key: where.key, value: (state.chainData.has(where.key) ? update : create).value })
      },
      async findUnique({ where }: any) { return state.chainData.get(where.key) ?? null },
      async deleteMany({ where }: any) {
        const had = state.chainData.delete(where.key)
        return { count: had ? 1 : 0 }
      },
    },
    txQueue: {
      async findUnique() { return { batchId: null } },
      async update() {},
      async findMany({ where }: any) { return queued.filter(r => where.id?.not == null || r.id !== where.id.not) },
    },
    action: {
      async findFirst({ where }: any) {
        return opts.landed && where.senderId === SENDER && where.cawonce === HIDE_CAWONCE ? { id: 1 } : null
      },
    },
    caw: {
      async findFirst({ where }: any) {
        if (where.OR) {
          return state.caws.find(c => where.OR.some((w: any) =>
            (w.id != null && c.id === w.id) || (w.userId === c.userId && w.cawonce === c.cawonce))) ?? null
        }
        if (where.userId === AUTHOR && where.cawonce === ORIGINAL_CAWONCE) return { id: ORIGINAL_ID }
        return state.caws.find(c =>
          c.userId === where.userId && c.originalCawId === where.originalCawId && c.action === where.action) ?? null
      },
      async create({ data }: any) { state.caws.push({ ...data }); return data },
      async update({ where, data }: any) {
        if (where.id === ORIGINAL_ID && data.recawCount?.increment) state.originalRecawCount += data.recawCount.increment
      },
      async deleteMany({ where }: any) {
        const before = state.caws.length
        state.caws = state.caws.filter(c =>
          !(c.userId === where.userId && c.originalCawId === where.originalCawId && c.action === where.action))
        return { count: before - state.caws.length }
      },
    },
    user: {
      async update({ where, data }: any) {
        if (where.tokenId === SENDER && data.recawCount?.increment) state.userRecawCount += data.recawCount.increment
      },
    },
    notification: {
      async findMany({ where }: any) {
        return state.notifications.filter(n =>
          n.actorId === where.actorId && n.userId === where.userId && n.type === where.type && n.cawId === where.cawId)
      },
      async deleteMany({ where }: any) {
        state.notifications = state.notifications.filter(n => !where.id.in.includes(n.id))
      },
      async findFirst() { return null },
      async create() { return { id: 1 } },
    },
    notificationGroup: {
      async findUnique({ where }: any) { return state.groups.get(where.id) ?? null },
      async delete({ where }: any) { state.groups.delete(where.id) },
      async update() {},
      async upsert() { return { id: 1 } },
      async create() { return { id: 1 } },
    },
  }
  return { db, state }
}

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const realLog = console.log, realWarn = console.warn, realError = console.error
  console.log = console.warn = console.error = () => {}
  try { return await fn() } finally { console.log = realLog; console.warn = realWarn; console.error = realError }
}

async function failUndo(db: any, reason = 'execution reverted') {
  await quiet(() => markTxQueueFailed(db, 1, reason, SENDER, {
    actionType: 7, senderId: SENDER, cawonce: HIDE_CAWONCE, text: compress(HIDE_TEXT),
  }))
}

describe('undo repost (hide:recaw:)', () => {
  describe('snapshot helpers', () => {
    it('round-trip the deleted row, dates included', async () => {
      const { db } = fakeDb()
      await saveRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE, [recawRow()])
      const back = await readRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE)
      expect(back).to.deep.equal([recawRow()])
    })
  })

  describe('failed on chain', () => {
    it('puts the repost back and restores both counts', async () => {
      const { db, state } = fakeDb()
      await saveRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE, [recawRow()])
      await failUndo(db)
      expect(state.caws.map(c => c.id)).to.deep.equal([800])
      expect(state.originalRecawCount).to.equal(4)
      expect(state.userRecawCount).to.equal(6)
      expect(state.chainData.has(recawUndoSnapshotKey(SENDER, HIDE_CAWONCE))).to.equal(false)
    })

    it('leaves it deleted on "Cawonce already used" (the hide most likely landed)', async () => {
      const { db, state } = fakeDb()
      await saveRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE, [recawRow()])
      await failUndo(db, 'Cawonce already used')
      expect(state.caws).to.have.length(0)
      expect(state.originalRecawCount).to.equal(3)
    })

    it('leaves it deleted when the hide is confirmed on chain after all', async () => {
      const { db, state } = fakeDb({ landed: true })
      await saveRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE, [recawRow()])
      await failUndo(db)
      expect(state.caws).to.have.length(0)
      expect(state.chainData.size).to.equal(0)
    })

    it('leaves it deleted while another undo of the same repost is in flight', async () => {
      const { db, state } = fakeDb({ queuedTexts: [HIDE_TEXT] })
      await saveRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE, [recawRow()])
      await failUndo(db)
      expect(state.caws).to.have.length(0)
    })

    it('does not add a second repost when the sender has reposted again', async () => {
      const { db, state } = fakeDb({ repostedAgain: true })
      await saveRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE, [recawRow()])
      await failUndo(db)
      expect(state.caws.map(c => c.id)).to.deep.equal([801])
      expect(state.originalRecawCount).to.equal(3)
    })
  })

  describe('landed on chain', () => {
    it('removes the REPOST notification even though the row was already deleted here', async () => {
      process.env.CLIENT_ID = process.env.CLIENT_ID ?? '1'
      const { handleOtherAction } = await import('../../src/services/ActionProcessor/actionHandlers')
      const { db, state } = fakeDb()
      await saveRecawUndoSnapshot(db, SENDER, HIDE_CAWONCE, [recawRow()])
      await quiet(() => handleOtherAction(db, { id: 1 }, { text: HIDE_TEXT, cawonce: HIDE_CAWONCE, senderId: SENDER }, SENDER))
      expect(state.notifications).to.have.length(0)
      expect(state.groups.size).to.equal(0)
      expect(state.chainData.size).to.equal(0)
      expect(state.originalRecawCount).to.equal(3) // nothing deleted here, nothing decremented
    })
  })
})
