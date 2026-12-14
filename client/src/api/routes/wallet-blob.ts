// api/routes/wallet-blob.ts
//
// Server-stored encrypted backup blob (#217, layered recovery). Stores ONLY the
// Argon2id-encrypted ciphertext envelope; the vault password is never sent to
// or stored by the server. Two layers of the recovery model live here:
//   - server copy (convenience): POST stores it, GET retrieves it gated by a
//     passkey assertion (the same on-chain verify as /api/auth/verify-passkey).
//   - email backstop (durable): POST can also email the ciphertext via Resend.
//
// The download copy is FE-only (a file save) and needs no server route.

import { Router, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import { prisma } from '../../prismaClient'
import {
  issuePasskeyChallenge,
  consumePasskeyChallenge,
  verifyPasskeyAssertionOnChain,
} from '../util/passkeyVerify'
import {
  sendRecoveryBackupEmail,
  isMailerConfigured,
  isUsingSendmailFallback,
} from '../util/resendMailer'
import { extractSession } from '../middleware/auth'

const router = Router()

/**
 * Obfuscate an email for logs — keep the first char of the local part and the
 * domain, mask the rest: "alice@example.com" → "a***@example.com". The user
 * asked that we not store/expose their email; this keeps logs debuggable
 * (which domain bounced) without printing the full address. Never log the raw
 * string anywhere.
 */
function maskEmail(email: string): string {
  const at = email.indexOf('@')
  if (at <= 0) return '***'
  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  const head = local[0]
  return `${head}${'*'.repeat(Math.max(1, local.length - 1))}@${domain}`
}

const blobWriteLimit = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many backup requests. Try again shortly.' },
})
const blobReadLimit = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many backup retrieval attempts. Try again shortly.' },
})

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/
const HEX32_RE = /^0x[0-9a-fA-F]{64}$/

/**
 * POST /api/wallet/blob
 * Store (upsert) the encrypted backup blob for an owner address, and optionally
 * email it as the durable backstop. Body:
 *   { address, blob, email? }
 * `blob` is the BackupBlob JSON envelope (ciphertext only). No auth: the blob is
 * ciphertext and keyed by the owner's own address; storing it grants no access
 * (retrieval is passkey-gated). `username` is used only for the email copy text.
 */
router.post('/blob', blobWriteLimit, async (req, res) => {
  try {
    const { address, blob, email, username } = req.body || {}
    if (typeof address !== 'string' || !ADDR_RE.test(address)) {
      res.status(400).json({ error: 'Invalid address' })
      return
    }
    if (typeof blob !== 'string' || blob.length < 2 || blob.length > 100_000) {
      res.status(400).json({ error: 'Invalid blob' })
      return
    }
    // Sanity: must be JSON with a ciphertext field (don't store arbitrary data).
    try {
      const parsed = JSON.parse(blob)
      if (!parsed || typeof parsed.ciphertext !== 'string') {
        res.status(400).json({ error: 'Blob is not a valid encrypted backup envelope' })
        return
      }
    } catch {
      res.status(400).json({ error: 'Blob must be JSON' })
      return
    }

    const addr = address.toLowerCase()
    const emailStr = typeof email === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
      ? email.trim()
      : null

    // We DO NOT persist the email. It is used transiently to send the backstop
    // and then discarded — "we don't store your email, it's only for backup".
    // WalletBlob.email is therefore always written null.
    await prisma.walletBlob.upsert({
      where: { address: addr },
      create: { address: addr, blob, email: null },
      update: { blob, email: null },
    })

    // Durable backstop: email the ciphertext if an email was provided and a mail
    // transport exists (Resend, or the opt-in local sendmail fallback). Non-fatal
    // — the server copy + download still exist. `usedFallback` tells the FE to
    // warn the user to check spam (bare-VPS mail often lands there). The email
    // address is only ever logged masked.
    // Sanitize username before it reaches the mailer: it ends up in the
    // attachment filename, which is written into a MIME Content-Disposition
    // header on the sendmail path. This route is unauthenticated, so an
    // unsanitized username could inject CRLF + extra headers (e.g. Bcc:) that
    // `sendmail -t` would honor. Restrict to the same charset the sponsor route
    // enforces on usernames; fall back to a safe literal otherwise.
    const safeUsername =
      typeof username === 'string' && /^[a-z0-9]{1,32}$/.test(username) ? username : 'there'

    let emailed = false
    let usedFallback = false
    // Report transport availability + per-send failure separately so the FE can
    // tell "email isn't set up on this server" (→ tell the user to download)
    // apart from "transport is up but THIS send failed" (→ let them retry).
    // Without this split the FE showed the terminal "Email backup isn't
    // available" copy for a transient send hiccup even though Resend was live.
    const mailerConfigured = isMailerConfigured()
    let emailError = false
    if (emailStr && mailerConfigured) {
      const r = await sendRecoveryBackupEmail({
        to: emailStr,
        username: safeUsername,
        blobJson: blob,
      })
      emailed = r.ok
      usedFallback = r.ok && isUsingSendmailFallback()
      if (!r.ok) {
        emailError = true
        console.warn(`[wallet-blob] recovery email to ${maskEmail(emailStr)} failed (non-fatal):`, r.error)
      }
    }

    res.json({ ok: true, emailed, usedFallback, mailerConfigured, emailError })
  } catch (error) {
    console.error('POST /api/wallet/blob error:', error)
    res.status(500).json({ error: 'Failed to store backup' })
  }
})

