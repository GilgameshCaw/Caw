import { create } from 'zustand'
import { getPublicClient } from '@wagmi/core'
import { sepolia } from 'wagmi/chains'
import { wagmiConfig } from '~/config/Web3Provider'
import { readRegistryInstances } from './readRegistryInstances'
import { NETWORK_MANAGER_ADDRESS } from '~/../../../abi/addresses'
import { API_HOST } from '~/api/client'

export interface Instance {
  instanceId: number
  networkId: number
  owner: string
  apiUrl: string
  validatorAddress: string
  active: boolean
}

interface InstanceState {
  instances: Instance[]
  isLoading: boolean
  error: string | null
  lastFetchedAt: number | null
  /** Which discovery tier produced the current instance list. Useful for
   *  debugging in DevTools — `localStorage` means we haven't refreshed
   *  yet this session, `api` means at least one peer is reachable. */
  loadedFrom: 'localStorage' | 'api' | 'chain' | null
  /** The API host that last successfully responded */
  activeApiHost: string | null
  setActiveApiHost: (host: string) => void
  fetchInstances: (networkId: number) => Promise<void>
  getActiveInstances: () => Instance[]
  getApiHosts: () => string[]
}

// Refresh threshold: if we have an in-memory copy newer than this, skip
// the network. The localStorage tier ignores this — it always returns
// what's persisted, even on a brand-new session (instant first render).
const FRESH_THRESHOLD_MS = 10 * 60 * 1000  // 10 minutes

// Chain-fallback circuit breaker. A full history scan may need many
// eth_getLogs on L1; if the API tier is genuinely broken we'd otherwise
// fire that on every fetchInstances tick forever. Suppress chain
// fallback for an hour after a successful chain run — by then we've got
// the data in localStorage anyway, and the next API attempt has had
// time to recover.
const CHAIN_FALLBACK_COOLDOWN_MS = 60 * 60 * 1000
const successAt = new Map<number, number>()
let selectedNetwork: number | null = null
let generation = 0
export function getDiscoveryGeneration() { return generation }
let pending: Promise<void> | null = null
let retry: ReturnType<typeof setTimeout> | undefined
const INITIAL_RETRY_MS = 5000
let retryDelay = INITIAL_RETRY_MS

// localStorage tier: cached peer list survives across sessions. Key is
// scoped by networkId so a multi-client browser doesn't blend lists.
const LS_KEY = (networkId: number) => `caw:instances:${networkId}`
const LS_FRESH_THRESHOLD_MS = 60 * 60 * 1000  // 1h — accept stale data on bootstrap, refresh in background

interface PersistedCache {
  instances: Instance[]
  fetchedAt: number
}

function loadFromLocalStorage(networkId: number): PersistedCache | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(LS_KEY(networkId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as PersistedCache
    if (!parsed?.instances || !Array.isArray(parsed.instances)) return null
    if (!parsed.instances.every(i => i?.networkId === networkId)) return null
    return parsed
  } catch {
    return null
  }
}

function saveToLocalStorage(networkId: number, instances: Instance[]) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(LS_KEY(networkId), JSON.stringify({
      instances,
      fetchedAt: Date.now(),
    } satisfies PersistedCache))
  } catch {
    // quota / private mode — fail silently, in-memory cache still works
  }
}

/**
 * Drop on-chain instance entries whose apiUrl is unusable from this
 * browser. The InstanceRegistry is permissionless, so anyone can
 * register an instance with a localhost / dev-port URL during testing
 * — and that entry stays on chain forever. Without this filter, every
 * apiFetch / broadcast / WS connect attempt eventually hits those
 * URLs and either fails (CORS, network unreachable) or — much worse —
 * ends up routing prod traffic through a developer's localhost dev
 * server.
 *
 * Rules (all must pass):
 *   - URL is a syntactically valid http/https URL
 *   - hostname isn't loopback (localhost / 127.* / ::1 / 0.0.0.0)
 *   - if the page itself is served over https, the apiUrl must be
 *     https too (mixed-content would be blocked anyway, but logging
 *     it makes the reason visible in DevTools)
 *
 * Returns the filtered list. Logs the dropped entries once per call
 * so a misregistered instance is debuggable from the console.
 */
