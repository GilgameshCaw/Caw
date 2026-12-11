import { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch } from '~/api/client'
import { useMarketplaceStore, MarketplaceListing, MarketplaceSale } from '~/store/marketplaceStore'

export function useMarketplaceListings() {
  const { listingType, paymentToken, minLength, maxLength, sort } = useMarketplaceStore(s => s.filters)
  const refreshCounter = useMarketplaceStore(s => s.refreshCounter)
  const [listings, setListings] = useState<MarketplaceListing[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [offset, setOffset] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>()
  const limit = 24
  const latestRequest = useRef(0)

  const fetchListings = useCallback(async (off: number, reset: boolean, cursor?: string | null) => {
    const request = ++latestRequest.current
    setLoading(true)
    try {
      const params = new URLSearchParams({
        limit: String(limit),
        offset: String(off),
        type: listingType,
        paymentToken,
        minLength: String(minLength),
        maxLength: String(maxLength),
        sort,
        status: 'ACTIVE',
      })
      if (!reset && cursor) params.set('cursor', cursor)
      const data = await apiFetch<{ listings: MarketplaceListing[]; total: number; nextCursor?: string | null }>(
        `/api/marketplace/listings?${params}`
      )
      if (request !== latestRequest.current) return
      if (reset) {
        setListings(data.listings)
        setOffset(data.listings.length)
      } else {
        setListings(prev => [...prev, ...data.listings])
        setOffset(off + data.listings.length)
      }
      setTotal(data.total)
      setNextCursor(data.nextCursor)
    } catch (err) {
      if (request === latestRequest.current) console.error('[useMarketplace] fetch error:', err)
    } finally {
      if (request === latestRequest.current) setLoading(false)
    }
  }, [listingType, paymentToken, minLength, maxLength, sort])

  // Invalidate pending pages when the filter changes or the hook unmounts.
  useEffect(() => {
    void fetchListings(0, true)
    return () => { latestRequest.current++ }
  }, [fetchListings, refreshCounter])

  const loadMore = useCallback(() => fetchListings(offset, false, nextCursor), [fetchListings, offset, nextCursor])
  const refresh = useCallback(() => fetchListings(0, true), [fetchListings])

  // A separately deployed older API may still require offset pagination.
  const hasMore = nextCursor === undefined ? listings.length < total : nextCursor !== null
  return { listings, total, loading, loadMore, refresh, hasMore }
}

export function useMarketplaceSales() {
  const [sales, setSales] = useState<MarketplaceSale[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)

  const fetchSales = useCallback(async () => {
    setLoading(true)
    try {
      const data = await apiFetch<{ sales: MarketplaceSale[]; total: number }>(
        '/api/marketplace/sales?limit=50'
      )
      setSales(data.sales)
      setTotal(data.total)
    } catch (err) {
      console.error('[useMarketplace] sales error:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { fetchSales() }, [fetchSales])

  return { sales, total, loading, refresh: fetchSales }
}

export function useListingDetail(listingId: number | null) {
  const [listing, setListing] = useState<MarketplaceListing | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (listingId === null) { setListing(null); return }
    setLoading(true)
    apiFetch<MarketplaceListing>(`/api/marketplace/listings/${listingId}`)
      .then(setListing)
      .catch(err => console.error('[useMarketplace] detail error:', err))
      .finally(() => setLoading(false))
  }, [listingId])

  return { listing, loading }
}