/**
 * POST /api/wallet/blob/prf
 * Store (upsert) the PRF-wrapped backup blob for an owner address. Same trust
 * model as /blob: ciphertext keyed by the owner's own address, no auth (storing
 * grants no access — the server cannot decrypt it, and retrieval is
 * passkey-gated). Requires the password blob row to already exist (the PRF blob
 * is a fast-unlock ADDITION, never the sole copy). Body: { address, prfBlob }.
 */
router.post('/blob/prf', blobWriteLimit, async (req, res) => {
  try {
    // Writes EITHER the DM prfBlob OR the Quick Sign sessionPrfBlob (or both).
    // Both are PRF-wrapped ciphertext keyed by the owner address; both are
    // passkey-gated on WRITE so nobody can overwrite a victim's blob to DoS their
    // no-password DM unlock / session roaming.
    const { address, prfBlob, sessionPrfBlob, challenge, signature } = req.body || {}
    if (typeof address !== 'string' || !ADDR_RE.test(address)) {
      res.status(400).json({ error: 'Invalid address' })
      return
    }
    if (prfBlob === undefined && sessionPrfBlob === undefined) {
      res.status(400).json({ error: 'Nothing to store: provide prfBlob and/or sessionPrfBlob' })
      return
    }
    const isValidPrfEnvelope = (raw: unknown): boolean => {
      if (typeof raw !== 'string' || raw.length < 2 || raw.length > 100_000) return false
      try {
        const p = JSON.parse(raw)
        return !!p && p.version === 2 && p.kdf === 'prf' && typeof p.ciphertext === 'string'
      } catch { return false }
    }
    if (prfBlob !== undefined && !isValidPrfEnvelope(prfBlob)) {
      res.status(400).json({ error: 'prfBlob is not a valid PRF envelope' })
      return
    }
    if (sessionPrfBlob !== undefined && !isValidPrfEnvelope(sessionPrfBlob)) {
      res.status(400).json({ error: 'sessionPrfBlob is not a valid PRF envelope' })
      return
    }
    const addr = address.toLowerCase()
    const user = await prisma.user.findFirst({
      where: { address: { equals: address, mode: 'insensitive' } },
      select: { tokenId: true, address: true },
    })
    if (!user) {
      res.status(404).json({ error: 'No profile for that address' })
      return
    }

    // Two authorization modes:
    //  (A) SESSION-AUTHED FIRST-WRITE (no challenge/signature): the caller holds a
    //      valid login session authorized for THIS address, AND the field(s) being
    //      written don't exist yet. Used ONLY at onboarding to enrol the PRF blob
    //      captured in the mint-permit passkey touch — no second Face ID. It CANNOT
    //      overwrite an existing blob (that's the DoS the passkey gate protects),
    //      and it's still authenticated (the user is logged in). Falls back to (B).
    //  (B) PASSKEY-GATED WRITE (challenge+signature): required for any OVERWRITE and
    //      whenever no session is present. Unchanged.
    const hasPasskeyProof = typeof challenge === 'string' && typeof signature === 'string'

    if (!hasPasskeyProof) {
      // (A) session-authed first-write.
      await extractSession(req)
      const authedAddresses = (req.sessionData?.authorizedAddresses || []).map(a => a.toLowerCase())
      const authedTokenIds = req.sessionData?.authorizedTokenIds || []
      const sessionAuthorized = authedAddresses.includes(addr) || authedTokenIds.includes(user.tokenId)
      if (!sessionAuthorized) {
        res.status(401).json({ error: 'A passkey signature or an authorized session is required.' })
        return
      }
      // The row must already exist (the password blob is uploaded pre-mint).
      const existing = await prisma.walletBlob.findUnique({
        where: { address: addr },
        select: { address: true },
      })
      if (!existing) {
        res.status(404).json({ error: 'No backup stored for this account yet.' })
        return
      }
      // First-write ONLY, ATOMICALLY: the session path may NEVER overwrite an
      // existing blob (overwrite must go through the passkey gate — that's the DoS
      // the gate protects). Guard the write with `<field> IS NULL` inside a single
      // updateMany so two concurrent first-writes can't both pass a separate
      // existence check and last-writer-wins (audit 2026-07-11 MEDIUM/TOCTOU).
      const data: { prfBlob?: string; sessionPrfBlob?: string } = {}
      const nullGuard: { prfBlob?: null; sessionPrfBlob?: null } = {}
      if (prfBlob !== undefined) { data.prfBlob = prfBlob; nullGuard.prfBlob = null }
      if (sessionPrfBlob !== undefined) { data.sessionPrfBlob = sessionPrfBlob; nullGuard.sessionPrfBlob = null }
      const result = await prisma.walletBlob.updateMany({
        where: { address: addr, ...nullGuard },
        data,
      })
      if (result.count === 0) {
        // The field(s) already exist → this is an overwrite attempt on the session
        // path. Refuse; the client must use the passkey-gated path.
        res.status(409).json({ error: 'PRF blob already exists; overwrite requires a passkey signature.' })
        return
      }
      res.json({ ok: true })
      return
    }

    // (B) Passkey-gate the WRITE (same shape as /blob/retrieve).
    if (!HEX32_RE.test(challenge)) {
      res.status(400).json({ error: 'Invalid challenge' })
      return
    }
    if (!/^0x[0-9a-fA-F]+$/.test(signature)) {
      res.status(400).json({ error: 'Invalid signature' })
      return
    }
    // Consume the challenge atomically (one-shot) before the on-chain verify.
    const fresh = await consumePasskeyChallenge(user.tokenId, challenge)
    if (!fresh) {
      res.status(400).json({ error: 'Challenge expired or not found. Request a new one.' })
      return
    }
    let valid: boolean
    try {
      valid = await verifyPasskeyAssertionOnChain(user.address, challenge as `0x${string}`, signature as `0x${string}`)
    } catch (e) {
      console.error('[wallet-blob] prf-write on-chain verify failed (infra):', e)
      res.status(503).json({ error: 'Could not verify passkey right now. Please try again.' })
      return
    }
    if (!valid) {
      res.status(401).json({ error: 'Passkey signature did not validate for this account.' })
      return
    }

    // Only attach to an existing row — the password blob must already be the
    // durable copy. update() throws if the row is absent; treat that as 404.
    const data: { prfBlob?: string; sessionPrfBlob?: string } = {}
    if (prfBlob !== undefined) data.prfBlob = prfBlob
    if (sessionPrfBlob !== undefined) data.sessionPrfBlob = sessionPrfBlob
    try {
      await prisma.walletBlob.update({ where: { address: addr }, data })
    } catch {
      res.status(404).json({ error: 'No backup stored for this account yet.' })
      return
    }
    res.json({ ok: true })
  } catch (error) {
    console.error('POST /api/wallet/blob/prf error:', error)
    res.status(500).json({ error: 'Failed to store PRF backup' })
  }
})

