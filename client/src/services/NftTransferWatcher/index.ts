// src/services/NftTransferWatcher/index.ts
//
// Watches Transfer events on the L1 Names/Profile NFT contract and reactively
// updates User.address in the DB. Replaces the full-scan ownership check
// pattern that syncTokensOwnedByWallet still does just-in-time.
//
// Once this service is running, profile pickers and /user/:tokenId pages
// stay accurate without any poll-style scan of all users.
import 'dotenv/config'
import { z } from 'zod'
import { ethers } from 'ethers'
import Redis from 'ioredis'
import { makeVerifiedJsonRpcProvider, getL1HttpRpcUrl, getL1HttpRpcUrls, makeResilientHttpProvider, redactRpcUrl, type ResilientProvider } from '../../utils/rpcProvider'
import { Service } from '../../Service'
import { prisma } from '../../prismaClient'
import { CAW_NAMES_ADDRESS } from '../../abi/addresses'
import { findOrCreateUser, StaleTokenError } from '../UserService'
import { pruneTokenIdFromAllSessions } from '../../api/sessionStore'
import dmWebSocketService from '../DmService/websocket'
import { parsePokeTokenId } from '../../api/util/indexerPoke'

export interface PokeMessageHandlerDeps {
  findOrCreateUser?: (tokenId: number, opts: Record<string, unknown>) => Promise<unknown>
  now?: () => number
  maxConcurrent?: number
  staleCooldownMs?: number
  maxStaleCacheEntries?: number
  maxPokesPerMinute?: number
  rateWindowMs?: number
  logger?: Pick<Console, 'log' | 'debug' | 'warn'>
}

export function createPokeMessageHandler(deps: PokeMessageHandlerDeps = {}) {
  const runFindOrCreateUser = deps.findOrCreateUser ?? findOrCreateUser
  const now = deps.now ?? Date.now
  const maxConcurrent = deps.maxConcurrent ?? 5
  const staleCooldownMs = deps.staleCooldownMs ?? 5_000
  const maxStaleCacheEntries = deps.maxStaleCacheEntries ?? 2_000
  const maxPokesPerMinute = deps.maxPokesPerMinute ?? 60
  const rateWindowMs = deps.rateWindowMs ?? 60_000
  const logger = deps.logger ?? console

  const indexingInFlight = new Set<number>()
  const staleUntil = new Map<number, number>()
  const recentPokeTimestamps: number[] = []

  function recordStale(tokenId: number, currentNow: number) {
    staleUntil.delete(tokenId)
    if (staleUntil.size >= maxStaleCacheEntries) {
      for (const [k, exp] of staleUntil) {
        if (exp <= currentNow) staleUntil.delete(k)
      }
      while (staleUntil.size >= maxStaleCacheEntries) {
        const oldestKey = staleUntil.keys().next().value
        if (oldestKey === undefined) break
        staleUntil.delete(oldestKey)
      }
    }
    staleUntil.set(tokenId, currentNow + staleCooldownMs)
  }

  return function handlePokeMessage(message: string): void {
    const tokenId = parsePokeTokenId(message)
    if (tokenId === null) return
    if (indexingInFlight.has(tokenId)) return

    const currentNow = now()
    const blockedUntil = staleUntil.get(tokenId)
    if (blockedUntil !== undefined) {
      if (blockedUntil > currentNow) return
      staleUntil.delete(tokenId)
    }

    if (indexingInFlight.size >= maxConcurrent) return

    const windowStart = currentNow - rateWindowMs
    while (recentPokeTimestamps.length > 0 && recentPokeTimestamps[0] <= windowStart) {
      recentPokeTimestamps.shift()
    }
    if (recentPokeTimestamps.length >= maxPokesPerMinute) return

    recentPokeTimestamps.push(currentNow)
    indexingInFlight.add(tokenId)
    ;(async () => {
      try {
        await runFindOrCreateUser(tokenId, {})
        staleUntil.delete(tokenId)
        logger.log(`[NftTransferWatcher] poke: indexed tokenId=${tokenId}`)
      } catch (err: any) {
        if (err instanceof StaleTokenError) {
          recordStale(tokenId, now())
          logger.debug(`[NftTransferWatcher] poke: tokenId=${tokenId} not on chain yet — skipping`)
        } else {
          logger.warn(`[NftTransferWatcher] poke: findOrCreateUser failed for tokenId=${tokenId}:`, err?.message)
        }
      } finally {
        indexingInFlight.delete(tokenId)
      }
    })()
  }
}

