import { expect } from 'chai'
import {
  MAX_INT4,
  MAX_UINT64,
  isValidUint64AmountString,
  validateScheduledSignedAction,
  quarantineInvalidAmountEntries,
} from '../../../src/utils/scheduledActionValidation'
import { processScheduledPost } from '../../../src/services/ScheduledPostProcessor'
import scheduledRouter from '../../../src/api/routes/scheduled'
import { prisma } from '../../../src/prismaClient'

function makeValidSignedAction(overrides: Partial<any> = {}) {
  return {
    data: {
      actionType: 0,
      senderId: 42,
      receiverId: 0,
      receiverCawonce: 0,
      networkId: 1,
      cawonce: 7,
      recipients: [],
      text: '0x',
      amounts: ['1000'],
      ...overrides,
    },
    domain: { name: 'CAW' },
    types: { ActionData: [] },
    signature: '0x' + '11'.repeat(65),
  }
}

/**
 * Invokes the final POST '/' route handler on `scheduledRouter` directly (bypassing
 * requireAuth middleware so we can unit-test the route's own validation/status codes).
 */
async function invokeScheduledPostHandler(userId: number, body: any): Promise<{ status: number; json: any }> {
  const layer = (scheduledRouter as any).stack.find(
    (l: any) => l.route?.path === '/' && l.route?.methods?.post,
  )
  if (!layer) throw new Error('POST / layer not found on scheduledRouter')
  const handlers = layer.route.stack.map((s: any) => s.handle)
  const routeHandler = handlers[handlers.length - 1]

  let statusCode = 200
  let jsonBody: any
  const req: any = {
    body,
    header: (name: string) => (name.toLowerCase() === 'x-user-id' ? String(userId) : undefined),
  }
  const res: any = {
    status(code: number) {
      statusCode = code
      return this
    },
    json(payload: any) {
      jsonBody = payload
      return this
    },
  }
  await routeHandler(req, res)
  return { status: statusCode, json: jsonBody }
}

