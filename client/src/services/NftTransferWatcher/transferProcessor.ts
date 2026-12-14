// src/services/NftTransferWatcher/transferProcessor.ts
//
// Canonical-owner-verified processing for L1 ERC-721 Transfer event batches.
// Prevents historical Transfer rescans from rewinding User.address or revoking
// a current owner's DmIdentity, propagates reconcileDmIdentity failures so the
// checkpoint is held for retry, and isolates session pruning from WS disconnect.

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

export interface TransferEventLike {
  args?: readonly unknown[]
}

export interface DmIdentityRepo {
  findUnique(args: {
    where: { userId: number }
    select: { relayedWalletAddress: true; revoked: true }
  }): Promise<{ relayedWalletAddress: string | null; revoked: boolean } | null>
  update(args: {
    where: { userId: number }
    data: { revoked?: boolean; relayedWalletAddress?: string | null }
  }): Promise<unknown>
}

export interface TransferProcessorDeps {
  findUserByTokenId: (tokenId: number) => Promise<{ address: string } | null>
  findOrCreateUser: (tokenId: number, opts: { onboardingStep?: number }) => Promise<unknown>
  isStaleTokenError: (err: unknown) => boolean
  resolveCanonicalOwner: (tokenId: number) => Promise<string>
  updateUserAddress: (tokenId: number, address: string) => Promise<unknown>
  dmIdentity: DmIdentityRepo
  pruneTokenIdFromAllSessions: (tokenId: number) => Promise<number>
  disconnectUser: (tokenId: number, reason: string) => void
  log?: (message: string) => void
  warn?: (message: string) => void
}

/**
 * Reconciles a tentative DmIdentity row against the canonical on-chain owner.
 * Propagates DB errors to the caller so the poll loop holds the checkpoint
 * and retries on the next tick.
 */
export async function reconcileDmIdentity(
  dmIdentity: DmIdentityRepo,
  tokenId: number,
  canonicalAddress: string,
  warn: (message: string) => void = console.warn,
): Promise<void> {
  const identity = await dmIdentity.findUnique({
    where: { userId: tokenId },
    select: { relayedWalletAddress: true, revoked: true },
  })
  if (!identity || identity.revoked) return
  if (!identity.relayedWalletAddress) return

  if (identity.relayedWalletAddress.toLowerCase() !== canonicalAddress.toLowerCase()) {
    await dmIdentity.update({
      where: { userId: tokenId },
      data: { revoked: true },
    })
    warn(
      `[NftTransferWatcher] DmIdentity reconcile: tokenId=${tokenId} REVOKED` +
      ` — relayed wallet ${identity.relayedWalletAddress} ≠ on-chain ${canonicalAddress}`,
    )
  } else {
    await dmIdentity.update({
      where: { userId: tokenId },
      data: { relayedWalletAddress: null },
    })
  }
}

interface TokenTransferSummary {
  isMint: boolean
  latestToAddr: string
  sawTransfer: boolean
  eventCount: number
}

const ERC721_NONEXISTENT_TOKEN_SELECTOR = '0x7e273289'
const NONEXISTENT_TOKEN_RE = /nonexistent|invalid token|erc721nonexistenttoken/i

export function isNonexistentTokenRevert(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as {
    code?: unknown
    data?: unknown
    reason?: unknown
    shortMessage?: unknown
    message?: unknown
    info?: { error?: { message?: unknown } }
  }
  if (e.code !== 'CALL_EXCEPTION') return false
  if (typeof e.data === 'string' && e.data.toLowerCase().startsWith(ERC721_NONEXISTENT_TOKEN_SELECTOR)) {
    return true
  }
  const candidates = [e.reason, e.shortMessage, e.message, e.info?.error?.message]
  for (const field of candidates) {
    if (typeof field === 'string' && NONEXISTENT_TOKEN_RE.test(field.toLowerCase())) {
      return true
    }
  }
  return false
}

/**
 * Processes a batch of Transfer events from a single poll window.
 * Groups events per tokenId so multi-hop transfers (including same-block
 * transfers and Alice -> Bob -> Alice round-trips) are reconciled cleanly
 * against L1 ownerOf(tokenId) without skipping intermediate session/WS
 * invalidation.
 */
