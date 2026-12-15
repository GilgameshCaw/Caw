import { expect } from 'chai'
import { prisma } from '../../../src/prismaClient'

describe('DM markRead authorization, validation, and row-lock (DMS-03)', () => {
  let validateMarkReadBody: typeof import('../../../src/api/routes/dm').validateMarkReadBody
  let dmService: typeof import('../../../src/services/DmService').default
  let origNetworkId: string | undefined

  before(async () => {
    origNetworkId = process.env.NETWORK_ID
    if (!process.env.NETWORK_ID) process.env.NETWORK_ID = '1'
    const [dmRouteMod, dmServiceMod] = await Promise.all([
      import('../../../src/api/routes/dm'),
      import('../../../src/services/DmService'),
    ])
    validateMarkReadBody = dmRouteMod.validateMarkReadBody
    dmService = dmServiceMod.default
  })

  after(() => {
    if (origNetworkId === undefined) delete process.env.NETWORK_ID
    else process.env.NETWORK_ID = origNetworkId
  })

  describe('validateMarkReadBody', () => {
    it('accepts valid arrays of 1 to 100 messageIds with positive integer userId', () => {
      const single = validateMarkReadBody({ messageIds: ['msg-1'], userId: 7 })
      expect(single).to.deep.equal({ ok: true, messageIds: ['msg-1'], userId: 7 })

      const hundred = Array.from({ length: 100 }, (_, i) => `msg-${i}`)
      const maxOk = validateMarkReadBody({ messageIds: hundred, userId: '42' })
      expect(maxOk).to.deep.equal({ ok: true, messageIds: hundred, userId: 42 })
    })

    it('rejects non-array messageIds, empty array, >100 items, invalid elements, and bad userId', () => {
      const overCap = Array.from({ length: 101 }, (_, i) => `msg-${i}`)
      const tooLongId = 'a'.repeat(129)

      const invalidBodies: unknown[] = [
        null,
        [],
        { messageIds: 'abc', userId: 1 },
        { messageIds: [], userId: 1 },
        { messageIds: overCap, userId: 1 },
        { messageIds: ['msg-1', ''], userId: 1 },
        { messageIds: ['msg-1', '   '], userId: 1 },
        { messageIds: ['msg-1', 123], userId: 1 },
        { messageIds: [tooLongId], userId: 1 },
        { messageIds: ['msg-1'], userId: 0 },
        { messageIds: ['msg-1'], userId: -1 },
        { messageIds: ['msg-1'], userId: Number.NaN },
        { messageIds: ['msg-1'], userId: 1.5 },
        { messageIds: ['msg-1'], userId: '' },
        { messageIds: ['msg-1'], userId: null },
      ]

      for (const body of invalidBodies) {
        const res = validateMarkReadBody(body)
        expect(res.ok, `expected reject for ${JSON.stringify(body)}`).to.equal(false)
      }
    })
  })

  describe('dmService.markRead', () => {
    let origTransaction: typeof prisma.$transaction

    beforeEach(() => {
      origTransaction = prisma.$transaction
    })

    afterEach(() => {
      ;(prisma as any).$transaction = origTransaction
    })

    it('skips receipts and returns empty conversationIds for non-member or non-existent messages', async () => {
      let createManyCalls = 0
      let updateManyCalls = 0

      const fakeTx: any = {
        message: {
          findMany: async () => [
            // m-other belongs to a conversation the caller is NOT in; m-missing does not exist
            { id: 'm-other', conversationId: 'dm:3:4' },
          ],
        },
        messageReceipt: {
          createMany: async () => {
            createManyCalls++
            return { count: 0 }
          },
        },
        conversationParticipant: {
          findMany: async () => [], // caller is not an active participant in dm:3:4
          updateMany: async () => {
            updateManyCalls++
            return { count: 0 }
          },
        },
      }
      ;(prisma as any).$transaction = async (fn: any) => fn(fakeTx)

      const res = await dmService.markRead(['m-other', 'm-missing'], 1)
      expect(res).to.deep.equal({ conversationIds: [] })
      expect(createManyCalls).to.equal(0)
      expect(updateManyCalls).to.equal(0)
    })

    it('checks active participants (leftAt: null), records receipts only for allowed messages, and scopes updateMany with leftAt: null', async () => {
      let capturedFindManyArgs: any
      let capturedReceiptArgs: any
      let capturedParticipantUpdateArgs: any

      const fakeTx: any = {
        message: {
          findMany: async () => [
            { id: 'm1', conversationId: 'dm:1:2' },
            { id: 'm2', conversationId: 'dm:3:4' },
          ],
        },
        messageReceipt: {
          createMany: async (args: any) => {
            capturedReceiptArgs = args
            return { count: args.data.length }
          },
        },
        conversationParticipant: {
          findMany: async (args: any) => {
            capturedFindManyArgs = args
            return [{ conversationId: 'dm:1:2' }]
          },
          updateMany: async (args: any) => {
            capturedParticipantUpdateArgs = args
            return { count: 1 }
          },
        },
      }
      ;(prisma as any).$transaction = async (fn: any) => fn(fakeTx)

      const res = await dmService.markRead(['m1', 'm2', 'm1'], 1)

      expect(res).to.deep.equal({ conversationIds: ['dm:1:2'] })
      expect(capturedFindManyArgs.where).to.deep.equal({
        conversationId: { in: ['dm:1:2', 'dm:3:4'] },
        userId: 1,
        leftAt: null,
      })

      expect(capturedReceiptArgs.skipDuplicates).to.equal(true)
      expect(capturedReceiptArgs.data.map((d: any) => d.messageId)).to.deep.equal(['m1'])
      expect(capturedReceiptArgs.data[0].userId).to.equal(1)

      expect(capturedParticipantUpdateArgs.where).to.deep.equal({
        conversationId: { in: ['dm:1:2'] },
        userId: 1,
        leftAt: null,
      })
      expect(capturedParticipantUpdateArgs.data.unreadCount).to.equal(0)
    })
  })
})
