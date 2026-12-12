// src/services/ChainSyncService/l2EventHandlers.ts
// Handlers for CawNamesL2 events (SessionCreated, SessionRevoked, Authenticated).
// Separated from index.ts so DB failure handling and cursor-hold semantics
// can be tested without spinning up RPC providers or Prisma.

export interface L2EventHandlerDeps {
  db: {
    sessionKey: {
      findUnique: (args: any) => Promise<any>
      upsert: (args: any) => Promise<any>
      updateMany: (args: any) => Promise<any>
    }
    user: {
      findFirst: (args: any) => Promise<any>
    }
    txQueue: {
      updateMany: (args: any) => Promise<{ count: number }>
      findMany: (args: any) => Promise<Array<{ id: any; signedTx: any; payload: any }>>
      update: (args: any) => Promise<any>
    }
    networkAuth: {
      upsert: (args: any) => Promise<any>
    }
  }
  verifyTypedData: (
    domain: any,
    types: Record<string, any>,
    value: Record<string, any>,
    signature: any,
  ) => string
}

export interface L2EventItem {
  ev: any
  kind: 'created' | 'revoked' | 'authed'
}

export const MAX_PG_BIGINT = (1n << 63n) - 1n // 9223372036854775807n (PostgreSQL INT8 max)

/**
 * Returns true for permanent DB data/validation errors (e.g. out-of-range value
 * or Prisma client validation failure) that would fail identically on every
 * retry and wedge the cursor forever. Transient connection errors, FK errors
 * (P2003), and unknown errors return false so the cursor is held for retry.
 */
export function isPermanentDbDataError(err: any): boolean {
  return err?.code === 'P2020' || err?.name === 'PrismaClientValidationError'
}

// PrismaClientValidationError can also stem from an implementation bug rather
// than bad on-chain data; emit a distinct CRITICAL log format so log monitoring
// reliably alerts on any skipped event instead of blending into transient errors.
function logNonRetryableDbError(handlerName: string, eventId: string, err: any): void {
  console.error(
    `[ChainSync:L2Events] CRITICAL: skipping non-retryable DB error in ${handlerName} (${eventId}) [name=${err?.name ?? 'unknown'}, code=${err?.code ?? 'none'}]:`,
    err?.message ?? err,
  )
}