export interface PostDmBlobDeps {
  findUser: (address: string) => Promise<{ tokenId: number; address: string } | null>
  extractSession: (req: Request) => Promise<void>
  findWalletBlob: (addr: string) => Promise<{ address: string } | null>
  updateManyWalletBlob: (
    where: { address: string; dmBlob?: null; dmPrfBlob?: null },
    data: { dmBlob?: string; dmPrfBlob?: string },
  ) => Promise<{ count: number }>
  consumeChallenge: (tokenId: number, challenge: string) => Promise<boolean>
  verifyPasskey: (ownerAddress: string, challenge: `0x${string}`, signature: `0x${string}`) => Promise<boolean>
  updateWalletBlob: (addr: string, data: { dmBlob?: string; dmPrfBlob?: string }) => Promise<unknown>
}

const defaultPostDmBlobDeps: PostDmBlobDeps = {
  findUser: (address) =>
    prisma.user.findFirst({
      where: { address: { equals: address, mode: 'insensitive' } },
      select: { tokenId: true, address: true },
    }),
  extractSession,
  findWalletBlob: (addr) =>
    prisma.walletBlob.findUnique({
      where: { address: addr },
      select: { address: true },
    }),
  updateManyWalletBlob: (where, data) =>
    prisma.walletBlob.updateMany({ where, data }),
  consumeChallenge: consumePasskeyChallenge,
  verifyPasskey: verifyPasskeyAssertionOnChain,
  updateWalletBlob: (addr, data) =>
    prisma.walletBlob.update({ where: { address: addr }, data }),
}