export async function processTransferEventsBatch(
  events: readonly TransferEventLike[],
  deps: TransferProcessorDeps,
): Promise<{ anyFailed: boolean }> {
  const log = deps.log ?? console.log
  const warn = deps.warn ?? console.warn

  const byToken = new Map<number, TokenTransferSummary>()
  for (const ev of events) {
    const args = ev.args
    if (!args) continue
    const fromAddr = String(args[0]).toLowerCase()
    const toAddr = String(args[1]).toLowerCase()
    const tokenId = Number(args[2])
    const isMint = fromAddr === ZERO_ADDRESS
    const isOwnershipChange = fromAddr !== toAddr

    const existing = byToken.get(tokenId)
    if (existing) {
      existing.isMint = existing.isMint || isMint
      existing.latestToAddr = toAddr
      existing.sawTransfer = existing.sawTransfer || isOwnershipChange
      if (isOwnershipChange) existing.eventCount++
    } else {
      byToken.set(tokenId, {
        isMint,
        latestToAddr: toAddr,
        sawTransfer: isOwnershipChange,
        eventCount: isOwnershipChange ? 1 : 0,
      })
    }
  }

  let anyFailed = false
  for (const [tokenId, summary] of byToken.entries()) {
    try {
      const user = await deps.findUserByTokenId(tokenId)

      if (!user) {
        if (summary.isMint) {
          log(`[NftTransferWatcher] Mint detected — creating User row for tokenId=${tokenId} owner=${summary.latestToAddr}`)
        } else {
          log(`[NftTransferWatcher] Transfer for unindexed tokenId=${tokenId} (joined late) — backfilling`)
        }
        try {
          await deps.findOrCreateUser(tokenId, summary.isMint ? { onboardingStep: 0 } : {})
        } catch (err: unknown) {
          if (deps.isStaleTokenError(err)) {
            warn(`[NftTransferWatcher] tokenId=${tokenId} not on current L1 contract — skipping`)
            continue
          }
          throw err
        }
        // findOrCreateUser already queries L1 ownerOf(tokenId) and writes the
        // current canonical owner. Do NOT overwrite it with historical event toAddr.
        const refreshed = await deps.findUserByTokenId(tokenId)
        if (refreshed) {
          await reconcileDmIdentity(deps.dmIdentity, tokenId, refreshed.address.toLowerCase(), warn)
        }
      } else if (user.address.toLowerCase() !== summary.latestToAddr || summary.eventCount > 1) {
        // Verify canonical on-chain owner before mutating User.address or
        // revoking DmIdentity so historical rescans cannot rewind ownership.
        let canonicalOwner: string
        try {
          canonicalOwner = (await deps.resolveCanonicalOwner(tokenId)).toLowerCase()
        } catch (err: unknown) {
          if (isNonexistentTokenRevert(err) || deps.isStaleTokenError(err)) {
            warn(`[NftTransferWatcher] ownerOf reverted for tokenId=${tokenId} (burned/non-existent) — skipping`)
            continue
          }
          throw err
        }
        if (user.address.toLowerCase() !== canonicalOwner) {
          log(`[NftTransferWatcher] tokenId=${tokenId} transferred: ${user.address} → ${canonicalOwner}`)
          await deps.updateUserAddress(tokenId, canonicalOwner)
          await reconcileDmIdentity(deps.dmIdentity, tokenId, canonicalOwner, warn)
        }
      } else if (summary.sawTransfer) {
        // User.address already matches summary.latestToAddr (e.g. a previous
        // tick committed User.address before reconcileDmIdentity failed).
        // Re-run idempotent reconcileDmIdentity against the current owner.
        await reconcileDmIdentity(deps.dmIdentity, tokenId, user.address.toLowerCase(), warn)
      }

      if (summary.sawTransfer) {
        try {
          const n = await deps.pruneTokenIdFromAllSessions(tokenId)
          if (n > 0) log(`[NftTransferWatcher] Pruned tokenId=${tokenId} from ${n} stale session(s)`)
        } catch (err: any) {
          warn(`[NftTransferWatcher] Session prune failed for tokenId=${tokenId}: ${err?.message ?? err}`)
        }

        try {
          deps.disconnectUser(tokenId, 'token transferred')
        } catch (err: any) {
          warn(`[NftTransferWatcher] WS disconnect failed for tokenId=${tokenId}: ${err?.message ?? err}`)
        }
      }
    } catch (err: any) {
      anyFailed = true
      warn(`[NftTransferWatcher] Failed to apply transfer for tokenId=${tokenId}: ${err?.message ?? err}`)
    }
  }

  return { anyFailed }
}