export async function handleSessionCreated(args: any, deps: L2EventHandlerDeps): Promise<boolean> {
  const owner = String(args.owner).toLowerCase()
  const sessionAddress = String(args.sessionKey).toLowerCase()
  const rawExpiry = BigInt(args.expiry?.toString() || '0')
  const expiry = rawExpiry > MAX_PG_BIGINT ? MAX_PG_BIGINT : rawExpiry
  if (rawExpiry > MAX_PG_BIGINT) {
    console.warn(`[ChainSync:L2Events] Clamping session expiry ${rawExpiry} to MAX_PG_BIGINT (${MAX_PG_BIGINT}) for ${owner}/${sessionAddress}`)
  }
  const scopeBitmap = Number(args.scopeBitmap)
  const spendLimit = String(args.spendLimit?.toString() || '0')
  const perActionTipRate = String(args.perActionTipRate?.toString() || '0')

  try {
    const existing = await deps.db.sessionKey.findUnique({
      where: { ownerAddress_sessionAddress: { ownerAddress: owner, sessionAddress } },
    })
    const isSameSessionReplay =
      existing != null &&
      existing.expiry === expiry &&
      existing.scopeBitmap === scopeBitmap &&
      existing.spendLimit === spendLimit &&
      existing.perActionTipRate === perActionTipRate

    await deps.db.sessionKey.upsert({
      where: { ownerAddress_sessionAddress: { ownerAddress: owner, sessionAddress } },
      update: isSameSessionReplay
        ? { lastSyncedAt: new Date() }
        : {
            expiry,
            scopeBitmap,
            spendLimit,
            perActionTipRate,
            revokedAt: null,      // re-creating a session clears any prior revocation
            spent: '0',           // new session starts with zero spent
            lastSyncedAt: new Date(),
          },
      create: {
        ownerAddress: owner,
        sessionAddress,
        expiry,
        scopeBitmap,
        spendLimit,
        perActionTipRate,
        lastSyncedAt: new Date(),
      },
    })

    // Clear any TxQueue rows held on `pendingQuickSignTxHash` for this
    // (owner, sessionKey) pair: the session has now landed on L2 and the
    // validator can simulate them on the next tick. Mirror of how the
    // PendingMintDeposit watcher clears `pendingDepositTxHash`. Since
    // TxQueue has no owner-address column, key off the matched SessionKey
    // row's tokenId chain (User.address → User.tokenId → TxQueue.senderId).
    try {
      const user = await deps.db.user.findFirst({
        where: { address: owner },
        select: { tokenId: true },
      })
      if (user?.tokenId) {
        const cleared = await deps.db.txQueue.updateMany({
          where: {
            senderId: user.tokenId,
            pendingQuickSignTxHash: { not: null },
          },
          data: {
            pendingQuickSignTxHash: null,
            // If the row is sitting in waiting_for_deposit purely because of the
            // session leg, promote it back so the validator picks it up.
            // (Rows held for both deposit + session will keep the deposit hold;
            // we only null the session-side flag here.)
          },
        })
        if (cleared.count > 0) {
          console.log(`[ChainSync:L2Events] Cleared pendingQuickSignTxHash on ${cleared.count} TxQueue rows for senderId=${user.tokenId}`)
        }
        // If any of those rows are still in waiting_for_deposit but have no
        // pendingDepositTxHash (i.e. they were held for session only), promote
        // them back to pending now.
        const promoted = await deps.db.txQueue.updateMany({
          where: {
            senderId: user.tokenId,
            status: 'waiting_for_deposit',
            pendingDepositTxHash: null,
            pendingQuickSignTxHash: null,
          },
          data: { status: 'pending', reason: null },
        })
        if (promoted.count > 0) {
          console.log(`[ChainSync:L2Events] Promoted ${promoted.count} session-held rows back to pending for senderId=${user.tokenId}`)
        }

        // Recovery: if a previous DataCleaner / Validator sweep already
        // failed a TxQueue row because the session timeout elapsed BEFORE
        // we indexed this SessionCreated event, the row's signedTx is
        // still valid (the signer matches the session that just landed).
        // Recover it by recomputing the signer from the stored payload
        // and unfailing any matching rows.
        const failedRows = await deps.db.txQueue.findMany({
          where: {
            senderId: user.tokenId,
            status: 'failed',
            reason: { startsWith: 'Quick Sign session did not register' },
          },
          select: { id: true, signedTx: true, payload: true },
        })
        for (const row of failedRows) {
          let signer: string
          try {
            const payload = row.payload as any
            const { data, domain, types } = payload ?? {}
            if (!data || !domain || !types?.ActionData) continue
            signer = deps.verifyTypedData(
              domain,
              { ActionData: types.ActionData },
              data,
              row.signedTx,
            ).toLowerCase()
          } catch {
            // Bad signature / payload — leave the row failed.
            continue
          }
          if (signer !== sessionAddress) continue
          // Match — the row was signed by the session that just landed.
          await deps.db.txQueue.update({
            where: { id: row.id },
            data: {
              status: 'pending',
              reason: null,
              pendingQuickSignTxHash: null,
            },
          })
          console.log(`[ChainSync:L2Events] Recovery: unfailed TxQueue ${row.id} (signer ${signer} matches newly-landed session)`)
        }
      }
    } catch (err: any) {
      if (isPermanentDbDataError(err)) {
        logNonRetryableDbError('handleSessionCreated/txQueueRecovery', `owner=${owner}, session=${sessionAddress}`, err)
        return true
      }
      console.error(`[ChainSync:L2Events] Failed to clear pendingQuickSignTxHash for ${owner}:`, err.message)
      return false
    }
  } catch (err: any) {
    if (isPermanentDbDataError(err)) {
      logNonRetryableDbError('handleSessionCreated', `owner=${owner}, session=${sessionAddress}`, err)
      return true
    }
    console.error(`[ChainSync:L2Events] Failed to upsert SessionKey for ${owner}/${sessionAddress}:`, err.message)
    return false
  }

  return true
}