/**
 * POST /api/wallet/blob/dm
 * Store DM E2EE root seed envelopes (dmBlob and/or dmPrfBlob), decoupled from
 * the ecdsaFallback recovery key blob. Mirrors POST /api/wallet/blob/prf's
 * dual-auth model:
 *   (A) Session-authed first-write (atomic IS NULL guard; 409 on overwrite)
 *   (B) Passkey-gated overwrite (one-shot challenge + on-chain assertion verify)
 */
export function createPostDmBlobHandler(deps: PostDmBlobDeps = defaultPostDmBlobDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const { address, dmBlob, dmPrfBlob, challenge, signature } = req.body || {}
      if (typeof address !== 'string' || !ADDR_RE.test(address)) {
        res.status(400).json({ error: 'Invalid address' })
        return
      }
      if (dmBlob === undefined && dmPrfBlob === undefined) {
        res.status(400).json({ error: 'Nothing to store: provide dmBlob and/or dmPrfBlob' })
        return
      }
      if (dmBlob !== undefined) {
        if (typeof dmBlob !== 'string' || dmBlob.length < 2 || dmBlob.length > 100_000) {
          res.status(400).json({ error: 'dmBlob is not a valid encrypted backup envelope' })
          return
        }
        try {
          const p = JSON.parse(dmBlob)
          if (
            !p ||
            typeof p.ciphertext !== 'string' ||
            typeof p.pubkeyAddress !== 'string' ||
            !ADDR_RE.test(p.pubkeyAddress)
          ) {
            res.status(400).json({ error: 'dmBlob is not a valid encrypted backup envelope' })
            return
          }
        } catch {
          res.status(400).json({ error: 'dmBlob must be JSON' })
          return
        }
      }
      const isValidPrfEnvelope = (raw: unknown): boolean => {
        if (typeof raw !== 'string' || raw.length < 2 || raw.length > 100_000) return false
        try {
          const p = JSON.parse(raw)
          return !!p && p.version === 2 && p.kdf === 'prf' && typeof p.ciphertext === 'string'
        } catch {
          return false
        }
      }
      if (dmPrfBlob !== undefined && !isValidPrfEnvelope(dmPrfBlob)) {
        res.status(400).json({ error: 'dmPrfBlob is not a valid PRF envelope' })
        return
      }

      const addr = address.toLowerCase()
      const user = await deps.findUser(address)
      if (!user) {
        res.status(404).json({ error: 'No profile for that address' })
        return
      }

      const hasPasskeyProof = typeof challenge === 'string' && typeof signature === 'string'

      if (!hasPasskeyProof) {
        // (A) Session-authed first-write
        await deps.extractSession(req)
        const authedAddresses = (req.sessionData?.authorizedAddresses || []).map(a => a.toLowerCase())
        const authedTokenIds = req.sessionData?.authorizedTokenIds || []
        const sessionAuthorized = authedAddresses.includes(addr) || authedTokenIds.includes(user.tokenId)
        if (!sessionAuthorized) {
          res.status(401).json({ error: 'A passkey signature or an authorized session is required.' })
          return
        }
        const existing = await deps.findWalletBlob(addr)
        if (!existing) {
          res.status(404).json({ error: 'No backup stored for this account yet.' })
          return
        }
        const data: { dmBlob?: string; dmPrfBlob?: string } = {}
        const nullGuard: { dmBlob?: null; dmPrfBlob?: null } = {}
        if (dmBlob !== undefined) { data.dmBlob = dmBlob; nullGuard.dmBlob = null }
        if (dmPrfBlob !== undefined) { data.dmPrfBlob = dmPrfBlob; nullGuard.dmPrfBlob = null }
        const result = await deps.updateManyWalletBlob(
          { address: addr, ...nullGuard },
          data,
        )
        if (result.count === 0) {
          res.status(409).json({ error: 'DM blob already exists; overwrite requires a passkey signature.' })
          return
        }
        res.json({ ok: true })
        return
      }

      // (B) Passkey-gated overwrite
      if (!HEX32_RE.test(challenge)) {
        res.status(400).json({ error: 'Invalid challenge' })
        return
      }
      if (!/^0x[0-9a-fA-F]+$/.test(signature)) {
        res.status(400).json({ error: 'Invalid signature' })
        return
      }
      const fresh = await deps.consumeChallenge(user.tokenId, challenge)
      if (!fresh) {
        res.status(400).json({ error: 'Challenge expired or not found. Request a new one.' })
        return
      }
      let valid: boolean
      try {
        valid = await deps.verifyPasskey(
          user.address,
          challenge as `0x${string}`,
          signature as `0x${string}`,
        )
      } catch (e) {
        console.error('[wallet-blob] dm-write on-chain verify failed (infra):', e)
        res.status(503).json({ error: 'Could not verify passkey right now. Please try again.' })
        return
      }
      if (!valid) {
        res.status(401).json({ error: 'Passkey signature did not validate for this account.' })
        return
      }

      const data: { dmBlob?: string; dmPrfBlob?: string } = {}
      if (dmBlob !== undefined) data.dmBlob = dmBlob
      if (dmPrfBlob !== undefined) data.dmPrfBlob = dmPrfBlob
      try {
        await deps.updateWalletBlob(addr, data)
      } catch {
        res.status(404).json({ error: 'No backup stored for this account yet.' })
        return
      }
      res.json({ ok: true })
    } catch (error) {
      console.error('POST /api/wallet/blob/dm error:', error)
      res.status(500).json({ error: 'Failed to store DM backup' })
    }
  }
}

