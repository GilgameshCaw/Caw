/**
 * recordOwnerSet / ownerHasSigned.
 *
 * No database: the Prisma calls are replaced on the model delegates (an
 * in-memory TokenOwnerSince table and an action.findFirst stub), and the test
 * checks what was stored and what was asked for.
 */
import { describe, it, before, after, beforeEach } from 'mocha'
import { expect } from 'chai'

describe('ownerSigned', function () {
  this.timeout(30000)

  let recordOwnerSet: (t: number, o: string, b: number, l: number, opts?: { expectedGen?: number; genKey?: string }) => Promise<void>
  let ownerHasSigned: (t: number) => Promise<boolean>
  let table: Map<number, any>
  let chainData: Map<string, any>
  let upserts: number
  let actionCalls: any[]
  // L2 blocks of the token's actions; action.findFirst answers by the block
  // condition in the query.
  let actionBlocks: bigint[]
  let restore: () => void = () => {}

  before(async () => {
    const { prisma } = await import('../../src/prismaClient')
    const mod = await import('../../src/utils/ownerSigned')
    recordOwnerSet = mod.recordOwnerSet
    ownerHasSigned = mod.ownerHasSigned
    const restores: Array<() => void> = []
    const stub = (modelName: string, method: string, fn: (args: any) => any) => {
      const model: any = (prisma as any)[modelName]
      const had = Object.prototype.hasOwnProperty.call(model, method)
      const prev = model[method]
      model[method] = fn
      restores.push(() => { if (had) model[method] = prev; else delete model[method] })
    }
    stub('tokenOwnerSince', 'findUnique', async (a: any) => table.get(a.where.tokenId) ?? null)
    const prevExecRaw = (prisma as any).$executeRaw
    ;(prisma as any).$executeRaw = async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?')
      const hasFence = sql.includes('WHERE EXISTS')
      const [tokenId, ownerLc, block, logIndex, lastBlock, lastLogIndex] = values as [number, string, bigint, number, bigint, number]
      if (hasFence) {
        const genKey = values[6] as string
        const expectedGen = BigInt(values[7])
        const row = chainData.get(genKey)
        if (!row || BigInt(row.value?.gen ?? -1) !== expectedGen) return 0
      }
      const cur = table.get(tokenId)
      if (!cur) {
        upserts++
        table.set(tokenId, {
          tokenId,
          owner: ownerLc,
          previousOwner: null,
          sinceBlock: block,
          sinceLogIndex: logIndex,
          lastEventBlock: lastBlock,
          lastEventLogIndex: lastLogIndex,
        })
        return 1
      }
      const newer = lastBlock > cur.lastEventBlock || (lastBlock === cur.lastEventBlock && lastLogIndex > cur.lastEventLogIndex)
      if (!newer) return 0
      upserts++
      if (cur.owner !== ownerLc) {
        table.set(tokenId, {
          tokenId,
          owner: ownerLc,
          previousOwner: cur.owner,
          sinceBlock: block,
          sinceLogIndex: logIndex,
          lastEventBlock: lastBlock,
          lastEventLogIndex: lastLogIndex,
        })
      } else {
        table.set(tokenId, {
          ...cur,
          lastEventBlock: lastBlock,
          lastEventLogIndex: lastLogIndex,
        })
      }
      return 1
    }
    restores.push(() => { (prisma as any).$executeRaw = prevExecRaw })
    stub('action', 'findFirst', async (a: any) => {
      actionCalls.push(a)
      const c = a.where.rawEvent?.blockNumber
      const hit = actionBlocks.find(b =>
        !c
        || (c.gt !== undefined && b > c.gt)
        || (c.lt !== undefined && b < c.lt)
        || (c.lte !== undefined && b <= c.lte),
      )
      return hit === undefined ? null : { id: 1 }
    })
    restore = () => restores.forEach(r => r())
  })

  after(() => restore())

  beforeEach(() => { table = new Map(); chainData = new Map(); upserts = 0; actionCalls = []; actionBlocks = [] })

  describe('recordOwnerSet', () => {
    it('stores the owner (lowercased) and the L2 position of the first OwnerSet', async () => {
      await recordOwnerSet(7, '0xABCDEF0000000000000000000000000000000001', 100, 3)
      expect(table.get(7)).to.deep.include({
        owner: '0xabcdef0000000000000000000000000000000001',
        sinceBlock: 100n,
        sinceLogIndex: 3,
        lastEventBlock: 100n,
        lastEventLogIndex: 3,
      })
    })

    it('moves to the new position when the owner changes', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 0)
      await recordOwnerSet(7, '0xbbbb000000000000000000000000000000000002', 250, 1)
      expect(table.get(7)).to.deep.include({
        owner: '0xbbbb000000000000000000000000000000000002',
        previousOwner: '0xaaaa000000000000000000000000000000000001',
        sinceBlock: 250n,
        sinceLogIndex: 1,
        lastEventBlock: 250n,
        lastEventLogIndex: 1,
      })
    })

    it('preserves sinceBlock on a re-stamp of the same owner while advancing lastEventBlock', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 0)
      await recordOwnerSet(7, '0xAAAA000000000000000000000000000000000001', 400, 0)
      expect(table.get(7)).to.deep.include({
        owner: '0xaaaa000000000000000000000000000000000001',
        previousOwner: null,
        sinceBlock: 100n,
        sinceLogIndex: 0,
        lastEventBlock: 400n,
        lastEventLogIndex: 0,
      })
    })

    it('rejects out-of-order B@5 after same-owner re-stamp A@4 -> A@6 (F-02)', async () => {
      const A = '0xaaaa000000000000000000000000000000000001'
      const B = '0xbbbb000000000000000000000000000000000002'
      await recordOwnerSet(7, A, 4, 0)
      await recordOwnerSet(7, A, 6, 0)
      await recordOwnerSet(7, B, 5, 0)
      expect(table.get(7)).to.deep.include({
        owner: A,
        previousOwner: null,
        sinceBlock: 4n,
        sinceLogIndex: 0,
        lastEventBlock: 6n,
        lastEventLogIndex: 0,
      })
    })

    it('rejects out-of-order same-block B@(4,1) after A@(4,0) -> A@(4,2) (F-02)', async () => {
      const A = '0xaaaa000000000000000000000000000000000001'
      const B = '0xbbbb000000000000000000000000000000000002'
      await recordOwnerSet(7, A, 4, 0)
      await recordOwnerSet(7, A, 4, 2)
      await recordOwnerSet(7, B, 4, 1)
      expect(table.get(7)).to.deep.include({
        owner: A,
        sinceBlock: 4n,
        sinceLogIndex: 0,
        lastEventBlock: 4n,
        lastEventLogIndex: 2,
      })
    })

    it('handles chronological A@4 -> B@5 -> A@6 with previousOwner=B and sinceBlock=6 (F-02)', async () => {
      const A = '0xaaaa000000000000000000000000000000000001'
      const B = '0xbbbb000000000000000000000000000000000002'
      await recordOwnerSet(7, A, 4, 0)
      await recordOwnerSet(7, B, 5, 0)
      await recordOwnerSet(7, A, 6, 0)
      expect(table.get(7)).to.deep.include({
        owner: A,
        previousOwner: B,
        sinceBlock: 6n,
        sinceLogIndex: 0,
        lastEventBlock: 6n,
        lastEventLogIndex: 0,
      })
    })

    it('rejects both INSERT and UPDATE when expectedGen does not match ChainData (F-01)', async () => {
      const A = '0xaaaa000000000000000000000000000000000001'
      const B = '0xbbbb000000000000000000000000000000000002'
      chainData.set('l2_owner_set_generation', { value: { gen: 2 } })
      // Stale gen=1 INSERT must be rejected
      await recordOwnerSet(7, A, 10, 0, { expectedGen: 1, genKey: 'l2_owner_set_generation' })
      expect(table.get(7)).to.equal(undefined)
      // Current gen=2 INSERT succeeds
      await recordOwnerSet(7, A, 10, 0, { expectedGen: 2, genKey: 'l2_owner_set_generation' })
      expect(table.get(7)?.owner).to.equal(A)
      // Stale gen=1 UPDATE must be rejected
      await recordOwnerSet(7, B, 20, 0, { expectedGen: 1, genKey: 'l2_owner_set_generation' })
      expect(table.get(7)?.owner).to.equal(A)
      expect(table.get(7)?.lastEventBlock).to.equal(10n)
    })

    it('ignores an older event (a replay from an earlier cursor)', async () => {
      await recordOwnerSet(7, '0xbbbb000000000000000000000000000000000002', 250, 1)
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 0)
      expect(table.get(7)).to.deep.include({ owner: '0xbbbb000000000000000000000000000000000002', sinceBlock: 250n })
    })

    it('orders two owner changes in one block by log index', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 2)
      await recordOwnerSet(7, '0xbbbb000000000000000000000000000000000002', 100, 5)
      expect(table.get(7).owner).to.equal('0xbbbb000000000000000000000000000000000002')
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 2)
      expect(table.get(7).owner).to.equal('0xbbbb000000000000000000000000000000000002')
    })
  })

  describe('ownerHasSigned', () => {
    it('no OwnerSet seen: any action of the name counts', async () => {
      actionBlocks = [10n]
      expect(await ownerHasSigned(7)).to.equal(true)
      expect(actionCalls[0].where).to.deep.equal({ senderId: 7 })
    })

    it('no action at all: false', async () => {
      expect(await ownerHasSigned(7)).to.equal(false)
    })

    it('a mint (first OwnerSet, no action before it): only actions in a later L2 block count', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 0)
      actionBlocks = []
      expect(await ownerHasSigned(7)).to.equal(false)
      actionBlocks = [150n]
      expect(await ownerHasSigned(7)).to.equal(true)
      expect(actionCalls.at(-1).where).to.deep.equal({ senderId: 7, rawEvent: { blockNumber: { gt: 100n } } })
    })

    it('a change from an owner on record: the earlier owner\'s actions do not count', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 0)
      await recordOwnerSet(7, '0xbbbb000000000000000000000000000000000002', 300, 0)
      actionBlocks = [150n, 200n]
      expect(await ownerHasSigned(7)).to.equal(false)
      actionBlocks = [150n, 350n]
      expect(await ownerHasSigned(7)).to.equal(true)
    })

    it('the first OwnerSet seen for a name already in use is not a known change: all its actions count', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 300, 0)
      actionBlocks = [150n]
      expect(await ownerHasSigned(7)).to.equal(true)
    })

    it('same-block action does not count even on the first observed OwnerSet (F-03)', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 300, 0)
      actionBlocks = [300n]
      expect(await ownerHasSigned(7)).to.equal(false)
    })

    it('a re-stamp of the same owner after a mint does not move the boundary', async () => {
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 100, 0)
      await recordOwnerSet(7, '0xaaaa000000000000000000000000000000000001', 120, 0)
      actionBlocks = [110n]
      expect(await ownerHasSigned(7)).to.equal(true)
    })
  })
})
