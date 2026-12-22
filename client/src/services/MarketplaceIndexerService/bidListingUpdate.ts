// Max Unix timestamp representable as a 4-digit ISO year (9999-12-31T23:59:59.000Z),
// matching #725's toSafeTimestampDate ceiling so out-of-range uint64 endTimes never
// produce Invalid Date or fail Prisma/PostgreSQL timestamp writes.
export const MAX_SAFE_UNIX_SECONDS = 253_402_300_799n

/**
 * Build the Prisma update payload for MarketplaceListing when a BidPlaced event
 * is processed. Syncs `endTime` from on-chain listing state when positive so
 * anti-snipe auction extensions are reflected in the DB.
 */
export function buildBidPlacedListingUpdate(
  amount: string,
  bidder: string,
  onChainEndTime: bigint,
): { highestBid: string; highestBidder: string; endTime?: Date } {
  const data: { highestBid: string; highestBidder: string; endTime?: Date } = {
    highestBid: amount,
    highestBidder: bidder,
  }
  if (onChainEndTime > 0n) {
    const clamped = onChainEndTime > MAX_SAFE_UNIX_SECONDS ? MAX_SAFE_UNIX_SECONDS : onChainEndTime
    data.endTime = new Date(Number(clamped) * 1000)
  }
  return data
}

export interface BidPlacedEventInput {
  listingId: number
  bidder: string
  amount: string
  txHash: string
}

export interface OutbidNotificationParams {
  userId: number
  actorId: number
  listingId: number
  username: string | null
  tokenId: number
  newBidAmount: string
  previousBidAmount: string | null
}

export interface BidPlacedListingRow {
  id: number
  listingId: number
  username: string | null
  tokenId: number
  highestBidder: string | null
  highestBid: { toFixed(digits: number): string } | null
}

export interface BidPlacedDeps {
  marketplace: {
    listings: (listingId: number) => Promise<{ endTime: bigint }>
  }
  db: {
    marketplaceListing: {
      findUnique: (args: { where: { listingId: number } }) => Promise<BidPlacedListingRow | null>
      update: (args: {
        where: { listingId: number }
        data: { highestBid: string; highestBidder: string; endTime?: Date }
      }) => Promise<unknown>
    }
    marketplaceBid: {
      updateMany: (args: {
        where: { listingId: number; status: 'ACTIVE' }
        data: { status: 'OUTBID' }
      }) => Promise<unknown>
      findUnique: (args: {
        where: { listingId_bidder_txHash: { listingId: number; bidder: string; txHash: string } }
        select: { id: true }
      }) => Promise<{ id: number } | null>
      upsert: (args: {
        where: { listingId_bidder_txHash: { listingId: number; bidder: string; txHash: string } }
        update: Record<string, never>
        create: {
          listingId: number
          bidder: string
          amount: string
          txHash: string
          status: 'ACTIVE'
        }
      }) => Promise<unknown>
    }
    user: {
      findFirst: (args: {
        where: { address: { equals: string; mode: 'insensitive' } }
        select: { tokenId: true }
      }) => Promise<{ tokenId: number } | null>
    }
  }
  notifyOutbid: (params: OutbidNotificationParams) => Promise<void>
}

export async function processBidPlacedEvent(
  event: BidPlacedEventInput,
  deps: BidPlacedDeps,
): Promise<void> {
  const { listingId, bidder, amount, txHash } = event
  const { marketplace, db, notifyOutbid } = deps

  const listing = await db.marketplaceListing.findUnique({ where: { listingId } })
  if (!listing) return

  const previousBidder = listing.highestBidder
  // Fetch on-chain listing before mutating DB so an RPC failure
  // does not leave partial bid writes or skew `wasNew` on retry.
  const onChain = await marketplace.listings(listingId)

  // Mark previous highest bid as outbid
  await db.marketplaceBid.updateMany({
    where: { listingId: listing.id, status: 'ACTIVE' },
    data: { status: 'OUTBID' },
  })

  const before = await db.marketplaceBid.findUnique({
    where: { listingId_bidder_txHash: { listingId: listing.id, bidder, txHash } },
    select: { id: true },
  })
  const wasNew = !before

  await db.marketplaceBid.upsert({
    where: { listingId_bidder_txHash: { listingId: listing.id, bidder, txHash } },
    update: {},
    create: {
      listingId: listing.id,
      bidder,
      amount,
      txHash,
      status: 'ACTIVE',
    },
  })

  await db.marketplaceListing.update({
    where: { listingId },
    data: buildBidPlacedListingUpdate(amount, bidder, onChain.endTime),
  })

  if (wasNew && previousBidder && previousBidder.toLowerCase() !== bidder.toLowerCase()) {
    try {
      const outbidUser = await db.user.findFirst({
        where: { address: { equals: previousBidder, mode: 'insensitive' } },
        select: { tokenId: true },
      })
      const newBidderUser = await db.user.findFirst({
        where: { address: { equals: bidder, mode: 'insensitive' } },
        select: { tokenId: true },
      })
      if (outbidUser) {
        await notifyOutbid({
          userId: outbidUser.tokenId,
          actorId: newBidderUser?.tokenId ?? outbidUser.tokenId,
          listingId: listing.listingId,
          username: listing.username,
          tokenId: listing.tokenId,
          newBidAmount: amount,
          previousBidAmount: listing.highestBid?.toFixed(0) ?? null,
        })
      }
    } catch (err) {
      console.warn('[Marketplace] Failed to create OUTBID notification:', err)
    }
  }
}