router.post('/blob/dm', blobWriteLimit, createPostDmBlobHandler())

/**
 * POST /api/wallet/blob/challenge
 * Issue a server-generated challenge for passkey-gated blob retrieval. The blob
 * is keyed by address, but the passkey is enrolled at the owner SmartEOA — so
 * we challenge by tokenId (resolved from address) to reuse the verify-passkey
 * on-chain check. Body: { address }.
 */
router.post('/blob/challenge', blobReadLimit, async (req, res) => {
  try {
    const { address } = req.body || {}
    if (typeof address !== 'string' || !ADDR_RE.test(address)) {
      res.status(400).json({ error: 'Invalid address' })
      return
    }
    const user = await prisma.user.findFirst({
      where: { address: { equals: address, mode: 'insensitive' } },
      select: { tokenId: true },
    })
    if (!user) {
      res.status(404).json({ error: 'No profile for that address' })
      return
    }
    const challenge = await issuePasskeyChallenge(user.tokenId)
    res.json({ challenge })
  } catch (error) {
    console.error('POST /api/wallet/blob/challenge error:', error)
    res.status(500).json({ error: 'Failed to issue challenge' })
  }
})

/**
 * POST /api/wallet/blob/retrieve
 * Retrieve the stored blob, gated by a passkey assertion over the challenge.
 * Body: { address, challenge, signature }. Verifies the WebAuthn assertion
 * on-chain against the owner SmartEOA, then returns the ciphertext blob. The
 * client still needs the vault password to decrypt it.
 */
