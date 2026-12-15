// src/services/MarketplaceIndexerService/index.ts
import 'dotenv/config'
import { z } from 'zod'
import { ethers } from 'ethers'
import { getL1HttpRpcUrl, getL1HttpRpcUrls, makeResilientHttpProvider, makeVerifiedJsonRpcProvider, type ResilientProvider } from '../../utils/rpcProvider'
import { Service } from '../../Service'
import { prisma } from '../../prismaClient'
import { CAW_NAME_MARKETPLACE_ADDRESS, CAW_NAMES_ADDRESS } from '../../abi/addresses'
import { createNotificationWithGroup } from '../NotificationService'

const Config = z.object({
  l1RpcUrl:            z.string().optional(),
  marketplaceAddress:  z.string().optional(),
  cawProfileAddress:      z.string().optional(),
  pollIntervalMs:      z.number().int().positive().default(60000),
})

type Config = z.infer<typeof Config>

// Minimal ABI for the events we care about
const MARKETPLACE_ABI = [
  'event Listed(uint256 indexed listingId, uint32 indexed tokenId, address seller, uint8 listingType, address paymentToken, uint256 startPrice)',
  'event Sale(uint256 indexed listingId, uint32 indexed tokenId, address buyer, uint256 price, address paymentToken)',
  'event BidPlaced(uint256 indexed listingId, address bidder, uint256 amount)',
  'event BidWithdrawn(uint256 indexed listingId, address bidder, uint256 amount)',
  'event BidReclaimed(uint256 indexed listingId, address bidder, uint256 amount)',
  'event ListingCancelled(uint256 indexed listingId)',
  'event AuctionSettled(uint256 indexed listingId, address winner, uint256 price)',
  'event AuctionDefaulted(uint256 indexed listingId, address indexed bidder, uint256 amount)',
  'event OfferCreated(uint256 indexed offerId, uint32 indexed tokenId, address offerer, address paymentToken, uint256 amount, uint64 expiry)',
  'event OfferAccepted(uint256 indexed offerId, uint32 indexed tokenId, address seller, address buyer, uint256 price, address paymentToken)',
  'event OfferCancelled(uint256 indexed offerId)',
  // V2 (H-15): Pull-pattern payout events
  'event PayoutQueued(address indexed seller, uint256 amount)',
  'event PayoutWithdrawn(address indexed seller, address indexed recipient, uint256 amount)',
  // Read functions
  'function listings(uint256) view returns (uint32 tokenId, address seller, address paymentToken, uint8 listingType, uint256 startPrice, uint256 endPrice, uint64 startTime, uint64 endTime, uint256 highestBid, address highestBidder, bool active)',
]

const CAWNAME_TRANSFER_ABI = [
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]

const LISTING_TYPE_MAP: Record<number, string> = {
  0: 'FIXED',
  1: 'DUTCH_AUCTION',
  2: 'ENGLISH_AUCTION',
}

const PAYMENT_TOKEN_LABELS: Record<string, string> = {
  '0x0000000000000000000000000000000000000000': 'ETH',
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 'WETH',
  '0x56817dc696448135203c0556f702c6a953260411': 'CAW',
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',
  '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',
}

function getPaymentLabel(address: string): string {
  return PAYMENT_TOKEN_LABELS[address.toLowerCase()] || address
}

/**
 * Maximum Unix timestamp (seconds) safely accepted by JS Date, Prisma 4-digit
 * ISO-8601 serialization, and PostgreSQL TIMESTAMP (`9999-12-31T23:59:59.000Z`).
 */
export const MAX_SAFE_UNIX_SECONDS = 253_402_300_799n

/**
 * Safely convert an on-chain uint64 Unix timestamp (seconds) into a valid JS Date
 * clamped to `[0, MAX_SAFE_UNIX_SECONDS]`. Prevents unbounded `duration` values
 * in permissionless marketplace calls from producing `Invalid Date` or PostgreSQL
 * timestamp out-of-range errors that permanently stall the indexer.
 */
export function toSafeTimestampDate(unixSeconds: bigint | number, context?: string): Date {
  let secs: bigint
  if (typeof unixSeconds === 'number') {
    if (!Number.isFinite(unixSeconds)) {
      console.warn(`[MarketplaceIndexer] Non-finite timestamp${context ? ` for ${context}` : ''}: ${unixSeconds}; clamping to epoch 0`)
      return new Date(0)
    }
    secs = BigInt(Math.trunc(unixSeconds))
  } else {
    secs = unixSeconds
  }

  if (secs <= 0n) {
    return new Date(0)
  }
  if (secs > MAX_SAFE_UNIX_SECONDS) {
    console.warn(
      `[MarketplaceIndexer] Out-of-range timestamp${context ? ` for ${context}` : ''}: ` +
      `${secs.toString()}s exceeds MAX_SAFE_UNIX_SECONDS (${MAX_SAFE_UNIX_SECONDS.toString()}s); clamping to 9999-12-31T23:59:59.000Z`
    )
    return new Date(Number(MAX_SAFE_UNIX_SECONDS) * 1000)
  }
  return new Date(Number(secs) * 1000)
}