describe('ScheduledPostProcessor security & uint64 amounts validation (SPP-01 / SPP-02)', () => {
  describe('isValidUint64AmountString & validateScheduledSignedAction', () => {
    it('accepts valid uint64 base-10 strings including 0 and MAX_UINT64', () => {
      expect(isValidUint64AmountString('0')).to.equal(true)
      expect(isValidUint64AmountString('1000')).to.equal(true)
      expect(isValidUint64AmountString(MAX_UINT64.toString())).to.equal(true)
    })

    it('rejects BigInt conversion errors (decimals, scientific notation, Infinity, NaN, empty, non-string)', () => {
      for (const bad of ['1.5', '1e20', 'Infinity', '-Infinity', 'NaN', '', ' 10', '10 ', '0x10', 100, null, undefined]) {
        expect(isValidUint64AmountString(bad), `expected reject for ${JSON.stringify(bad)}`).to.equal(false)
      }
    })

    it('rejects out-of-range uint64 integers (negative and >= 2^64)', () => {
      expect(isValidUint64AmountString('-1')).to.equal(false)
      expect(isValidUint64AmountString('18446744073709551616')).to.equal(false) // 2^64
      expect(isValidUint64AmountString('999999999999999999999999999')).to.equal(false)
    })

    it('accepts FrontEnd canonical payloads (single tip and empty amounts array)', () => {
      const res1 = validateScheduledSignedAction(makeValidSignedAction({ amounts: ['1000'] }), 42)
      expect(res1).to.deep.equal({ ok: true, senderId: 42, cawonce: 7 })

      const res2 = validateScheduledSignedAction(makeValidSignedAction({ amounts: [] }), 42)
      expect(res2).to.deep.equal({ ok: true, senderId: 42, cawonce: 7 })
    })

    it('returns sender_mismatch when data.senderId !== expectedUserId', () => {
      const res = validateScheduledSignedAction(makeValidSignedAction({ senderId: 1 }), 2)
      expect(res.ok).to.equal(false)
      if (!res.ok) {
        expect(res.kind).to.equal('sender_mismatch')
      }
    })

    it('returns invalid_payload for out-of-range INT4 senderId/cawonce and malformed amounts', () => {
      const badSender = validateScheduledSignedAction(makeValidSignedAction({ senderId: MAX_INT4 + 1 }), MAX_INT4 + 1)
      expect(badSender.ok).to.equal(false)
      if (!badSender.ok) expect(badSender.kind).to.equal('invalid_payload')

      const badCawonce = validateScheduledSignedAction(makeValidSignedAction({ cawonce: -1 }), 42)
      expect(badCawonce.ok).to.equal(false)
      if (!badCawonce.ok) expect(badCawonce.kind).to.equal('invalid_payload')

      const badDecimal = validateScheduledSignedAction(makeValidSignedAction({ amounts: ['1.5'] }), 42)
      expect(badDecimal.ok).to.equal(false)
      if (!badDecimal.ok) expect(badDecimal.kind).to.equal('invalid_payload')

      const badOverflow = validateScheduledSignedAction(makeValidSignedAction({ amounts: ['18446744073709551616'] }), 42)
      expect(badOverflow.ok).to.equal(false)
      if (!badOverflow.ok) expect(badOverflow.kind).to.equal('invalid_payload')

      const missingAmounts = validateScheduledSignedAction(makeValidSignedAction({ amounts: undefined }), 42)
      expect(missingAmounts.ok).to.equal(false)
      if (!missingAmounts.ok) expect(missingAmounts.kind).to.equal('invalid_payload')
    })

    it('rejects out-of-range packActions integer fields (recipients, receiverId, networkId, actionType)', () => {
      const cases = [
        { recipients: [-1] },
        { receiverId: -1 },
        { networkId: 4_294_967_296 },
        { actionType: 256 },
        { receiverCawonce: -1 },
      ]
      for (const override of cases) {
        const res = validateScheduledSignedAction(makeValidSignedAction(override), 42)
        expect(res.ok, `expected reject for ${JSON.stringify(override)}`).to.equal(false)
        if (!res.ok) expect(res.kind).to.equal('invalid_payload')
      }
    })
  })

  describe('POST /api/scheduled route boundary (single and thread chunks)', () => {
    const futureIso = () => new Date(Date.now() + 3600_000).toISOString()

    it('returns 403 on single-post senderId mismatch and 400 on invalid amounts', async () => {
      const r403 = await invokeScheduledPostHandler(2, {
        content: 'spoof',
        scheduledAt: futureIso(),
        signedAction: makeValidSignedAction({ senderId: 1 }),
      })
      expect(r403.status).to.equal(403)

      for (const badAmt of ['1.5', '-1', '18446744073709551616']) {
        const r400 = await invokeScheduledPostHandler(42, {
          content: 'poison',
          scheduledAt: futureIso(),
          signedAction: makeValidSignedAction({ senderId: 42, amounts: [badAmt] }),
        })
        expect(r400.status, `expected 400 for amount ${badAmt}`).to.equal(400)
      }
    })

    it('returns 403 on thread chunk senderId mismatch and 400 on invalid chunk amounts', async () => {
      const r403 = await invokeScheduledPostHandler(2, {
        scheduledAt: futureIso(),
        chunks: [
          { content: 'ok chunk', signedAction: makeValidSignedAction({ senderId: 2, cawonce: 1 }) },
          { content: 'spoofed chunk', signedAction: makeValidSignedAction({ senderId: 1, cawonce: 2 }) },
        ],
      })
      expect(r403.status).to.equal(403)

      const r400 = await invokeScheduledPostHandler(42, {
        scheduledAt: futureIso(),
        chunks: [
          { content: 'ok chunk', signedAction: makeValidSignedAction({ senderId: 42, cawonce: 1 }) },
          { content: 'poison chunk', signedAction: makeValidSignedAction({ senderId: 42, cawonce: 2, amounts: ['1.5'] }) },
        ],
      })
      expect(r400.status).to.equal(400)
    })
  })

  describe('processScheduledPost worker guard & atomic SUCCESS protection', () => {
    let origTransaction: any
    let origScheduledUpdate: any
    let origUserFindUnique: any
    let origTxQueueCreate: any

    beforeEach(() => {
      origTransaction = prisma.$transaction
      origScheduledUpdate = prisma.scheduledCaw.update
      origUserFindUnique = prisma.user.findUnique
      origTxQueueCreate = prisma.txQueue.create
    })

    afterEach(() => {
      ;(prisma as any).$transaction = origTransaction
      ;(prisma.scheduledCaw as any).update = origScheduledUpdate
      ;(prisma.user as any).findUnique = origUserFindUnique
      ;(prisma.txQueue as any).create = origTxQueueCreate
    })

    it('atomically preserves existing SUCCESS Caw (P2002 race), skips TxQueue, and marks ScheduledCaw failed', async () => {
      const confirmedCaw = { id: 500, userId: 42, cawonce: 7, status: 'SUCCESS', originalCawId: 99 }
      let txQueueCreates = 0
      let scheduledStatus = 'processing'

      const fakeTx: any = {
        caw: {
          updateMany: async ({ where }: any) => {
            // Mirrors DB: status != 'SUCCESS' does not match confirmedCaw
            if (where.status?.not === 'SUCCESS' && confirmedCaw.status === 'SUCCESS') {
              return { count: 0 }
            }
            return { count: 1 }
          },
          create: async () => {
            const err: any = new Error('Unique constraint failed on (userId, cawonce)')
            err.code = 'P2002'
            throw err
          },
        },
        user: { update: async () => ({}) },
        reply: { upsert: async () => ({}) },
      }

      ;(prisma as any).$transaction = async (fn: any) => fn(fakeTx)
      ;(prisma.user as any).findUnique = async () => ({ id: 42, tokenId: 42, username: 'alice' })
      ;(prisma.txQueue as any).create = async () => {
        txQueueCreates++
        return { id: 1 }
      }
      ;(prisma.scheduledCaw as any).update = async ({ data }: any) => {
        scheduledStatus = data.status
        return { id: 101, status: scheduledStatus }
      }

      const ok = await processScheduledPost({
        id: 101,
        userId: 42,
        content: 'duplicate cawonce',
        imageData: null,
        hasImage: false,
        signedAction: makeValidSignedAction({ senderId: 42, cawonce: 7 }),
      })

      expect(ok).to.equal(false)
      expect(confirmedCaw.status).to.equal('SUCCESS')
      expect(confirmedCaw.originalCawId).to.equal(99)
      expect(txQueueCreates).to.equal(0)
      expect(scheduledStatus).to.equal('failed')
    })

    it('rejects senderId mismatch and invalid amounts before touching Caw or TxQueue', async () => {
      let txCalls = 0
      let txQueueCreates = 0
      const failedIds: number[] = []

      ;(prisma as any).$transaction = async () => {
        txCalls++
        throw new Error('should not enter transaction')
      }
      ;(prisma.txQueue as any).create = async () => {
        txQueueCreates++
        return { id: 1 }
      }
      ;(prisma.scheduledCaw as any).update = async ({ where, data }: any) => {
        if (data.status === 'failed') failedIds.push(where.id)
        return { id: where.id, status: data.status }
      }

      const badCases = [
        { id: 201, userId: 2, signedAction: makeValidSignedAction({ senderId: 1, cawonce: 5 }) },
        { id: 202, userId: 42, signedAction: makeValidSignedAction({ senderId: 42, amounts: ['1.5'] }) },
        { id: 203, userId: 42, signedAction: makeValidSignedAction({ senderId: 42, amounts: ['-1'] }) },
        { id: 204, userId: 42, signedAction: makeValidSignedAction({ senderId: 42, amounts: ['18446744073709551616'] }) },
      ]

      for (const c of badCases) {
        const ok = await processScheduledPost({
          ...c,
          content: 'bad',
          imageData: null,
          hasImage: false,
        })
        expect(ok).to.equal(false)
      }

      expect(txCalls).to.equal(0)
      expect(txQueueCreates).to.equal(0)
      expect(failedIds).to.deep.equal([201, 202, 203, 204])
    })
  })

  describe('ValidatorService pre-existing poisoned TxQueue isolation', () => {
    it('quarantines invalid-amount entries via markTxQueueFailed while preserving healthy and legacy undefined-amounts entries', async () => {
      const entries = [
        { id: 1, payload: { data: { senderId: 10, cawonce: 1, amounts: ['1000'] } } },
        { id: 2, payload: { data: { senderId: 11, cawonce: 2, amounts: ['1.5'] } } },
        { id: 3, payload: { data: { senderId: 12, cawonce: 3, amounts: ['1e3'] } } },
        { id: 4, payload: { data: { senderId: 13, cawonce: 4, amounts: ['-1'] } } },
        { id: 5, payload: { data: { senderId: 14, cawonce: 5, amounts: ['18446744073709551616'] } } },
        { id: 6, payload: { data: { senderId: 15, cawonce: 6, amounts: [] } } },
        { id: 7, payload: { data: { senderId: 16, cawonce: 7, amounts: undefined } } },
      ]

      const quarantined: Array<{ id: number; reason: string; senderId: number }> = []
      const { cleanEntries, quarantinedIds } = await quarantineInvalidAmountEntries(
        entries,
        async (entry, reason, action) => {
          quarantined.push({ id: entry.id, reason, senderId: action.senderId })
        },
      )

      expect(quarantinedIds).to.deep.equal([2, 3, 4, 5])
      expect(cleanEntries.map(e => e.id)).to.deep.equal([1, 6, 7])
      expect(quarantined.map(q => q.id)).to.deep.equal([2, 3, 4, 5])
      expect(quarantined[0].reason).to.include('1.5')
      expect(quarantined[1].reason).to.include('1e3')
      expect(quarantined[2].reason).to.include('-1')
      expect(quarantined[3].reason).to.include('uint64')
    })

    it('quarantines poisoned ERC-1271 (passkey) candidates independently without dropping healthy ERC-1271 entries', async () => {
      const erc1271Candidates = [
        { id: 101, signerKind: 'erc1271', payload: { data: { senderId: 20, cawonce: 1, amounts: ['500'] } } },
        { id: 102, signerKind: 'erc1271', payload: { data: { senderId: 21, cawonce: 2, amounts: ['1.5'] } } },
        { id: 103, signerKind: 'erc1271', payload: { data: { senderId: 22, cawonce: 3, amounts: ['18446744073709551616'] } } },
      ]

      const quarantined: Array<{ id: number; reason: string }> = []
      const { cleanEntries, quarantinedIds } = await quarantineInvalidAmountEntries(
        erc1271Candidates,
        async (entry, reason) => {
          quarantined.push({ id: entry.id, reason })
        },
      )

      expect(quarantinedIds).to.deep.equal([102, 103])
      expect(cleanEntries.map(e => e.id)).to.deep.equal([101])
      expect(quarantined[0].reason).to.include('1.5')
      expect(quarantined[1].reason).to.include('uint64')
    })
  })
})