router.post('/blob/retrieve', blobReadLimit, async (req, res) => {
  try {
    const { address, challenge, signature } = req.body || {}
    if (typeof address !== 'string' || !ADDR_RE.test(address)) {
      res.status(400).json({ error: 'Invalid address' })
      return
    }

    const addr = address.toLowerCase()
    const user = await prisma.user.findFirst({
      where: { address: { equals: address, mode: 'insensitive' } },
      select: { tokenId: true, address: true },
    })
    if (!user) {
      res.status(404).json({ error: 'No profile for that address' })
      return
    }

    // Two auth modes (same shape as POST /blob/prf):
    //  (A) SESSION-AUTHED READ (no challenge/signature): a valid login session
    //      authorized for THIS address. Used to reuse a PRF secret captured in a
    //      PRECEDING passkey touch (sign-in) so DM-unlock + QS-roam restore with
    //      no extra Face ID. The returned blobs are opaque ciphertext the server
    //      can't decrypt, so a session read leaks nothing a signed-in owner
    //      shouldn't have.
    //  (B) PASSKEY-GATED READ (challenge+signature): unchanged.
    const hasPasskeyProof = typeof challenge === 'string' && typeof signature === 'string'

    if (!hasPasskeyProof) {
      await extractSession(req)
      const authedAddresses = (req.sessionData?.authorizedAddresses || []).map(a => a.toLowerCase())
      const authedTokenIds = req.sessionData?.authorizedTokenIds || []
      if (!(authedAddresses.includes(addr) || authedTokenIds.includes(user.tokenId))) {
        res.status(401).json({ error: 'A passkey signature or an authorized session is required.' })
        return
      }
      // fall through to the row read below
    } else {
      if (!HEX32_RE.test(challenge)) {
        res.status(400).json({ error: 'Invalid challenge' })
        return
      }
      if (!/^0x[0-9a-fA-F]+$/.test(signature)) {
        res.status(400).json({ error: 'Invalid signature' })
        return
      }
      // Consume the challenge atomically (one-shot) before the on-chain call.
      const fresh = await consumePasskeyChallenge(user.tokenId, challenge)
      if (!fresh) {
        res.status(400).json({ error: 'Challenge expired or not found. Request a new one.' })
        return
      }
      let valid: boolean
      try {
        valid = await verifyPasskeyAssertionOnChain(user.address, challenge as `0x${string}`, signature as `0x${string}`)
      } catch (e) {
        console.error('[wallet-blob] on-chain verify failed (infra):', e)
        res.status(503).json({ error: 'Could not verify passkey right now. Please try again.' })
        return
      }
      if (!valid) {
        res.status(401).json({ error: 'Passkey signature did not validate for this account.' })
        return
      }
    }

    const row = await prisma.walletBlob.findUnique({ where: { address: addr } })
    if (!row) {
      res.status(404).json({ error: 'No backup stored for this account.' })
      return
    }
    // Return the PRF-wrapped blob and decoupled DM blobs too when present.
    res.json(formatWalletBlobRetrieveResponse(row))
  } catch (error) {
    console.error('POST /api/wallet/blob/retrieve error:', error)
    res.status(500).json({ error: 'Failed to retrieve backup' })
  }
})

export function formatWalletBlobRetrieveResponse(row: {
  blob: string
  prfBlob?: string | null
  sessionPrfBlob?: string | null
  dmBlob?: string | null
  dmPrfBlob?: string | null
  version?: number
}) {
  return {
    blob: row.blob,
    prfBlob: row.prfBlob ?? null,
    sessionPrfBlob: row.sessionPrfBlob ?? null,
    dmBlob: row.dmBlob ?? null,
    dmPrfBlob: row.dmPrfBlob ?? null,
    version: row.version ?? 1,
  }
}

