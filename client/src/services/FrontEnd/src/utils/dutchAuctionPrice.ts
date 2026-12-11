import type { MarketplaceListing } from '~/store/marketplaceStore'

export function getDutchCurrentPrice(listing: MarketplaceListing, now: number): string | null {
  if (listing.listingType !== 'DUTCH_AUCTION' || !listing.endTime || !listing.endPrice) return null

  const start = new Date(listing.startTime).getTime()
  const end = new Date(listing.endTime).getTime()
  if (now < start) return listing.startPrice
  if (now >= end) return listing.endPrice

  const startPrice = BigInt(listing.startPrice)
  const endPrice = BigInt(listing.endPrice)
  const elapsed = BigInt(now - start)
  const duration = BigInt(end - start)
  return (startPrice - (startPrice - endPrice) * elapsed / duration).toString()
}