export async function handleSessionRevoked(args: any, deps: L2EventHandlerDeps): Promise<boolean> {
  const owner = String(args.owner).toLowerCase()
  const sessionAddress = String(args.sessionKey).toLowerCase()
  try {
    await deps.db.sessionKey.updateMany({
      where: { ownerAddress: owner, sessionAddress, revokedAt: null },
      data: { revokedAt: new Date(), lastSyncedAt: new Date() },
    })
  } catch (err: any) {
    if (isPermanentDbDataError(err)) {
      logNonRetryableDbError('handleSessionRevoked', `owner=${owner}, session=${sessionAddress}`, err)
      return true
    }
    console.error(`[ChainSync:L2Events] Failed to revoke SessionKey for ${owner}/${sessionAddress}:`, err.message)
    return false
  }
  return true
}

export async function handleAuthenticated(args: any, deps: L2EventHandlerDeps): Promise<boolean> {
  // V2: event field is cawClientId (kept for compatibility); maps to networkId
  const networkId = Number(args.cawClientId ?? args.networkId)
  const tokenId = Number(args.tokenId)
  try {
    await deps.db.networkAuth.upsert({
      where: { networkId_tokenId: { networkId, tokenId } },
      update: { authenticated: true, lastSyncedAt: new Date() },
      create: { networkId, tokenId, authenticated: true, lastSyncedAt: new Date() },
    })
  } catch (err: any) {
    if (isPermanentDbDataError(err)) {
      logNonRetryableDbError('handleAuthenticated', `networkId=${networkId}, tokenId=${tokenId}`, err)
      return true
    }
    console.error(`[ChainSync:L2Events] Failed to upsert NetworkAuth for ${networkId}/${tokenId}:`, err.message)
    return false
  }
  return true
}

export async function processL2EventBatch(
  combined: L2EventItem[],
  deps: L2EventHandlerDeps,
): Promise<boolean> {
  for (const { ev, kind } of combined) {
    const args = (ev as any).args
    if (!args) continue
    let ok = true
    if (kind === 'created') ok = await handleSessionCreated(args, deps)
    else if (kind === 'revoked') ok = await handleSessionRevoked(args, deps)
    else if (kind === 'authed') ok = await handleAuthenticated(args, deps)
    if (!ok) return false
  }
  return true
}

export type L2EventChunkStage = 'getLogs' | 'eventProcessing' | 'checkpoint'

export interface SyncL2EventChunkDeps {
  fetchEvents: (cursor: number, toBlock: number) => Promise<L2EventItem[]>
  processBatch: (combined: L2EventItem[]) => Promise<boolean>
  saveCheckpoint: (toBlock: number) => Promise<void>
  onRpcError: (err: any) => void
  logger?: Pick<Console, 'warn' | 'error'>
}

export interface SyncL2EventChunkResult {
  ok: boolean
  eventCount: number
  failedStage?: L2EventChunkStage
}

/**
 * Execute one L2 event chunk with explicit stage tracking so failures in
 * event processing or checkpoint persistence are not misreported as getLogs
 * RPC failures and do not trigger unnecessary RPC provider rebuilds.
 */
export async function syncL2EventChunk(
  cursor: number,
  toBlock: number,
  deps: SyncL2EventChunkDeps,
): Promise<SyncL2EventChunkResult> {
  const logger = deps.logger ?? console
  let stage: L2EventChunkStage = 'getLogs'
  try {
    const combined = await deps.fetchEvents(cursor, toBlock)

    stage = 'eventProcessing'
    const ok = await deps.processBatch(combined)
    if (!ok) {
      logger.warn(
        `[ChainSync:L2Events] DB error processing chunk ${cursor}-${toBlock}; holding cursor at ${cursor - 1} for retry`,
      )
      return { ok: false, eventCount: 0, failedStage: 'eventProcessing' }
    }

    stage = 'checkpoint'
    await deps.saveCheckpoint(toBlock)

    return { ok: true, eventCount: combined.length }
  } catch (err: any) {
    const detail = err?.message?.slice(0, 200) ?? err
    if (stage === 'getLogs') {
      logger.error(`[ChainSync:L2Events] getLogs failed for range ${cursor}-${toBlock}:`, detail)
      deps.onRpcError(err)
    } else if (stage === 'eventProcessing') {
      logger.error(`[ChainSync:L2Events] event processing failed for range ${cursor}-${toBlock}:`, detail)
    } else {
      logger.error(`[ChainSync:L2Events] checkpoint persistence failed for range ${cursor}-${toBlock}:`, detail)
    }
    return { ok: false, eventCount: 0, failedStage: stage }
  }
}