export interface PutWalletBlobTx {
  walletBlob: {
    findUnique: (args: {
      where: { address: string }
      select: { blob: true; prfBlob: true; dmBlob: true; dmPrfBlob: true; version: true }
    }) => Promise<{
      blob: string
      prfBlob: string | null
      dmBlob: string | null
      dmPrfBlob: string | null
      version: number
    } | null>
    create: (args: {
      data: { address: string; blob: string; dmBlob?: string; version: number; email: null }
    }) => Promise<unknown>
    updateMany: (args: {
      where: {
        address: string
        blob: string
        dmBlob: string | null
        dmPrfBlob: string | null
        version: number
      }
      data: {
        blob: string
        email: null
        version: number
        dmBlob?: string
        dmPrfBlob?: string
      }
    }) => Promise<{ count: number }>
  }
}

export interface PutWalletBlobDeps {
  findUser: (address: string) => Promise<{ tokenId: number; address: string } | null>
  consumeChallenge: (tokenId: number, challenge: string) => Promise<boolean>
  verifyPasskey: (ownerAddress: string, challenge: `0x${string}`, signature: `0x${string}`) => Promise<boolean>
  runTransaction: <T>(fn: (tx: PutWalletBlobTx) => Promise<T>) => Promise<T>
}

class WalletBlobConflictError extends Error {
  readonly code?: string
  readonly currentVersion?: number

  constructor(
    message = 'Wallet backup was modified concurrently. Please retry.',
    code?: string,
    currentVersion?: number,
  ) {
    super(message)
    this.name = 'WalletBlobConflictError'
    this.code = code
    this.currentVersion = currentVersion
  }
}

const defaultPutWalletBlobDeps: PutWalletBlobDeps = {
  findUser: (address) =>
    prisma.user.findFirst({
      where: { address: { equals: address, mode: 'insensitive' } },
      select: { tokenId: true, address: true },
    }),
  consumeChallenge: consumePasskeyChallenge,
  verifyPasskey: verifyPasskeyAssertionOnChain,
  runTransaction: (fn) => prisma.$transaction((tx) => fn(tx)),
}

/**
 * PUT /api/wallet/blob
 * Passkey-gated overwrite of the encrypted password backup blob (e.g. after
 * SmartEOA.rotateEcdsaFallback). Atomically preserves legacy DM E2EE root seed
 * envelopes (dmBlob / dmPrfBlob) if not yet migrated, using a single
 * transaction with compare-and-swap (CAS) semantics.
 * Body: { address, blob, challenge, signature }
 */