function filterUsableInstances(instances: Instance[]): Instance[] {
  if (typeof window === 'undefined') return instances
  const pageIsHttps = window.location.protocol === 'https:'
  const dropped: { reason: string; apiUrl: string; instanceId: number }[] = []
  const ok: Instance[] = []
  for (const inst of instances) {
    let url: URL
    try {
      url = new URL(inst.apiUrl)
    } catch {
      dropped.push({ reason: 'invalid URL', apiUrl: inst.apiUrl, instanceId: inst.instanceId })
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      dropped.push({ reason: `bad protocol ${url.protocol}`, apiUrl: inst.apiUrl, instanceId: inst.instanceId })
      continue
    }
    const host = url.hostname
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('127.')
    ) {
      dropped.push({ reason: 'loopback host', apiUrl: inst.apiUrl, instanceId: inst.instanceId })
      continue
    }
    if (pageIsHttps && url.protocol === 'http:') {
      dropped.push({ reason: 'mixed content (http apiUrl on https page)', apiUrl: inst.apiUrl, instanceId: inst.instanceId })
      continue
    }
    ok.push(inst)
  }
  if (dropped.length > 0) {
    console.warn(`[InstanceStore] dropped ${dropped.length} unusable instance(s):`, dropped)
  }
  return ok
}

/**
 * Fetch peer list from a CAW node's /api/instances endpoint. Returns
 * null on any failure (network, non-200, malformed body) so the caller
 * can fall through to the next tier without special-casing.
 */
async function fetchFromApi(host: string, networkId: number): Promise<Instance[] | null> {
  if (!host) return null
  const url = `${host}/api/instances?networkId=${networkId}`
  const ctrl = new AbortController()
  const timeout = setTimeout(() => ctrl.abort(), 5000)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) return null
    const data = await res.json()
    if (!Array.isArray(data?.instances)) return null
    if (data.networkId != null && Number(data.networkId) !== networkId) return null
    if (data.instances.some((i: any) => !i || Number(i.networkId ?? data.networkId) !== networkId)) return null
    return data.instances.map((i: any) => ({
      instanceId: Number(i.instanceId),
      networkId: Number(data.networkId ?? networkId),
      owner: String(i.owner ?? ''),
      apiUrl: String(i.apiUrl ?? ''),
      validatorAddress: String(i.validatorAddress ?? ''),
      active: i.active !== false,
    } satisfies Instance))
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Try every host we know about until one's /api/instances responds. We
 * walk in priority order:
 *   1. The currently-configured VITE_API_HOST (if set).
 *   2. Whatever apiUrls were already in the in-memory store (peers we
 *      discovered in a prior session via localStorage).
 * Returns the first successful response — caller falls through to chain
 * scan if we got nothing.
 */
async function fetchFromAnyApi(
  primaryHost: string | null,
  knownHosts: string[],
  networkId: number,
): Promise<Instance[] | null> {
  const tried = new Set<string>()
  const candidates: string[] = []
  if (primaryHost) candidates.push(primaryHost)
  for (const h of knownHosts) {
    if (h && !tried.has(h)) candidates.push(h)
  }
  for (const host of candidates) {
    if (tried.has(host)) continue
    tried.add(host)
    const result = await fetchFromApi(host, networkId)
    if (result?.length) {
      const usable = filterUsableInstances(result)
      if (usable.length) return usable
    }
  }
  return null
}

async function fetchFromChain(networkId: number): Promise<Instance[] | null> {
  try {
    const publicClient = getPublicClient(wagmiConfig, { chainId: sepolia.id })
    if (!publicClient) return null
    return await readRegistryInstances(publicClient, NETWORK_MANAGER_ADDRESS, networkId)
  } catch (err: any) {
    console.warn('[InstanceStore] chain fetch failed:', err?.message)
    return null
  }
}

