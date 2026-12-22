import { expect } from 'chai'
import {
  MAX_SAFE_UNIX_SECONDS,
  buildBidPlacedListingUpdate,
  processBidPlacedEvent,
  type BidPlacedDeps,
  type OutbidNotificationParams,
} from '../../../src/services/MarketplaceIndexerService/bidListingUpdate'

const MAX_SAFE_ISO = '9999-12-31T23:59:59.000Z'

describe('MarketplaceIndexerService buildBidPlacedListingUpdate', () => {
  it('includes updated endTime Date when onChainEndTime > 0n (anti-snipe extension)', () => {
    const extendedTs = 1765500000n
    const res = buildBidPlacedListingUpdate('2500000000000000000', '0xabc', extendedTs)

    expect(res.highestBid).to.equal('2500000000000000000')
    expect(res.highestBidder).to.equal('0xabc')
    expect(res.endTime).to.be.instanceOf(Date)
    expect(res.endTime!.getTime()).to.equal(Number(extendedTs) * 1000)
  })

  it('omits endTime property when onChainEndTime === 0n so existing DB value is not overwritten', () => {
    const res = buildBidPlacedListingUpdate('1000000000000000000', '0xdef', 0n)

    expect(res).to.deep.equal({
      highestBid: '1000000000000000000',
      highestBidder: '0xdef',
    })
    expect('endTime' in res).to.equal(false)
  })

  it('keeps MAX_SAFE_UNIX_SECONDS exact and clamps overflowing/uint64-max endTime values', () => {
    const atLimit = buildBidPlacedListingUpdate('1000000000000000000', '0xabc', MAX_SAFE_UNIX_SECONDS)
    expect(atLimit.endTime).to.be.instanceOf(Date)
    expect(Number.isNaN(atLimit.endTime!.getTime())).to.equal(false)
    expect(atLimit.endTime!.toISOString()).to.equal(MAX_SAFE_ISO)

    const aboveLimit = buildBidPlacedListingUpdate('1000000000000000000', '0xabc', 253_402_300_800n)
    expect(aboveLimit.endTime).to.be.instanceOf(Date)
    expect(Number.isNaN(aboveLimit.endTime!.getTime())).to.equal(false)
    expect(aboveLimit.endTime!.toISOString()).to.equal(MAX_SAFE_ISO)

    const uint64Max = buildBidPlacedListingUpdate('1000000000000000000', '0xabc', 18_446_744_073_709_551_615n)
    expect(uint64Max.endTime).to.be.instanceOf(Date)
    expect(Number.isNaN(uint64Max.endTime!.getTime())).to.equal(false)
    expect(uint64Max.endTime!.toISOString()).to.equal(MAX_SAFE_ISO)
  })
})

describe('MarketplaceIndexerService processBidPlacedEvent', () => {
  function makeDeps(listingsImpl: (listingId: number) => Promise<{ endTime: bigint }>) {
    const calls = {
      updateMany: 0,
      upsert: 0,
      listingUpdate: [] as Array<{ where: { listingId: number }; data: { highestBid: string; highestBidder: string; endTime?: Date } }>,
      notifyOutbid: [] as OutbidNotificationParams[],
    }

    const deps: BidPlacedDeps = {
      marketplace: { listings: listingsImpl },
      db: {
        marketplaceListing: {
          findUnique: async () => ({
            id: 1,
            listingId: 42,
            username: 'alice',
            tokenId: 7,
            highestBidder: '0xprev',
            highestBid: { toFixed: () => '1000000000000000000' },
          }),
          update: async (args) => {
            calls.listingUpdate.push(args)
          },
        },
        marketplaceBid: {
          updateMany: async () => {
            calls.updateMany += 1
          },
          findUnique: async () => null,
          upsert: async () => {
            calls.upsert += 1
          },
        },
        user: {
          findFirst: async ({ where }) => {
            if (where.address.equals.toLowerCase() === '0xprev') return { tokenId: 101 }
            if (where.address.equals.toLowerCase() === '0xnew') return { tokenId: 202 }
            return null
          },
        },
      },
      notifyOutbid: async (params) => {
        calls.notifyOutbid.push(params)
      },
    }

    return { deps, calls }
  }

  it('(a) updates listing with anti-snipe extended endTime and sends OUTBID notification once', async () => {
    const extendedTs = 1765500900n
    const { deps, calls } = makeDeps(async () => ({ endTime: extendedTs }))

    await processBidPlacedEvent(
      { listingId: 42, bidder: '0xnew', amount: '2000000000000000000', txHash: '0xtx1' },
      deps,
    )

    expect(calls.updateMany).to.equal(1)
    expect(calls.upsert).to.equal(1)
    expect(calls.listingUpdate).to.have.length(1)
    expect(calls.listingUpdate[0].data.highestBid).to.equal('2000000000000000000')
    expect(calls.listingUpdate[0].data.highestBidder).to.equal('0xnew')
    expect(calls.listingUpdate[0].data.endTime).to.be.instanceOf(Date)
    expect(calls.listingUpdate[0].data.endTime!.getTime()).to.equal(Number(extendedTs) * 1000)

    expect(calls.notifyOutbid).to.have.length(1)
    expect(calls.notifyOutbid[0]).to.deep.equal({
      userId: 101,
      actorId: 202,
      listingId: 42,
      username: 'alice',
      tokenId: 7,
      newBidAmount: '2000000000000000000',
      previousBidAmount: '1000000000000000000',
    })
  })

  it('(b) throws and performs zero DB writes or notifications when marketplace.listings RPC rejects', async () => {
    const { deps, calls } = makeDeps(async () => {
      throw new Error('L1 RPC timeout')
    })

    let caught: Error | null = null
    try {
      await processBidPlacedEvent(
        { listingId: 42, bidder: '0xnew', amount: '2000000000000000000', txHash: '0xtx2' },
        deps,
      )
    } catch (err) {
      caught = err as Error
    }

    expect(caught).to.be.instanceOf(Error)
    expect(caught!.message).to.include('L1 RPC timeout')
    expect(calls.updateMany).to.equal(0)
    expect(calls.upsert).to.equal(0)
    expect(calls.listingUpdate).to.have.length(0)
    expect(calls.notifyOutbid).to.have.length(0)
  })

  it('(c) omits endTime from marketplaceListing.update when onChain.endTime === 0n', async () => {
    const { deps, calls } = makeDeps(async () => ({ endTime: 0n }))

    await processBidPlacedEvent(
      { listingId: 42, bidder: '0xnew', amount: '2000000000000000000', txHash: '0xtx3' },
      deps,
    )

    expect(calls.listingUpdate).to.have.length(1)
    expect('endTime' in calls.listingUpdate[0].data).to.equal(false)
    expect(calls.listingUpdate[0].data).to.deep.equal({
      highestBid: '2000000000000000000',
      highestBidder: '0xnew',
    })
  })

  it('(d) clamps overflowing onChain.endTime (253_402_300_800n) passed to marketplaceListing.update', async () => {
    const { deps, calls } = makeDeps(async () => ({ endTime: 253_402_300_800n }))

    await processBidPlacedEvent(
      { listingId: 42, bidder: '0xnew', amount: '2000000000000000000', txHash: '0xtx4' },
      deps,
    )

    expect(calls.listingUpdate).to.have.length(1)
    expect(calls.listingUpdate[0].data.endTime).to.be.instanceOf(Date)
    expect(Number.isNaN(calls.listingUpdate[0].data.endTime!.getTime())).to.equal(false)
    expect(calls.listingUpdate[0].data.endTime!.toISOString()).to.equal(MAX_SAFE_ISO)
  })
})