export function createPutWalletBlobHandler(deps: PutWalletBlobDeps = defaultPutWalletBlobDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const { address, blob, dmBlob, expectedVersion, challenge, signature } = req.body || {}
      if (typeof address !== 'string' || !ADDR_RE.test(address)) {
        res.status(400).json({ error: 'Invalid address' })
        return
      }
      if (
        typeof expectedVersion !== 'number' ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0
      ) {
        res.status(400).json({ error: 'expectedVersion must be a non-negative integer' })
        return
      }
      const validateBackupEnvelope = (raw: unknown): string | null => {
        if (typeof raw !== 'string' || raw.length < 2 || raw.length > 100_000) {
          return 'Invalid blob'
        }
        try {
          const parsed = JSON.parse(raw)
          if (
            !parsed ||
            typeof parsed.ciphertext !== 'string' ||
            typeof parsed.pubkeyAddress !== 'string' ||
            !ADDR_RE.test(parsed.pubkeyAddress)
          ) {
            return 'Blob is not a valid encrypted backup envelope'
          }
          return null
        } catch {
          return 'Blob must be JSON'
        }
      }
      const blobErr = validateBackupEnvelope(blob)
      if (blobErr) {
        res.status(400).json({ error: blobErr })
        return
      }
      if (dmBlob !== undefined) {
        const dmBlobErr = validateBackupEnvelope(dmBlob)
        if (dmBlobErr) {
          res.status(400).json({ error: dmBlobErr })
          return
        }
      }
      if (typeof challenge !== 'string' || !HEX32_RE.test(challenge)) {
        res.status(400).json({ error: 'Invalid challenge' })
        return
      }
      if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(signature)) {
        res.status(400).json({ error: 'Invalid signature' })
        return
      }

      const user = await deps.findUser(address)
      if (!user) {
        res.status(404).json({ error: 'No account found for this address.' })
        return
      }

      const fresh = await deps.consumeChallenge(user.tokenId, challenge)
      if (!fresh) {
        res.status(400).json({ error: 'Challenge expired or not found. Request a new one.' })
        return
      }

      let valid: boolean
      try {
        valid = await deps.verifyPasskey(
          user.address,
          challenge as `0x${string}`,
          signature as `0x${string}`,
        )
      } catch (e) {
        console.error('[wallet-blob] blob-update on-chain verify failed (infra):', e)
        res.status(503).json({ error: 'Could not verify passkey right now. Please try again.' })
        return
      }
      if (!valid) {
        res.status(401).json({ error: 'Passkey signature did not validate for this account.' })
        return
      }

      const addr = address.toLowerCase()
      let txResult: { version: number; alreadySynced: boolean }
      try {
        txResult = await deps.runTransaction(async (tx) => {
          const existing = await tx.walletBlob.findUnique({
            where: { address: addr },
            select: { blob: true, prfBlob: true, dmBlob: true, dmPrfBlob: true, version: true },
          })

          if (!existing) {
            if (expectedVersion !== 0) {
              throw new WalletBlobConflictError(
                'Stale backup version. Expected an existing backup version on the server.',
                'STALE_BACKUP_VERSION',
                0,
              )
            }
            try {
              await tx.walletBlob.create({
                data: {
                  address: addr,
                  blob,
                  version: 1,
                  email: null,
                  ...(dmBlob !== undefined ? { dmBlob } : {}),
                },
              })
            } catch (err: unknown) {
              const code = (err as { code?: string } | null)?.code
              if (code === 'P2002') {
                throw new WalletBlobConflictError()
              }
              throw err
            }
            return { version: 1, alreadySynced: false }
          }

          if (existing.version !== expectedVersion) {
            // Same-payload idempotency: if the server already holds this exact
            // rotated backup (e.g. previous PUT succeeded but response was lost),
            // return 200 without mutating the row.
            if (
              existing.blob === blob &&
              (dmBlob === undefined || existing.dmBlob === dmBlob)
            ) {
              return { version: existing.version, alreadySynced: true }
            }
            throw new WalletBlobConflictError(
              'Stale backup version. A newer backup already exists on the server.',
              'STALE_BACKUP_VERSION',
              existing.version,
            )
          }

          const nextVersion = existing.version + 1
          const updateData: {
            blob: string
            email: null
            version: number
            dmBlob?: string
            dmPrfBlob?: string
          } = {
            blob,
            email: null,
            version: nextVersion,
          }
          if (dmBlob !== undefined) {
            updateData.dmBlob = dmBlob
          } else if (existing.dmBlob === null) {
            updateData.dmBlob = existing.blob
          }
          if (existing.dmPrfBlob === null && existing.prfBlob !== null) {
            updateData.dmPrfBlob = existing.prfBlob
          }

          const updated = await tx.walletBlob.updateMany({
            where: {
              address: addr,
              blob: existing.blob,
              dmBlob: existing.dmBlob,
              dmPrfBlob: existing.dmPrfBlob,
              version: existing.version,
            },
            data: updateData,
          })
          if (updated.count === 0) {
            throw new WalletBlobConflictError()
          }
          return { version: nextVersion, alreadySynced: false }
        })
      } catch (err) {
        if (err instanceof WalletBlobConflictError) {
          res.status(409).json({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.currentVersion !== undefined ? { currentVersion: err.currentVersion } : {}),
          })
          return
        }
        throw err
      }

      if (txResult.alreadySynced) {
        res.json({ ok: true, version: txResult.version, alreadySynced: true })
        return
      }
      res.json({ ok: true, version: txResult.version })
    } catch (error) {
      console.error('PUT /api/wallet/blob error:', error)
      res.status(500).json({ error: 'Failed to update backup' })
    }
  }
}

router.put('/blob', blobWriteLimit, createPutWalletBlobHandler())

export default router