const Config = z.object({
  l1RpcUrl:            z.string().optional(),
  chainId:             z.number().int().positive().default(11155111), // Sepolia today, mainnet later
  cawProfileAddress:   z.string().optional(),
  // 60s default — Transfer events on the L1 Profile NFT are rare (a mint or
  // a marketplace sale every few minutes in the busy case, hours otherwise).
  // Shorter intervals just burn eth_getLogs credits to find empty windows.
  pollIntervalMs:      z.number().int().positive().default(60_000),
  // First-run start block. Once we land #4 (per-network checkpointing) this
  // becomes redundant — discovered from the NetworkCreated event. For now it's
  // a config knob.
  startBlock:          z.number().int().optional(),
  // Max blocks per poll — guards against millions-of-logs requests if the
  // service falls far behind.
  maxBlocksPerPoll:    z.number().int().positive().default(10_000),
  redisUrl:            z.string().optional().default('redis://127.0.0.1:6379'),
})

type Config = z.infer<typeof Config>

// ERC-721 Transfer event + the CawProfile-specific nextId() view that
// tells us the highest tokenId that's ever been minted (so we can
// detect gaps left by Mint events that happened before this watcher
// started observing).
const TRANSFER_ABI = [
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  'function nextId() view returns (uint32)',
]

// Throttle the historical backfill so we don't blast the L1 RPC. Each
// missing tokenId is one ownerOf() + one usernameById() call inside
// findOrCreateUser, so a 100-token gap = ~200 RPC calls. At 10/sec we
// finish in ~10s — still bounded, doesn't trip free-tier rate limits.
const BACKFILL_BATCH_SIZE = 10
const BACKFILL_BATCH_DELAY_MS = 1000

// Re-check for gaps every N poll ticks (in addition to the once-on-start
// pass). Catches drift from poll failures we didn't notice. With the
// default 60s poll cadence, 60 ticks = 1 hour.
const BACKFILL_RECHECK_EVERY_N_POLLS = 60

// Redis key storing the last block we've processed. Interim home until the
// per-client checkpoint table lands as part of #4 in the scalability plan.
const checkpointKey = (chainId: number, contract: string) =>
  `nft-transfer-watcher:${chainId}:${contract.toLowerCase()}:last-block`

/**
 * Find every tokenId in [1..nextId-1] that's missing from the User table
 * and create the row by calling findOrCreateUser (which reads the L1
 * metadata via ownerOf + usernameById and inserts).
 *
 * Why this exists: the watcher only sees Transfer events from its
 * checkpoint forward. Any token minted *before* the watcher first
 * started (or before the checkpoint was set) never had its Mint event
 * observed and so the User row was never created. The original install
 * pulled from a chain that already had ~95 historical mints, so the API
 * returns 202 "ownership not yet indexed" forever for those tokens.
 *
 * Idempotent: re-runs are no-ops because rows already exist (cached by
 * findOrCreateUser). Throttled to BACKFILL_BATCH_SIZE per
 * BACKFILL_BATCH_DELAY_MS to avoid blasting the L1 RPC.
 *
 * Burned tokens (ownerOf reverts) are caught by findOrCreateUser as
 * StaleTokenError; we log + skip them.
 */
/**
 * Reconcile tentative DmIdentity rows for a tokenId after its on-chain
 * owner address is now known.
 *
 * When an identity-relay arrives while the local User row is absent
 * (indexer lag), the relay receiver writes the relayed walletAddress into
 * DmIdentity.relayedWalletAddress and marks the row tentative. Once
 * NftTransferWatcher writes User.address from a real Transfer event, this
 * function checks whether the recorded relayedWalletAddress matches the
 * now-authoritative address. Mismatches tombstone the row (revoked=true)
 * so future message-encrypt calls don't use a potentially-forged public key.
 *
 * Non-fatal: failures log but do not surface to the caller.
 *
 * Audit: 2026-05-22 DM-2
 */