export const marketplaceIndexerService: Service = {
  name: 'MarketplaceIndexer',

  validateConfig(cfg: unknown) {
    const result = Config.safeParse(cfg)
    return result.success
      ? []
      : result.error.errors.map(e => new Error(`ZodError: ${e.message}`))
  },

  start(configParam: unknown, ctx: import('../../Service').HeartbeatContext) {
    const cfg = Config.parse(configParam)
    ctx.declareLoop('poll', Math.max((cfg as any).pollIntervalMs * 3, 120_000))
    const rpcUrl = getL1HttpRpcUrl(cfg.l1RpcUrl)
    const marketplaceAddress = cfg.marketplaceAddress || CAW_NAME_MARKETPLACE_ADDRESS
    const cawProfileAddress = cfg.cawProfileAddress || CAW_NAMES_ADDRESS
    const { pollIntervalMs } = cfg

    let alive = true
    let pollTimer: ReturnType<typeof setTimeout> | null = null

    const started = (async () => {
      if (!rpcUrl) throw new Error('[MarketplaceIndexer] No L1 RPC URL configured (set L1_RPC_URL env var)')
      await prisma.$connect()
      console.log(`[MarketplaceIndexer] Started — marketplace=${marketplaceAddress}, cawProfile=${cawProfileAddress}, rpc=${rpcUrl.substring(0, 40)}...`)

      // Probe chainId ONCE at startup before trusting this RPC — a primary RPC on
      // the wrong chain would otherwise be silently trusted (audit 2026-07-11
      // MEDIUM). The resilient handle below re-probes on every rebuild.
      await makeVerifiedJsonRpcProvider(rpcUrl, 11155111)
      // Self-healing provider (2026-07-10 incident): a degraded L1 RPC rebuilds
      // itself instead of wedging the poll loop forever. provider + contracts are
      // re-derived from rpc.get() each tick; connection errors call reportError().
      const rpc: ResilientProvider = makeResilientHttpProvider(
        getL1HttpRpcUrls(cfg.l1RpcUrl), 11155111, { label: 'MarketplaceIndexer/L1' },
      )
      let provider = rpc.get()
      let marketplace = new ethers.Contract(marketplaceAddress, MARKETPLACE_ABI, provider)
      let cawProfile = new ethers.Contract(cawProfileAddress, CAWNAME_TRANSFER_ABI, provider)

      // Track last processed block
      let lastBlock = await getLastProcessedBlock()
      if (lastBlock === 0) {
        // On first run, look back 10000 blocks to catch any existing listings
        const currentBlock = await provider.getBlockNumber()
        lastBlock = Math.max(0, currentBlock - 10000)
        console.log(`[MarketplaceIndexer] First run, scanning from block ${lastBlock} (current: ${currentBlock})`)
      }

      // One-shot backfill: repair listings whose username was indexed before
      // the User row existed (stored as `#<tokenId>` with usernameLength=0).
      // Without this, max-length filters return them incorrectly.
      try {
        const stale = await prisma.marketplaceListing.findMany({
          where: { username: { startsWith: '#' } },
          select: { listingId: true, tokenId: true },
        })
        for (const row of stale) {
          const u = await prisma.user.findUnique({ where: { tokenId: row.tokenId } })
          if (!u?.username) continue
          await prisma.marketplaceListing.update({
            where: { listingId: row.listingId },
            data: { username: u.username, usernameLength: u.username.length },
          })
        }
        if (stale.length) console.log(`[MarketplaceIndexer] Backfill: repaired ${stale.length} stale username rows`)
      } catch (err) {
        console.error('[MarketplaceIndexer] Username backfill failed:', err)
      }

      // Pre-resolve all event topic hashes once. Used to OR-filter a single
      // getLogs call across every marketplace event we care about — replaces
      // ten separate queryFilter calls that each hit eth_getLogs independently.
      const EVENT_NAMES = [
        'Listed', 'Sale', 'BidPlaced', 'BidWithdrawn', 'BidReclaimed',
        'ListingCancelled', 'AuctionSettled', 'AuctionDefaulted',
        'OfferCreated', 'OfferAccepted', 'OfferCancelled',
        // V2 payout events
        'PayoutQueued', 'PayoutWithdrawn',
      ] as const
      const eventTopics: Record<string, string> = {}
      const topicToName: Record<string, string> = {}
      for (const name of EVENT_NAMES) {
        const frag = marketplace.interface.getEvent(name)
        if (!frag) continue
        eventTopics[name] = frag.topicHash
        topicToName[frag.topicHash] = name
      }

      async function poll() {
        if (!alive) return
        // Re-derive from the resilient handle each tick so a mid-outage rebuild
        // swaps in a live provider without restarting the service. (interface-only
        // objects like eventTopics are ABI-static and don't need rebuilding.)
        provider = rpc.get()
        marketplace = new ethers.Contract(marketplaceAddress, MARKETPLACE_ABI, provider)
        cawProfile = new ethers.Contract(cawProfileAddress, CAWNAME_TRANSFER_ABI, provider)
        try {
          const currentBlock = await provider.getBlockNumber()
          if (currentBlock <= lastBlock) {
            ctx.heartbeat('poll')
            return
          }

          const fromBlock = lastBlock + 1
          const toBlock = Math.min(currentBlock, fromBlock + 2000) // Max 2000 blocks per poll

          console.log(`[MarketplaceIndexer] Polling blocks ${fromBlock}–${toBlock}`)

          // ONE getLogs call covering every marketplace event. Topic OR
          // (`topics[0]` as an array) is supported by every JSON-RPC node
          // and saves ~90% of eth_getLogs credits vs the previous one-call-
          // per-event approach.
          const allLogs = await provider.getLogs({
            address: marketplaceAddress,
            fromBlock,
            toBlock,
            topics: [Object.values(eventTopics)],
          })

          // Bucket logs by event name for the per-event handler blocks below.
          // Each bucket holds ethers EventLogs (with .args populated) so the
          // existing handlers don't need to change.
          const byName: Record<string, ethers.EventLog[]> = {}
          for (const name of EVENT_NAMES) byName[name] = []
          for (const log of allLogs) {
            const name = topicToName[log.topics[0]]
            if (!name) continue
            const fragment = marketplace.interface.getEvent(name)
            if (!fragment) continue
            const args = marketplace.interface.decodeEventLog(fragment, log.data, log.topics)
            byName[name].push(Object.assign(log, { args, fragment, eventName: name }) as any)
          }
          const listed = byName.Listed
          const sales = byName.Sale
          const bids = byName.BidPlaced
          const bidWithdrawals = byName.BidWithdrawn
          const bidReclaimed = byName.BidReclaimed
          const cancelled = byName.ListingCancelled
          const settled = byName.AuctionSettled
          const defaulted = byName.AuctionDefaulted
          const offersCreated = byName.OfferCreated
          const offersAccepted = byName.OfferAccepted
          const offersCancelled = byName.OfferCancelled
          const payoutsQueued = byName.PayoutQueued
          const payoutsWithdrawn = byName.PayoutWithdrawn

          if (listed.length || sales.length || bids.length || bidWithdrawals.length || bidReclaimed.length || cancelled.length || settled.length || defaulted.length || offersCreated.length || offersAccepted.length || offersCancelled.length || payoutsQueued.length || payoutsWithdrawn.length) {
            console.log(`[MarketplaceIndexer] Found events: ${listed.length} listed, ${sales.length} sales, ${bids.length} bids, ${bidWithdrawals.length} bid-withdrawn, ${bidReclaimed.length} bid-reclaimed, ${cancelled.length} cancelled, ${settled.length} settled, ${defaulted.length} defaulted, ${offersCreated.length} offers created, ${offersAccepted.length} offers accepted, ${offersCancelled.length} offers cancelled, ${payoutsQueued.length} payouts-queued, ${payoutsWithdrawn.length} payouts-withdrawn`)
          }

          // Process Listed events
          for (const event of listed) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const listingId = Number(args[0])
            const tokenId = Number(args[1])
            const seller = args[2].toLowerCase()
            const listingType = LISTING_TYPE_MAP[Number(args[3])] || 'FIXED'
            const paymentToken = args[4]
            const startPrice = args[5].toString()

            // Read full listing from contract for endPrice, endTime, etc.
            const onChain = await marketplace.listings(listingId)

            // Look up username from our DB
            const user = await prisma.user.findUnique({ where: { tokenId } })
            const username = user?.username || `#${tokenId}`
            const usernameLength = username.startsWith('#') ? 0 : username.length

            await prisma.marketplaceListing.upsert({
              where: { listingId },
              update: {
                status: 'ACTIVE',
                highestBid: onChain.highestBid.toString(),
                highestBidder: onChain.highestBidder === ethers.ZeroAddress ? null : onChain.highestBidder.toLowerCase(),
                username,
                usernameLength,
              },
              create: {
                listingId,
                tokenId,
                seller,
                listingType: listingType as any,
                paymentToken: getPaymentLabel(paymentToken),
                paymentAddress: paymentToken.toLowerCase(),
                startPrice,
                endPrice: onChain.endPrice > 0n ? onChain.endPrice.toString() : null,
                startTime: toSafeTimestampDate(onChain.startTime, `Listed(${listingId}).startTime`),
                endTime: onChain.endTime > 0n ? toSafeTimestampDate(onChain.endTime, `Listed(${listingId}).endTime`) : null,
                username,
                usernameLength,
                txHash: ev.transactionHash,
              },
            })
          }

          // Process Sale events
          for (const event of sales) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const listingId = Number(args[0])
            const tokenId = Number(args[1])
            const buyerAddr = args[2].toLowerCase()
            const price = args[3].toString()
            const paymentToken = args[4]

            const listing = await prisma.marketplaceListing.findUnique({ where: { listingId } })
            if (listing) {
              await prisma.marketplaceListing.update({
                where: { listingId },
                data: { status: 'SOLD' },
              })

              const sale = await prisma.marketplaceSale.upsert({
                where: { listingId: listing.id },
                update: {},
                create: {
                  listingId: listing.id,
                  buyer: buyerAddr,
                  seller: listing.seller,
                  tokenId,
                  price,
                  paymentToken: getPaymentLabel(paymentToken),
                  username: listing.username,
                  txHash: ev.transactionHash,
                },
              })

              // Notify seller and buyer. Lookup is best-effort: if either
              // party doesn't have a User row on this mirror, we just skip
              // their notification. The sale row itself is already written.
              try {
                const [sellerUser, buyerUser] = await Promise.all([
                  prisma.user.findFirst({
                    where: { address: { equals: listing.seller, mode: 'insensitive' } },
                    select: { tokenId: true },
                  }),
                  prisma.user.findFirst({
                    where: { address: { equals: buyerAddr, mode: 'insensitive' } },
                    select: { tokenId: true },
                  }),
                ])
                const payload = {
                  listingId: listing.listingId,
                  saleId: sale.id,
                  username: listing.username,
                  tokenId: listing.tokenId,
                  price,
                  paymentToken: getPaymentLabel(paymentToken),
                }
                // Idempotency: if the indexer's lastBlock ever regresses
                // (manual reset, mirror reseed, fresh-DB rebuild), the
                // same Sale event will re-process. Without a dedupe
                // guard we'd re-create notifications every time. groupKey
                // is namespaced per-listing-per-side because seller and
                // buyer get separate notifications and could be the same
                // user in the rare case of a wash sale.
                const sellerGroupKey = `sale_sold_${listing.listingId}`
                const buyerGroupKey = `sale_bought_${listing.listingId}`
                if (sellerUser) {
                  const existing = await prisma.notification.findFirst({
                    where: { type: 'SALE_SOLD', userId: sellerUser.tokenId, groupKey: sellerGroupKey },
                    select: { id: true },
                  })
                  if (!existing) {
                    await createNotificationWithGroup(prisma, {
                      userId: sellerUser.tokenId,
                      actorId: buyerUser?.tokenId ?? sellerUser.tokenId,
                      type: 'SALE_SOLD',
                      groupKey: sellerGroupKey,
                      actionPayload: payload,
                    })
                  }
                }
                if (buyerUser) {
                  const existing = await prisma.notification.findFirst({
                    where: { type: 'SALE_BOUGHT', userId: buyerUser.tokenId, groupKey: buyerGroupKey },
                    select: { id: true },
                  })
                  if (!existing) {
                    await createNotificationWithGroup(prisma, {
                      userId: buyerUser.tokenId,
                      actorId: sellerUser?.tokenId ?? buyerUser.tokenId,
                      type: 'SALE_BOUGHT',
                      groupKey: buyerGroupKey,
                      actionPayload: payload,
                    })
                  }
                }
              } catch (err) {
                console.warn('[Marketplace] Failed to create sale notifications:', err)
              }
            }
          }

          // Process BidPlaced events
          for (const event of bids) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const listingId = Number(args[0])
            const bidder = args[1].toLowerCase()
            const amount = args[2].toString()

            const listing = await prisma.marketplaceListing.findUnique({ where: { listingId } })
            if (listing) {
              const previousBidder = listing.highestBidder

              // Mark previous highest bid as outbid
              await prisma.marketplaceBid.updateMany({
                where: { listingId: listing.id, status: 'ACTIVE' },
                data: { status: 'OUTBID' },
              })

              // Idempotency: MarketplaceIndexer holds the checkpoint and
              // re-scans the WHOLE 2000-block range whenever ANY handler
              // in this poll fails (see PayoutWithdrawn below) — including
              // failures unrelated to bids. .create() would insert a
              // second row for the same on-chain bid on every retry.
              // @@unique([listingId, bidder, txHash]) makes this an
              // upsert: a retry hits the `update` branch (a no-op) instead
              // of duplicating the row. `wasNew` gates the OUTBID
              // notification below so a retry doesn't re-notify.
              const before = await prisma.marketplaceBid.findUnique({
                where: { listingId_bidder_txHash: { listingId: listing.id, bidder, txHash: ev.transactionHash } },
                select: { id: true },
              })
              const wasNew = !before
              await prisma.marketplaceBid.upsert({
                where: { listingId_bidder_txHash: { listingId: listing.id, bidder, txHash: ev.transactionHash } },
                update: {},
                create: {
                  listingId: listing.id,
                  bidder,
                  amount,
                  txHash: ev.transactionHash,
                  status: 'ACTIVE',
                },
              })

              await prisma.marketplaceListing.update({
                where: { listingId },
                data: {
                  highestBid: amount,
                  highestBidder: bidder,
                },
              })

              // Notify the previous highest bidder that they've been outbid.
              // Only on a genuinely new bid — a retry that hit the upsert's
              // no-op `update` branch must not re-fire this notification
              // (createNotificationWithGroup below has its own group-key
              // dedup too, but skipping here avoids the extra lookup and
              // matches the "gate on new row" pattern used by Sale/
              // OfferAccepted).
              if (wasNew && previousBidder && previousBidder.toLowerCase() !== bidder.toLowerCase()) {
                try {
                  // Find any profile owned by the outbid wallet
                  const outbidUser = await prisma.user.findFirst({
                    where: { address: { equals: previousBidder, mode: 'insensitive' } },
                    select: { tokenId: true },
                  })
                  // Find any profile owned by the new bidder (for actorId)
                  const newBidderUser = await prisma.user.findFirst({
                    where: { address: { equals: bidder, mode: 'insensitive' } },
                    select: { tokenId: true },
                  })
                  if (outbidUser) {
                    await createNotificationWithGroup(prisma, {
                      userId: outbidUser.tokenId,
                      actorId: newBidderUser?.tokenId ?? outbidUser.tokenId,
                      type: 'OUTBID',
                      actionPayload: {
                        listingId: listing.listingId,
                        username: listing.username,
                        tokenId: listing.tokenId,
                        newBidAmount: amount,
                        // Decimal column now; toFixed(0), NOT toString(): Decimal's
                        // toString goes exponential above 1e21 and BigInt() rejects it.
                        previousBidAmount: listing.highestBid?.toFixed(0) ?? null,
                      },
                    })
                    console.log(`[Marketplace] Sent OUTBID notification to tokenId=${outbidUser.tokenId} for listing ${listing.listingId}`)
                  }
                } catch (err) {
                  console.warn('[Marketplace] Failed to create OUTBID notification:', err)
                }
              }
            }
          }

          // Process BidWithdrawn events
          for (const event of bidWithdrawals) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const onChainListingId = Number(args[0])
            const bidder = args[1].toLowerCase()

            const listing = await prisma.marketplaceListing.findUnique({ where: { listingId: onChainListingId } })
            if (listing) {
              await prisma.marketplaceBid.updateMany({
                where: { listingId: listing.id, bidder, status: 'OUTBID' },
                data: { status: 'WITHDRAWN' },
              })
            }
          }

          // Process BidReclaimed events. The contract emits this when an English
          // auction is cancelled by the seller or reclaimed by anyone after the
          // seller transferred the NFT away — in both cases the highest bidder's
          // funds are credited via the pull-pattern (see CawProfileMarketplace
          // pendingReturns) and become claimable via withdrawBid. Mark the bid
          // as OUTBID so it shows up in the user's claimable-refunds list,
          // which is the same UX as a bid that was outbid by a higher one.
          for (const event of bidReclaimed) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const onChainListingId = Number(args[0])
            const bidder = args[1].toLowerCase()

            const listing = await prisma.marketplaceListing.findUnique({ where: { listingId: onChainListingId } })
            if (listing) {
              await prisma.marketplaceBid.updateMany({
                where: { listingId: listing.id, bidder, status: 'ACTIVE' },
                data: { status: 'OUTBID' },
              })
            }
          }

          // Process ListingCancelled events
          for (const event of cancelled) {
            const ev = event as ethers.EventLog
            const onChainListingId = Number(ev.args[0])
            await prisma.marketplaceListing.updateMany({
              where: { listingId: onChainListingId, status: 'ACTIVE' },
              data: { status: 'CANCELLED' },
            })
          }

          // Process AuctionSettled events
          for (const event of settled) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const onChainListingId = Number(args[0])
            const winner = args[1].toLowerCase()
            const price = args[2].toString()

            const listing = await prisma.marketplaceListing.findUnique({ where: { listingId: onChainListingId } })
            if (listing) {
              await prisma.marketplaceListing.update({
                where: { listingId: onChainListingId },
                data: { status: 'SOLD' },
              })

              // Mark winning bid
              await prisma.marketplaceBid.updateMany({
                where: { listingId: listing.id, status: 'ACTIVE' },
                data: { status: 'WON' },
              })

              await prisma.marketplaceSale.upsert({
                where: { listingId: listing.id },
                update: {},
                create: {
                  listingId: listing.id,
                  buyer: winner,
                  seller: listing.seller,
                  tokenId: listing.tokenId,
                  price,
                  paymentToken: listing.paymentToken,
                  username: listing.username,
                  txHash: ev.transactionHash,
                },
              })

              // Notify the auction winner
              try {
                const winnerUser = await prisma.user.findFirst({
                  where: { address: { equals: winner, mode: 'insensitive' } },
                  select: { tokenId: true },
                })
                // Find seller's profile for actorId
                const sellerUser = await prisma.user.findFirst({
                  where: { address: { equals: listing.seller, mode: 'insensitive' } },
                  select: { tokenId: true },
                })
                if (winnerUser) {
                  await createNotificationWithGroup(prisma, {
                    userId: winnerUser.tokenId,
                    actorId: sellerUser?.tokenId ?? winnerUser.tokenId,
                    type: 'AUCTION_WON',
                    actionPayload: {
                      listingId: listing.listingId,
                      username: listing.username,
                      tokenId: listing.tokenId,
                      winningBid: price,
                      paymentToken: listing.paymentToken,
                    },
                  })
                  console.log(`[Marketplace] Sent AUCTION_WON notification to tokenId=${winnerUser.tokenId} for listing ${listing.listingId}`)
                }
              } catch (err) {
                console.warn('[Marketplace] Failed to create AUCTION_WON notification:', err)
              }
            }
          }

          // Process AuctionDefaulted events.
          // Emitted by refundDefaultedAuction() when the NFT was transferred
          // away from the marketplace after a bid was placed but before
          // settlement — the contract clears listing.active and credits the
          // bidder via pendingReturns (PayoutQueued is emitted in the same tx).
          // Mark the listing CANCELLED and the active bid OUTBID so it
          // shows up in the bidder's claimable-refunds list. The corresponding
          // PayoutQueued event is processed separately by the existing handler.
          for (const event of defaulted) {
            const ev = event as ethers.EventLog
            const onChainListingId = Number(ev.args[0])
            const bidder = String(ev.args[1]).toLowerCase()

            const listing = await prisma.marketplaceListing.findUnique({ where: { listingId: onChainListingId } })
            if (listing) {
              await prisma.marketplaceListing.update({
                where: { listingId: onChainListingId },
                data: { status: 'CANCELLED' },
              })
              await prisma.marketplaceBid.updateMany({
                where: { listingId: listing.id, bidder, status: 'ACTIVE' },
                data: { status: 'OUTBID' },
              })
              console.log(`[MarketplaceIndexer] AuctionDefaulted: listing ${onChainListingId} → CANCELLED, bidder ${bidder.slice(0, 10)}... bid → OUTBID`)
            }
          }

          // Process OfferCreated events
          for (const event of offersCreated) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const onChainOfferId = Number(args[0])
            const tokenId = Number(args[1])
            const offerer = args[2].toLowerCase()
            const paymentToken = args[3]
            const amount = args[4].toString()
            const rawExpiry = args[5]

            const user = await prisma.user.findUnique({ where: { tokenId } })
            const username = user?.username || `#${tokenId}`

            await prisma.marketplaceOffer.upsert({
              where: { offerId: onChainOfferId },
              update: { status: 'ACTIVE' },
              create: {
                offerId: onChainOfferId,
                tokenId,
                offerer,
                paymentToken: getPaymentLabel(paymentToken),
                paymentAddress: paymentToken.toLowerCase(),
                amount,
                expiry: toSafeTimestampDate(rawExpiry, `OfferCreated(${onChainOfferId}).expiry`),
                username,
                txHash: ev.transactionHash,
              },
            })
            // Notification is created via the authenticated POST /api/marketplace/offers/notify endpoint
          }

          // Process OfferAccepted events
          for (const event of offersAccepted) {
            const ev = event as ethers.EventLog
            const args = ev.args
            const onChainOfferId = Number(args[0])
            const tokenId = Number(args[1])
            const seller = String(args[2]).toLowerCase()
            const buyer = String(args[3]).toLowerCase()
            const price = args[4].toString()
            const paymentToken = String(args[5])

            await prisma.marketplaceOffer.updateMany({
              where: { offerId: onChainOfferId, status: 'ACTIVE' },
              data: { status: 'ACCEPTED' },
            })

            // Ownership just transferred to the buyer. Any prior active listing
            // for this token is now stale (the seller no longer owns it, and
            // acceptOffer cancelled it on-chain). Cancel it so it stops appearing as live.
            await prisma.marketplaceListing.updateMany({
              where: { tokenId, status: 'ACTIVE' },
              data: { status: 'CANCELLED' },
            })

            // Notify seller and buyer. Mirrors the Sale-event SALE_SOLD/
            // SALE_BOUGHT pair above (L289-347) — an accepted offer is a
            // completed sale too, it just has no MarketplaceListing/Sale
            // row (offers aren't tied to a listing), so there's nowhere
            // else in the indexer this notification would come from.
            // Lookup is best-effort: if either party doesn't have a User
            // row on this mirror, we just skip their notification.
            //
            // If tokenId's own User row hasn't landed yet either, skip the
            // whole notification rather than falling back to `#<tokenId>`:
            // that placeholder gets frozen into actionPayload permanently
            // (nothing repairs it later, unlike MarketplaceListing.username
            // above, which has a one-shot backfill for the same shape of
            // gap). Same best-effort posture as the seller/buyer lookup
            // right below -- this event will not be replayed once the
            // block is past, so a skipped notification here is silent,
            // same as a skipped seller/buyer notification would be.
            try {
              const user = await prisma.user.findUnique({ where: { tokenId }, select: { username: true } })
              if (!user) {
                console.warn(`[Marketplace] Skipping offer acceptance notifications for offer ${onChainOfferId} — tokenId ${tokenId} has no User row yet`)
                continue
              }
              const username = user.username

              const [sellerUser, buyerUser] = await Promise.all([
                prisma.user.findFirst({
                  where: { address: { equals: seller, mode: 'insensitive' } },
                  select: { tokenId: true },
                }),
                prisma.user.findFirst({
                  where: { address: { equals: buyer, mode: 'insensitive' } },
                  select: { tokenId: true },
                }),
              ])

              const payload = {
                offerId: onChainOfferId,
                username,
                tokenId,
                price,
                paymentToken: getPaymentLabel(paymentToken),
              }

              // Idempotency: same rationale as the Sale-event pair — a
              // regressed lastBlock or DB rebuild would re-process this
              // event, and groupKey is namespaced per-offer-per-side so
              // a wash sale (seller == buyer) still gets both rows.
              const sellerGroupKey = `offer_accepted_sold_${onChainOfferId}`
              const buyerGroupKey = `offer_accepted_bought_${onChainOfferId}`

              if (sellerUser) {
                const existing = await prisma.notification.findFirst({
                  where: { type: 'SALE_SOLD', userId: sellerUser.tokenId, groupKey: sellerGroupKey },
                  select: { id: true },
                })
                if (!existing) {
                  await createNotificationWithGroup(prisma, {
                    userId: sellerUser.tokenId,
                    actorId: buyerUser?.tokenId ?? sellerUser.tokenId,
                    type: 'SALE_SOLD',
                    groupKey: sellerGroupKey,
                    actionPayload: payload,
                  })
                  console.log(`[Marketplace] Sent SALE_SOLD notification to seller tokenId=${sellerUser.tokenId} for offer ${onChainOfferId}`)
                }
              }

              if (buyerUser) {
                const existing = await prisma.notification.findFirst({
                  where: { type: 'SALE_BOUGHT', userId: buyerUser.tokenId, groupKey: buyerGroupKey },
                  select: { id: true },
                })
                if (!existing) {
                  await createNotificationWithGroup(prisma, {
                    userId: buyerUser.tokenId,
                    actorId: sellerUser?.tokenId ?? buyerUser.tokenId,
                    type: 'SALE_BOUGHT',
                    groupKey: buyerGroupKey,
                    actionPayload: payload,
                  })
                  console.log(`[Marketplace] Sent SALE_BOUGHT notification to buyer tokenId=${buyerUser.tokenId} for offer ${onChainOfferId}`)
                }
              }
            } catch (err) {
              console.warn('[Marketplace] Failed to create offer acceptance sale notifications:', err)
            }
          }

          // Process OfferCancelled events
          for (const event of offersCancelled) {
            const ev = event as ethers.EventLog
            const onChainOfferId = Number(ev.args[0])
            await prisma.marketplaceOffer.updateMany({
              where: { offerId: onChainOfferId, status: 'ACTIVE' },
              data: { status: 'CANCELLED' },
            })
          }

          // Mark expired offers
          await prisma.marketplaceOffer.updateMany({
            where: {
              status: 'ACTIVE',
              expiry: { lt: new Date() },
            },
            data: { status: 'EXPIRED' },
          })

          // Check for CawProfile transfers that invalidate listings
          const transferFilter = cawProfile.filters.Transfer()
          const transfers = await cawProfile.queryFilter(transferFilter, fromBlock, toBlock)

          for (const event of transfers) {
            const ev = event as ethers.EventLog
            const tokenId = Number(ev.args[2])
            const to = ev.args[1].toLowerCase()

            // If a listed token is transferred outside the marketplace, mark listing as cancelled
            if (to.toLowerCase() !== marketplaceAddress.toLowerCase()) {
              const activeListing = await prisma.marketplaceListing.findFirst({
                where: { tokenId, status: 'ACTIVE' },
              })
              if (activeListing) {
                const onChainOwner = to
                if (onChainOwner !== activeListing.seller.toLowerCase()) {
                  await prisma.marketplaceListing.update({
                    where: { id: activeListing.id },
                    data: { status: 'CANCELLED' },
                  })
                  console.log(`[MarketplaceIndexer] Token ${tokenId} transferred externally, listing ${activeListing.listingId} cancelled`)
                }
              }
            }
          }

          // Mark expired auctions
          await prisma.marketplaceListing.updateMany({
            where: {
              status: 'ACTIVE',
              listingType: 'ENGLISH_AUCTION',
              endTime: { lt: new Date() },
              highestBidder: null, // No bids — just expired
            },
            data: { status: 'EXPIRED' },
          })

          // Process PayoutQueued events (V2 H-15 pull-pattern)
          // Each event inserts a new pending MarketplacePayout row. The seller
          // calls withdrawPayouts() separately; we only write the fact here.
          for (const event of payoutsQueued) {
            const ev = event as ethers.EventLog
            const seller = String(ev.args[0]).toLowerCase()
            const amount = BigInt(ev.args[1].toString())
            try {
              // Idempotency: MarketplaceIndexer holds the checkpoint and
              // re-scans the WHOLE 2000-block range whenever ANY handler
              // in this poll fails (e.g. PayoutWithdrawn below) — a plain
              // .create() duplicated this row on every retry and directly
              // inflated a seller's pending-payout total in the UI.
              // @@unique([queuedTxHash, seller]) makes this an upsert: one
              // tx can queue multiple sellers (so queuedTxHash alone isn't
              // unique), but (queuedTxHash, seller) is — a single
              // PayoutQueued log for a given seller is one event. A retry
              // hits the no-op `update` branch instead of duplicating.
              await prisma.marketplacePayout.upsert({
                where: { queuedTxHash_seller: { queuedTxHash: ev.transactionHash, seller } },
                update: {},
                create: {
                  seller,
                  amount,
                  status: 'pending',
                  queuedTxHash: ev.transactionHash,
                },
              })
              console.log(`[MarketplaceIndexer] PayoutQueued: seller=${seller.slice(0, 10)}... amount=${amount.toString()} tx=${ev.transactionHash.slice(0, 10)}...`)
            } catch (err: any) {
              console.warn(`[MarketplaceIndexer] PayoutQueued upsert error:`, err.message?.slice(0, 100))
            }
          }

          // Process PayoutWithdrawn events (V2 H-15 pull-pattern)
          // Mark all pending rows for this seller as withdrawn. If the event
          // amount doesn't match the sum of pending rows, log a discrepancy.
          //
          // PayoutWithdrawn has no backfill path (unlike Deposited's manual
          // backfill script or NftTransfer's auto-rescan), so a swallowed
          // failure here strands the seller's pending payout rows as 'pending'
          // permanently. Track failures and hold the checkpoint below so the
          // range re-runs on the next poll — the same don't-advance-on-error
          // behaviour the outer poll catch already relies on.
          let payoutWithdrawnFailed = false
          for (const event of payoutsWithdrawn) {
            const ev = event as ethers.EventLog
            const seller    = String(ev.args[0]).toLowerCase()
            const recipient = String(ev.args[1]).toLowerCase()
            const amount    = BigInt(ev.args[2].toString())

            try {
              const pendingRows = await prisma.marketplacePayout.findMany({
                where: { seller, status: 'pending' },
              })

              const pendingSum = pendingRows.reduce((acc, r) => acc + r.amount, 0n)
              if (pendingSum !== amount) {
                console.warn(
                  `[MarketplaceIndexer] PayoutWithdrawn amount mismatch for seller=${seller.slice(0, 10)}...: ` +
                  `event=${amount.toString()} vs pending-sum=${pendingSum.toString()}. ` +
                  `Marking all ${pendingRows.length} pending rows withdrawn anyway.`
                )
              }

              if (pendingRows.length > 0) {
                await prisma.marketplacePayout.updateMany({
                  where: { seller, status: 'pending' },
                  data: {
                    status: 'withdrawn',
                    withdrawnAt: new Date(),
                    withdrawnTxHash: ev.transactionHash,
                    // recipient is null when seller withdraws to self (same address)
                    recipient: recipient === seller ? null : recipient,
                  },
                })
                console.log(`[MarketplaceIndexer] PayoutWithdrawn: seller=${seller.slice(0, 10)}... ${pendingRows.length} rows marked withdrawn tx=${ev.transactionHash.slice(0, 10)}...`)
              } else {
                // Can happen if the indexer missed the PayoutQueued event (e.g. first
                // run against an existing chain). Log only — not an error state.
                console.warn(`[MarketplaceIndexer] PayoutWithdrawn: no pending rows found for seller=${seller.slice(0, 10)}... (bootstrapped past PayoutQueued?) tx=${ev.transactionHash.slice(0, 10)}...`)
              }
            } catch (err: any) {
              payoutWithdrawnFailed = true
              console.error(`[MarketplaceIndexer] PayoutWithdrawn processing error for seller=${seller}:`, err.message?.slice(0, 200))
            }
          }

          if (payoutWithdrawnFailed) {
            console.warn(
              `[MarketplaceIndexer] Holding checkpoint at block ${lastBlock} (not advancing to ${toBlock}): ` +
              `one or more PayoutWithdrawn events failed to record; blocks ${fromBlock}..${toBlock} will be retried next poll.`
            )
            ctx.heartbeatDegraded('poll', 'PayoutWithdrawn failed; checkpoint held')
          } else {
            lastBlock = toBlock
            await saveLastProcessedBlock(toBlock)
            ctx.heartbeat('poll')
          }
        } catch (err) {
          console.error('[MarketplaceIndexer] Poll error:', err)
          // Auto-heal: rebuild the provider if this was a dead-connection error.
          rpc.reportError(err)
          const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200)
          ctx.heartbeatDegraded('poll', reason)
        } finally {
          if (alive) {
            pollTimer = setTimeout(poll, pollIntervalMs)
          }
        }
      }

      // Start polling
      poll()
    })()

    return {
      started,
      stop: async () => {
        alive = false
        if (pollTimer) clearTimeout(pollTimer)
      },
      stats: async () => {
        const activeListings = await prisma.marketplaceListing.count({ where: { status: 'ACTIVE' } })
        const totalSales = await prisma.marketplaceSale.count()
        return { activeListings, totalSales }
      },
    }
  },
}

async function getLastProcessedBlock(): Promise<number> {
  const data = await prisma.chainData.findUnique({ where: { key: 'marketplace_last_block' } })
  return data ? Number((data.value as any).block || 0) : 0
}

async function saveLastProcessedBlock(block: number): Promise<void> {
  await prisma.chainData.upsert({
    where: { key: 'marketplace_last_block' },
    update: { value: { block } },
    create: { key: 'marketplace_last_block', value: { block } },
  })
}