export const useInstanceStore = create<InstanceState>((set, get) => ({
  instances: [],
  isLoading: false,
  error: null,
  lastFetchedAt: null,
  loadedFrom: null,
  activeApiHost: null,
  setActiveApiHost: (host: string) => {
    // A request sent before a network switch can finish after the switch.
    if (!host || host === API_HOST || (typeof window !== 'undefined' && host === window.location.origin) ||
        get().instances.some(peer => peer.active && peer.apiUrl === host)) {
      set({ activeApiHost: host })
    }
  },

  fetchInstances: (networkId: number) => {
    if (selectedNetwork !== networkId) {
      selectedNetwork = networkId
      generation++
      clearTimeout(retry)
      retry = undefined
      retryDelay = INITIAL_RETRY_MS
      pending = null
      set({ instances: [], activeApiHost: null, lastFetchedAt: null, loadedFrom: null, error: null, isLoading: false })
    }
    if (pending) return pending
    if (retry !== undefined) return Promise.resolve()
    const ticket = generation
    const state = get()

    // In-memory cache: if we refreshed recently for this networkId, skip.
    if (
      state.lastFetchedAt &&
      Date.now() - state.lastFetchedAt < FRESH_THRESHOLD_MS &&
      state.instances.length > 0 &&
      state.instances[0]?.networkId === networkId
    ) {
      return Promise.resolve()
    }

    const refresh = async () => {
      if (ticket !== generation) return
      // Tier 1: localStorage. Always populates the store immediately if a
      // cached entry exists, so the FE has a peer list to render with on
      // boot. We then fall through to a network refresh in the background.
      const ls = loadFromLocalStorage(networkId)
      if (ls && ls.instances.length > 0) {
        set({
          instances: filterUsableInstances(ls.instances),
          loadedFrom: 'localStorage',
          lastFetchedAt: Date.now() - LS_FRESH_THRESHOLD_MS, // mark stale so the network refresh below proceeds
        })
      }

      set({ isLoading: true, error: null })

      // Tier 2: /api/instances on any known node. Try the configured
      // primary first, then any peer apiUrls we already know about. Even
      // a single round-trip beats a chain scan.
      //
      // When VITE_API_HOST is empty (the default for self-hosted
      // installs — operators don't have to configure it), the page is
      // served from the same node that hosts /api/instances. Use the
      // current origin as the primary so we still hit the API tier on
      // cold-start. Without this fallback every fresh tab burned a
      // chain scan (~15 eth_getLogs on L1) just to find the peer it
      // was already loaded from.
      const originHost = (API_HOST || (typeof window !== 'undefined' ? window.location.origin : '')) || null
      const knownHosts = (ls?.instances ?? state.instances).map(i => i.apiUrl).filter(Boolean)
      const fromApi = await fetchFromAnyApi(originHost, knownHosts, networkId)
      if (ticket !== generation) return
      if (fromApi) {
        retryDelay = INITIAL_RETRY_MS
        set({
          instances: fromApi,
          loadedFrom: 'api',
          lastFetchedAt: Date.now(),
          isLoading: false,
          error: null,
        })
        saveToLocalStorage(networkId, fromApi)
        return
      }

      // Tier 3: chain scan via viem. Slow on cold start (chunked walk
      // back from head) but works without ANY working CAW node — the
      // scenario for a static-hosted FE on a fresh browser. Gated by a
      // 1h cooldown so an unreachable API tier doesn't fire chain scans
      // on every tick: one successful chain run populates localStorage,
      // then we coast on that until either the API recovers or the
      // cooldown elapses.
      if (ls && Date.now() - (successAt.get(networkId) ?? 0) < CHAIN_FALLBACK_COOLDOWN_MS) {
        set({
          isLoading: false,
          error: 'API tier failed; chain fallback on cooldown. Using cached instances.',
        })
        return
      }
      const fromChain = await fetchFromChain(networkId)
      if (ticket !== generation) return
      if (fromChain) {
        successAt.set(networkId, Date.now())
        retryDelay = INITIAL_RETRY_MS
        const filtered = filterUsableInstances(fromChain)
        set({
          instances: filtered,
          loadedFrom: 'chain',
          lastFetchedAt: Date.now(),
          isLoading: false,
          error: null,
        })
        saveToLocalStorage(networkId, filtered)
        return
      }

      set({
        isLoading: false,
        error: 'All discovery tiers failed (localStorage / API / chain). Using stale cache if available.',
      })
      retry = setTimeout(() => {
        if (ticket !== generation) return
        retry = undefined
        void get().fetchInstances(networkId)
      }, retryDelay)
      retryDelay = Math.min(60000, retryDelay * 2)
    }
    pending = Promise.resolve().then(refresh).finally(() => {
      if (ticket === generation) pending = null
    })
    return pending
  },

  getActiveInstances: () => {
    return get().instances.filter(i => i.active)
  },

  /**
   * Returns ordered list of API hosts for failover.
   * VITE_API_HOST (if set) is always first. On-chain instances follow.
   */
  getApiHosts: () => {
    const active = get().instances.filter(i => i.active)
    const hosts = active.map(i => i.apiUrl)

    // If VITE_API_HOST is set, ensure it's first (deduplicated)
    if (API_HOST) {
      const filtered = hosts.filter(h => h !== API_HOST)
      return [API_HOST, ...filtered]
    }

    return hosts
  },
}))