async function reconcileDmIdentity(tokenId: number, canonicalAddress: string): Promise<void> {
  try {
    const identity = await prisma.dmIdentity.findUnique({
      where: { userId: tokenId },
      select: { relayedWalletAddress: true, revoked: true },
    })
    if (!identity || identity.revoked) return
    if (!identity.relayedWalletAddress) return // canonical local registration — no reconcile needed

    if (identity.relayedWalletAddress.toLowerCase() !== canonicalAddress.toLowerCase()) {
      await prisma.dmIdentity.update({
        where: { userId: tokenId },
        data: { revoked: true },
      })
      console.warn(
        `[NftTransferWatcher] DmIdentity reconcile: tokenId=${tokenId} REVOKED` +
        ` — relayed wallet ${identity.relayedWalletAddress} ≠ on-chain ${canonicalAddress}`,
      )
    } else {
      // Addresses match: clear the tentative flag so future re-reconciles are no-ops.
      await prisma.dmIdentity.update({
        where: { userId: tokenId },
        data: { relayedWalletAddress: null },
      })
    }
  } catch (err: any) {
    console.warn(`[NftTransferWatcher] DmIdentity reconcile failed for tokenId=${tokenId}:`, err?.message)
  }
}

// Re-entrancy guard. A backfill can take tens of seconds on a large
// gap (per-token ownerOf + usernameById RPC calls, throttled). If the
// 1-hour timer ticks before the previous backfill finishes we used to
// fire a second concurrent backfill — both would hit the same nextId()
// + per-token reads, doubling the RPC cost for nothing. Skip when
// already running.
let backfillInProgress = false

async function backfillMissingMints(contract: ethers.Contract): Promise<void> {
  if (backfillInProgress) {
    console.log('[NftTransferWatcher] backfill: skipped (previous run still in progress)')
    return
  }
  backfillInProgress = true
  try {
    return await backfillMissingMintsInner(contract)
  } finally {
    backfillInProgress = false
  }
}

async function backfillMissingMintsInner(contract: ethers.Contract): Promise<void> {
  let nextId: number
  try {
    nextId = Number(await contract.nextId())
  } catch (err: any) {
    console.warn('[NftTransferWatcher] backfill: nextId() call failed, skipping:', err?.message)
    return
  }
  const maxMintedId = nextId - 1
  if (maxMintedId < 1) return

  const known = await prisma.user.findMany({
    where:  { tokenId: { gte: 1, lte: maxMintedId } },
    select: { tokenId: true },
  })
  const knownSet = new Set(known.map(u => u.tokenId))
  const missing: number[] = []
  for (let id = 1; id <= maxMintedId; id++) {
    if (!knownSet.has(id)) missing.push(id)
  }
  if (missing.length === 0) return

  console.log(`[NftTransferWatcher] backfill: ${missing.length} missing User row(s) in [1..${maxMintedId}]; filling at ${BACKFILL_BATCH_SIZE}/${BACKFILL_BATCH_DELAY_MS}ms`)

  let filled = 0
  let burned = 0
  for (let i = 0; i < missing.length; i += BACKFILL_BATCH_SIZE) {
    const batch = missing.slice(i, i + BACKFILL_BATCH_SIZE)
    await Promise.all(batch.map(async tokenId => {
      try {
        await findOrCreateUser(tokenId)
        filled++
      } catch (err: any) {
        if (err instanceof StaleTokenError) {
          burned++  // Burned or never minted on this contract.
          return
        }
        console.warn(`[NftTransferWatcher] backfill tokenId=${tokenId} failed:`, err?.message)
      }
    }))
    if (i + BACKFILL_BATCH_SIZE < missing.length) {
      await new Promise(r => setTimeout(r, BACKFILL_BATCH_DELAY_MS))
    }
  }
  console.log(`[NftTransferWatcher] backfill: filled ${filled}, skipped ${burned} burned/missing, of ${missing.length} candidates`)
}

export const nftTransferWatcherService: Service = {
  name: 'NftTransferWatcher',

  validateConfig(cfg: unknown) {
    const result = Config.safeParse(cfg)
    return result.success
      ? []
      : result.error.errors.map(e => new Error(`ZodError: ${e.message}`))
  },

  start(configParam: unknown, ctx: import('../../Service').HeartbeatContext) {
    const cfg = Config.parse(configParam)
    // Steady-state watchdog window: 3x the poll interval, at least 2 minutes.
    // Widened while the retry backoff is sleeping — see the finally block of
    // the poll loop.
    const steadyPollTimeoutMs = Math.max(cfg.pollIntervalMs * 3, 120_000)
    let declaredPollTimeoutMs = steadyPollTimeoutMs
    ctx.declareLoop('poll', declaredPollTimeoutMs)

    const rpcUrl = getL1HttpRpcUrl(cfg.l1RpcUrl)
    const contractAddress = cfg.cawProfileAddress || CAW_NAMES_ADDRESS
    const redis = new Redis(cfg.redisUrl)

    // Separate subscriber connection — ioredis connections in subscriber mode
    // cannot run normal commands. Subscribe to the poke channel so the API
    // can trigger an immediate targeted index without waiting for the poll cycle.
    const subscriber = new Redis(cfg.redisUrl)
    const handlePokeMessage = createPokeMessageHandler()

    subscriber.subscribe('caw:index-token', (err) => {
      if (err) {
        console.warn('[NftTransferWatcher] Failed to subscribe to caw:index-token:', err.message)
        return
      }
      console.log('[NftTransferWatcher] Listening on caw:index-token for reactive pokes')
    })

    subscriber.on('message', (_channel: string, message: string) => {
      handlePokeMessage(message)
    })

    let alive = true
    let pollTimer: ReturnType<typeof setTimeout> | null = null

    const started = (async () => {
      if (!rpcUrl) throw new Error('[NftTransferWatcher] No L1 RPC URL configured')
      await prisma.$connect()

      const expectedL1ChainId = process.env.L1_CHAIN_ID ? Number(process.env.L1_CHAIN_ID) : cfg.chainId
      // Probe once for a clear chainId error at startup, then run on a self-healing
      // provider so a degraded L1 RPC rebuilds itself instead of wedging the poll
      // loop forever (2026-07-10 incident). Provider + contract are re-derived from
      // rpc.get() each tick; connection errors call rpc.reportError() to rebuild.
      await makeVerifiedJsonRpcProvider(rpcUrl, expectedL1ChainId)
      const rpc: ResilientProvider = makeResilientHttpProvider(
        getL1HttpRpcUrls(cfg.l1RpcUrl), expectedL1ChainId, { label: 'NftTransferWatcher/L1' },
      )
      let provider = rpc.get()
      let contract = new ethers.Contract(contractAddress, TRANSFER_ABI, provider)
      console.log(`[NftTransferWatcher] Started — contract=${contractAddress}, chainId=${expectedL1ChainId}, rpc=${redactRpcUrl(rpcUrl)}`)

      // Resolve start block from checkpoint, then configured startBlock, then
      // current head (never scan from 0 — blockchain-wide scans are never
      // what you want for this use case).
      const cpKey = checkpointKey(cfg.chainId, contractAddress)
      let lastBlock: number
      const cp = await redis.get(cpKey)
      if (cp) {
        lastBlock = parseInt(cp, 10)
        console.log(`[NftTransferWatcher] Resuming from checkpoint block ${lastBlock}`)
      } else if (cfg.startBlock !== undefined) {
        lastBlock = cfg.startBlock
        console.log(`[NftTransferWatcher] No checkpoint — starting from configured startBlock ${lastBlock}`)
      } else {
        lastBlock = await provider.getBlockNumber()
        console.log(`[NftTransferWatcher] No checkpoint — starting from current head ${lastBlock}`)
      }

      // Set true at the end of a poll if more blocks remain right now (we hit
      // the per-poll cap). Drives the catch-up scheduling in `finally`.
      let behindAfterPoll = false
      // Consecutive record-failure count. Drives an exponential backoff on the
      // retry cadence (see the anyFailed branch and the setTimeout in finally):
      // poll × 2^(n-1), capped at 5 min.
      let consecutiveFailures = 0

      // Tick counter so we can run the gap-backfill periodically (every
      // BACKFILL_RECHECK_EVERY_N_POLLS ticks) in addition to the
      // once-on-start pass kicked off below.
      let pollTick = 0

      // Kick off the once-on-start backfill async — don't block the first
      // poll behind it. The poll loop processes new Transfer events
      // independently; both writers race to insert the same rows for
      // tokens minted right around startup, but findOrCreateUser uses
      // an upsert + per-tokenId cache so both paths are idempotent.
      backfillMissingMints(contract).catch(err => {
        console.warn('[NftTransferWatcher] startup backfill failed:', err?.message || err)
      })

      const poll = async () => {
        if (!alive) return
        behindAfterPoll = false
        // Re-derive from the resilient handle each tick so a mid-outage rebuild
        // swaps in a live provider without restarting the service.
        provider = rpc.get()
        contract = new ethers.Contract(contractAddress, TRANSFER_ABI, provider)
        try {
          const currentBlock = await provider.getBlockNumber()
          if (currentBlock > lastBlock) {
            const fromBlock = lastBlock + 1
            const toBlock = Math.min(currentBlock, fromBlock + cfg.maxBlocksPerPoll - 1)
            behindAfterPoll = toBlock < currentBlock

            const events = await contract.queryFilter(
              contract.filters.Transfer(),
              fromBlock,
              toBlock,
            )

            if (events.length > 0) {
              console.log(`[NftTransferWatcher] Processing ${events.length} Transfer event(s) in blocks ${fromBlock}..${toBlock}`)
            }

            let anyFailed = false
            for (const ev of events) {
              const args = (ev as ethers.EventLog).args
              if (!args) continue
              const fromAddr = (args[0] as string).toLowerCase()
              const toAddr = (args[1] as string).toLowerCase()
              const tokenId = Number(args[2])

              // Tier 3 of the "RPC out of API request handlers" refactor:
              // /api/users/by-token, /api/auth/verify, etc. now return 202 on
              // a DB miss instead of falling back to RPC. That means THIS
              // service is the authoritative path for getting fresh-mint and
              // post-transfer User rows into the DB. If we skip rows that
              // don't yet exist, the API loops forever on 202.
              //
              // For Transfer-from-zero (mint), call findOrCreateUser to read
              // the L1 metadata (owner + username) and create the row. For
              // a regular transfer, update the address; if the row is missing
              // (we joined the chain late), fall back to findOrCreateUser to
              // backfill it.
              try {
                const isMint = fromAddr === '0x0000000000000000000000000000000000000000'
                const user = await prisma.user.findUnique({ where: { tokenId } })

                if (!user) {
                  if (isMint) {
                    console.log(`[NftTransferWatcher] Mint detected — creating User row for tokenId=${tokenId} owner=${toAddr}`)
                  } else {
                    console.log(`[NftTransferWatcher] Transfer for unindexed tokenId=${tokenId} (joined late) — backfilling`)
                  }
                  try {
                    // For fresh mints, start at onboardingStep=0 so the
                    // operator goes through the welcome stepper. Without
                    // this, findOrCreateUser defaults to step=5 (complete)
                    // and the watcher races ahead of /api/users/ensure to
                    // create the row, which then makes WelcomePage redirect
                    // straight to /home. Late-join transfers stay at the
                    // default — the user is established, no welcome flow.
                    await findOrCreateUser(tokenId, isMint ? { onboardingStep: 0 } : {})
                  } catch (err: any) {
                    if (err instanceof StaleTokenError) {
                      // Token doesn't exist on the L1 contract this watcher is
                      // pointed at — old deployment, ignore.
                      console.warn(`[NftTransferWatcher] tokenId=${tokenId} not on current L1 contract — skipping`)
                      continue
                    }
                    throw err
                  }
                  // findOrCreateUser writes the L1 owner; if the latest event
                  // says someone else now owns it, apply that on top.
                  const refreshed = await prisma.user.findUnique({ where: { tokenId } })
                  if (refreshed && refreshed.address.toLowerCase() !== toAddr) {
                    await prisma.user.update({
                      where: { tokenId },
                      data: { address: toAddr },
                    })
                    // Reconcile any tentative DmIdentity row now that we have
                    // a canonical address. Fire-and-forget — non-fatal.
                    reconcileDmIdentity(tokenId, toAddr).catch(() => {})
                    // Prune stale session authorizations: any session that
                    // signed in as the previous owner still has this tokenId
                    // in authorizedTokenIds and would otherwise be allowed
                    // through token-scoped requireAuth checks. Failures
                    // here are non-fatal — the per-route owner re-check
                    // (where present) is the second line of defense.
                  }
                } else if (user.address.toLowerCase() !== toAddr) {
                  console.log(`[NftTransferWatcher] tokenId=${tokenId} transferred: ${user.address} → ${toAddr}`)
                  await prisma.user.update({
                    where: { tokenId },
                    data: { address: toAddr },
                  })
                  // Reconcile any tentative DmIdentity row now that address changed.
                  reconcileDmIdentity(tokenId, toAddr).catch(() => {})
                }
                // Unconditional, idempotent prune: runs even when the address guard above
                // skips the update (e.g. a previous attempt committed the address update
                // but failed inside prune). prune is a safe no-op delete on already-pruned
                // tokens, so re-running it on rescans is harmless.
                try {
                  const n = await pruneTokenIdFromAllSessions(tokenId)
                  if (n > 0) console.log(`[NftTransferWatcher] Pruned tokenId=${tokenId} from ${n} stale session(s)`)
                  dmWebSocketService.disconnectUser(tokenId, 'token transferred')
                } catch (err: any) {
                  console.warn(`[NftTransferWatcher] Session prune failed for tokenId=${tokenId}:`, err?.message)
                }
              } catch (err: any) {
                anyFailed = true
                console.warn(`[NftTransferWatcher] Failed to apply transfer for tokenId=${tokenId}:`, err?.message)
              }
            }

            if (anyFailed) {
              console.warn(`[NftTransferWatcher] Holding checkpoint at block ${fromBlock - 1} — event(s) failed to apply, will retry`)
              consecutiveFailures++
            } else {
              lastBlock = toBlock
              await redis.set(cpKey, String(lastBlock))
              consecutiveFailures = 0
            }
          }
          ctx.heartbeat('poll')

          // Periodic gap re-check. Cheap when there are no gaps (one
          // nextId() RPC + one indexed count from the User table); only
          // does the per-token loop if drift is detected. Fire-and-
          // forget so a stuck backfill doesn't block the next poll.
          pollTick++
          if (pollTick % BACKFILL_RECHECK_EVERY_N_POLLS === 0) {
            backfillMissingMints(contract).catch(err => {
              console.warn('[NftTransferWatcher] periodic backfill failed:', err?.message || err)
            })
          }
        } catch (err: any) {
          console.error('[NftTransferWatcher] Poll error:', err?.message || err)
          // Auto-heal: if this was a dead-connection error, rebuild the provider
          // so the next tick runs on a fresh socket instead of the zombie one.
          rpc.reportError(err)
        } finally {
          // Drain quickly when behind: if the last poll hit the per-tick cap,
          // more blocks remain right now — schedule the next pass on a short
          // delay instead of sleeping the full interval. Why: a multi-day
          // downtime leaves the checkpoint tens of thousands of blocks behind,
          // and at 10k blocks per 60s tick we'd take ~5 min to catch up —
          // long enough for a marketplace buy to stay invisible to the
          // indexer after the user has refreshed the page.
          if (!alive) return
          let delay = behindAfterPoll ? 250 : cfg.pollIntervalMs
          if (consecutiveFailures > 0) {
            delay = Math.min(cfg.pollIntervalMs * 2 ** (consecutiveFailures - 1), 300_000)
            console.log(`[NftTransferWatcher] Backing off for ${delay}ms (consecutiveFailures=${consecutiveFailures})`)
          }
          // Keep the watchdog window ahead of the sleep we are about to take.
          // The backoff reaches 300s, past the 180s steady-state timeout at the
          // default interval, so a deliberate wait was being reported as a hang
          // and the service restarted while it was behaving correctly.
          //
          // Only re-declare when the value changes. declareLoop also resets the
          // heartbeat clock, and on the throwing path (the catch above does not
          // reach the heartbeat in the try body and does not increment
          // consecutiveFailures) this value is unchanged, so a poll that keeps
          // throwing stays detectable — against whatever window the last
          // apply-failure run left declared, since consecutiveFailures only
          // resets on success.
          const wantPollTimeoutMs = Math.max(delay * 2, steadyPollTimeoutMs)
          if (wantPollTimeoutMs !== declaredPollTimeoutMs) {
            declaredPollTimeoutMs = wantPollTimeoutMs
            ctx.declareLoop('poll', wantPollTimeoutMs)
          }
          pollTimer = setTimeout(poll, delay)
        }
      }

      poll()
    })()

    return {
      started,
      async stop() {
        alive = false
        if (pollTimer) clearTimeout(pollTimer)
        await Promise.all([redis.quit(), subscriber.quit()])
      },
      async stats() {
        const cpKey = checkpointKey(cfg.chainId, contractAddress)
        const cp = await redis.get(cpKey)
        return `last processed block: ${cp ?? '(none)'}`
      },
    }
  },
}
