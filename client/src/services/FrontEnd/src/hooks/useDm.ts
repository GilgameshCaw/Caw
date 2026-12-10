import { useCallback, useEffect, useRef, useState } from 'react'
import { useAccount, useWalletClient } from 'wagmi'
import { apiFetch, API_HOST, getAuthHeaders, retryOnIndexing } from '~/api/client'
import { useAuthStore } from '~/store/authStore'
import { useVerifyWallet } from '~/hooks/useVerifyWallet'
import { useRootSigner } from '~/hooks/useRootSigner'
import { useActiveToken } from '~/store/tokenDataStore'
import {
  deriveKeyPair,
  computeSharedSecret,
  computeSharedSecretForPeer,
  encrypt,
  encryptForRecipients,
  decrypt,
  buildDmAad,
  KDF_VERSION_V3,
  hasCachedKeyPair,
  getCachedPrivateKey,
  getCachedPublicKeyHex,
  clearKeyCache,
  signSenderEnvelope,
  type SenderEnvelope,
} from '~/services/DmCryptoService'
import { useDmUnreadStore } from '~/store/dmUnreadStore'
import { decryptBackupBlob, validateBackupBlobShape, decryptBackupBlobWithKey, encryptBackupBlobWithKey, validatePrfBackupBlobShape } from '~/services/identity/backupBlob'
import { signWithPasskey } from '~/services/identity/passkey'
import { getPasskeyCredential } from '~/constants/passkeyStorage'
import { buildPrfSalt, prfSecretToAesKey, prfCapableForCredential, markPrfCapable } from '~/services/identity/prf'
import { privateKeyToAccount } from 'viem/accounts'
import { bytesToHex } from 'viem'
import { useRecoveryContext } from '~/components/identity/RecoveryProvider'

export type UiConversationStatus = 'ACCEPTED' | 'REQUEST' | 'BLOCKED'
export type UiInbox = 'main' | 'requests'

export type UiParticipant = {
  userId: number
  publicKey?: string | null
  role?: 'OWNER' | 'MEMBER'
  identity: {
    user: {
      username: string
      displayName?: string
      image?: string
      avatarUrl?: string | null
      defaultAvatarId?: number | null
      address?: string
      tokenId: number
    }
  }
}

type UiConversation = {
  id: string
  type: 'DM' | 'GROUP'
  // Group metadata; null on DMs.
  name?: string | null
  avatarUrl?: string | null
  myRole?: 'OWNER' | 'MEMBER'
  participants: UiParticipant[]
  lastMessageAt?: string
  lastMessagePreview?: string // decrypted preview of last message
  lastMessageSenderId?: number
  unreadCount: number
  /** This user's participant.status — surfaces the "Accept" CTA in the
   *  conversation header for REQUEST conversations the recipient hasn't
   *  accepted yet. Pre-relay rows default to ACCEPTED (per the migration
   *  default), so this is always populated. */
  myStatus: UiConversationStatus
}

export type UiReaction = {
  id: number
  userId: number
  emoji: string
  createdAt: string
}

export type UiMessage = {
  id: string
  content: string
  contentType?: string        // "text" | "deleted"
  editHistory?: Array<{ content: string; editedAt: string }>
  senderId: number
  createdAt: string
  status: string
  conversationId: string
  isFromCurrentUser: boolean
  reactions?: UiReaction[]
  // ID of the message this one is replying to. Stored plaintext on the
  // server: the server already knows the (sender, recipient, time) graph
  // for every conversation it relays, so a thread link between two of
  // those messages adds no meaningful disclosure beyond what's already
  // there. Keeping it plaintext lets the server do parent-message
  // includes for the inbox without holding any decryption key.
  replyToMessageId?: string | null
  sender?: {
    user: {
      username: string
      displayName?: string
      avatarUrl?: string
      tokenId: number
    }
  }
  /**
   * Receiver's verdict from verifying the inner sender sig:
   *   - true  → sig recovered to the wallet that owns DmIdentity[senderId].
   *             Trust the message attribution.
   *   - false → sig was present but didn't recover. The message was forged
   *             by a malicious instance — hide from the badge counter,
   *             collapse behind a "X unverifiable messages" disclosure.
   *   - null  → no sig was supplied (legacy / migration window). Show the
   *             message as before, but don't make trust claims.
   * Audit fix 2026-05-09 (Round 7 #1a/#1b).
   */
  verifiedSender?: boolean | null
  /**
   * Did decryption succeed? Falls to false when the AES key wasn't
   * available or the auth-tag rejected. The badge counter should
   * exclude undecryptable messages — those count toward the
   * "unverifiable" disclosure instead.
   */
  decryptOk?: boolean
}

// Module-level private key reference (never in state to avoid serialization)
let privateKeyRef: Uint8Array | null = null

export function useDmClient(tokenId?: number, username?: string) {
  const { data: walletClient } = useWalletClient()
  const { address: connectedAddress } = useAccount()
  const activeToken = useActiveToken()
  const { verify } = useVerifyWallet()
  const rootSigner = useRootSigner()
  const recovery = useRecoveryContext()

  const [isInitialized, setIsInitialized] = useState(false)
  const [needsKeyDerivation, setNeedsKeyDerivation] = useState(false) // identity exists but keys not in memory
  const [isLoading, setIsLoading] = useState(true) // Start true to avoid flash before identity check
  const [conversationsLoading, setConversationsLoading] = useState(false)
  const [conversationsLoaded, setConversationsLoaded] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [conversations, setConversations] = useState<UiConversation[]>([])
  const checkedTokenIdRef = useRef<number | undefined>(undefined) // tracks which tokenId the current state belongs to

  // Check if already initialized on mount or when tokenId changes
  useEffect(() => {
    // Reset state for new account. Critical: also clear conversationsLoaded
    // / conversationsLoading so the inbox loader gate trips for the new
    // profile. Without this, conversationsLoaded carries over from the
    // previous profile, conversations is cleared to [], and the UI
    // briefly renders "No conversations yet" while the new profile's
    // inbox is in flight.
    checkedTokenIdRef.current = tokenId
    setIsInitialized(false)
    setNeedsKeyDerivation(false)
    setIsLoading(true)
    setConversations([])
    setConversationsLoaded(false)
    setConversationsLoading(false)

    if (!tokenId) {
      setIsLoading(false)
      return
    }

    // Always verify server has the identity — cached keys alone aren't enough
    // (user may have derived keys but registration may have failed)
    let cancelled = false
    fetch(`${API_HOST}/api/dm/identity/${tokenId}`)
      .then(r => r.json())
      .then(data => {
        if (cancelled) return
        if (data.hasIdentity) {
          const isAuthed = useAuthStore.getState().isTokenAuthorized(tokenId)
          if (hasCachedKeyPair(tokenId)) {
            // Keys in cache + server identity = fully ready
            privateKeyRef = getCachedPrivateKey()
            setIsInitialized(true)
            if (isAuthed) loadConversations()
          } else {
            // Server has identity but keys not in memory — need re-derivation
            setIsInitialized(true)
            setNeedsKeyDerivation(true)
            if (isAuthed) loadConversations()
          }
        }
        // If !hasIdentity, leave isInitialized=false so setup view shows
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setIsLoading(false) })

    return () => { cancelled = true }
  }, [tokenId])

  const [hasMoreConversations, setHasMoreConversations] = useState(false)
  const [inbox, setInbox] = useState<UiInbox>('main')
  const [requestCount, setRequestCount] = useState<number>(0)

  const loadConversations = useCallback(async (loadMore = false) => {
    if (!tokenId) return

    setConversationsLoading(true)
    try {
      const offset = loadMore ? conversations.length : 0
      const data = await apiFetch<{ conversations: any[]; hasMore?: boolean }>(`/api/dm/conversations?userId=${tokenId}&limit=50&offset=${offset}&inbox=${inbox}`)

      // The conversations response now includes each participant's DM
      // publicKey alongside their user fields, so seed the cache from
      // that — no second request needed for the inbox load. We also
      // seed the conversationId → peerUserId map so the encrypt path
      // can find the peer without re-fetching the conversation list.
      for (const conv of data.conversations || []) {
        for (const p of conv.participants || []) {
          if (p.userId != null && p.identity?.publicKey) {
            peerPublicKeyCache.set(p.userId, p.identity.publicKey)
          }
          if (p.userId != null && p.userId !== tokenId) {
            conversationPeerCache.set(conv.id, p.userId)
          }
        }
      }

      const uiConversations: UiConversation[] = await Promise.all(
        (data.conversations || []).map(async (conv: any) => {
          const isGroup = conv.type === 'GROUP'
          // For groups, "otherParticipants" still excludes self; for the
          // header pill / sidebar fallback name, the FE uses conv.name.
          const otherParticipants = (conv.participants || []).filter(
            (p: any) => p.userId !== tokenId,
          )

          // Try to decrypt last message preview
          let lastMessagePreview: string | undefined
          let lastMessageSenderId: number | undefined
          if (conv.lastMessage?.contentType === 'deleted') {
            lastMessageSenderId = conv.lastMessage.senderId
            lastMessagePreview = '[Message deleted]'
          } else if (conv.lastMessage?.contentType?.startsWith('system:')) {
            lastMessageSenderId = conv.lastMessage.senderId
            lastMessagePreview = renderSystemPreview(conv.lastMessage.contentType)
          } else if (conv.lastMessage?.encryptedPayload && privateKeyRef) {
            lastMessageSenderId = conv.lastMessage.senderId
            try {
              let sharedSecret: CryptoKey | null = null
              if (isGroup) {
                // Group: decrypt with the per-pair key derived against
                // the SENDER's pubkey (not "the peer's"). Sender of
                // own messages is self; ECDH self-on-self is valid and
                // deterministic.
                const senderParticipant = (conv.participants || []).find(
                  (p: any) => p.userId === conv.lastMessage.senderId,
                )
                const senderPub = senderParticipant?.identity?.publicKey
                if (senderPub && privateKeyRef) {
                  sharedSecret = await computeSharedSecretForPeer(
                    privateKeyRef,
                    conv.lastMessage.senderId,
                    senderPub,
                  )
                }
              } else {
                const peerId = otherParticipants[0]?.userId
                sharedSecret = await getOrComputeSharedSecret(conv.id, tokenId, peerId)
              }
              if (sharedSecret) {
                const previewRecipientId = isGroup
                  ? tokenId
                  : (conv.lastMessage.senderId === tokenId ? (otherParticipants[0]?.userId ?? tokenId) : tokenId)
                const previewAad = buildDmAad({
                  conversationId: conv.id,
                  senderId: conv.lastMessage.senderId,
                  recipientId: previewRecipientId,
                })
                const decrypted = await decrypt(conv.lastMessage.encryptedPayload, sharedSecret, previewAad)

                // Detect special content types for preview
                const giphyPattern = /^https?:\/\/(media\d?\.giphy\.com|i\.giphy\.com)\//i
                const imageUrlPattern = /^https?:\/\/\S+\.(gif|jpg|jpeg|png|webp)(\?\S*)?$/i
                try {
                  const parsed = JSON.parse(decrypted)
                  if (parsed.msgType === 'encrypted-attachment') {
                    lastMessagePreview = parsed.type === 'image' ? 'Sent an image' : `Sent a file: ${parsed.name}`
                  } else {
                    lastMessagePreview = decrypted.length > 80 ? decrypted.slice(0, 80) + '…' : decrypted
                  }
                } catch {
                  if (giphyPattern.test(decrypted.trim()) || (imageUrlPattern.test(decrypted.trim()) && decrypted.trim().includes('.gif'))) {
                    lastMessagePreview = 'Sent a GIF'
                  } else if (imageUrlPattern.test(decrypted.trim())) {
                    lastMessagePreview = 'Sent an image'
                  } else {
                    lastMessagePreview = decrypted.length > 80 ? decrypted.slice(0, 80) + '…' : decrypted
                  }
                }
              }
            } catch {
              // Can't decrypt — leave as undefined
            }
          }

          // For groups, surface ALL active participants (incl. self) so
          // the members panel + sender-username row can resolve names
          // without a follow-up fetch. For DMs, keep the legacy
          // "others only" shape.
          const visibleParticipants: UiParticipant[] = (isGroup
            ? (conv.participants || []).filter((p: any) => p.leftAt == null)
            : otherParticipants
          ).map((p: any) => ({
            userId: p.userId,
            publicKey: p.identity?.publicKey ?? null,
            role: (p.role as 'OWNER' | 'MEMBER') ?? 'MEMBER',
            identity: {
              user: {
                username: p.identity?.user?.username || 'Unknown',
                displayName: p.identity?.user?.displayName,
                image: p.identity?.user?.avatarUrl ?? p.identity?.user?.image,
                avatarUrl: p.identity?.user?.avatarUrl ?? null,
                defaultAvatarId: p.identity?.user?.defaultAvatarId ?? null,
                address: p.identity?.user?.address,
                tokenId: p.userId,
              },
            },
          }))

          return {
            id: conv.id,
            type: (isGroup ? 'GROUP' : 'DM') as 'DM' | 'GROUP',
            name: isGroup ? (conv.name || null) : null,
            avatarUrl: isGroup ? (conv.avatarUrl || null) : null,
            myRole: conv.myRole as 'OWNER' | 'MEMBER' | undefined,
            participants: visibleParticipants,
            lastMessageAt: conv.lastMessageAt,
            lastMessagePreview,
            lastMessageSenderId,
            unreadCount: conv.unreadCount || 0,
            myStatus: (conv.myStatus as UiConversationStatus) || 'ACCEPTED',
          }
        })
      )

      if (loadMore) {
        setConversations(prev => {
          const merged = [...prev, ...uiConversations]
          useDmUnreadStore.getState().setUnreadFromConversations(merged)
          return merged
        })
      } else {
        setConversations(uiConversations)
        useDmUnreadStore.getState().setUnreadFromConversations(uiConversations)
      }
      setHasMoreConversations(!!data.hasMore)
      setConversationsLoaded(true)
    } catch (err) {
      console.error('[DM] Failed to load conversations:', err)
      setConversationsLoaded(true)
    } finally {
      setConversationsLoading(false)
    }
  }, [tokenId, conversations.length, inbox])

  // Re-fetch when the inbox tab toggles. Don't include conversations.length
  // — that would re-fetch on every load-more or live-update tick.
  useEffect(() => {
    if (!tokenId) return
    setConversations([])
    setConversationsLoaded(false)
    loadConversations()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenId, inbox])

  // Badge count for the Requests tab. Polled alongside the unread sync
  // (cheap covered query). Refresh on conversation list reload too so
  // accepting a request decrements it without waiting for the next poll.
  const refreshRequestCount = useCallback(async () => {
    if (!tokenId) return
    try {
      const res = await apiFetch<{ count: number }>(`/api/dm/conversations/request-count?userId=${tokenId}`)
      setRequestCount(res.count || 0)
    } catch (err) {
      // Non-fatal — leave the previous count visible.
      console.warn('[DM] request-count fetch failed:', err)
    }
  }, [tokenId])

  useEffect(() => {
    refreshRequestCount()
  }, [refreshRequestCount, conversations.length])

  // Flip a REQUEST conversation to ACCEPTED. The conversation list is
  // refetched after — under inbox=requests it disappears; under
  // inbox=main it appears.
  const acceptConversation = useCallback(async (conversationId: string) => {
    if (!tokenId) return
    try {
      await apiFetch(`/api/dm/conversations/${conversationId}/accept`, {
        method: 'POST',
        body: JSON.stringify({ userId: tokenId }),
        headers: { 'Content-Type': 'application/json' },
      })
      // Reload current view + badge.
      await loadConversations()
      refreshRequestCount()
    } catch (err) {
      console.error('[DM] accept conversation failed:', err)
      throw err
    }
  }, [tokenId, loadConversations, refreshRequestCount])

  // Population-B, new-device path: prompt for vault password, fetch the
  // server-hosted encrypted blob (passkey-gated challenge flow), decrypt it,
  // and derive DM keys from the recovered recovery key. The caller passes a UI
  // callback that shows a modal and resolves to the password string (or rejects
  // on cancel). This function is intentionally NOT a useCallback — it's a
  // helper called from within initializeClient's closure, which is already memoized.
  // PRF fast-unlock: a single Face ID prompt both gates blob retrieval AND yields
  // the WebAuthn PRF secret, which unwraps the PRF-wrapped recovery key — NO vault
  // password. Returns the derived DM keypair on success, or null to fall through
  // to the password path (PRF unsupported here, no PRF blob enrolled yet, user
  // cancelled, or any failure). Also OPPORTUNISTICALLY ENROLLS a PRF blob when the
  // authenticator supports PRF but none is stored yet — but only if we already
  // hold the recovery key (we don't here), so enrollment is done by the caller
  // after a successful password unlock. See _maybeEnrollPrf.
  const _tryPrfRecovery = async (
    ownerAddress: string,
  ): Promise<{ privateKey: Uint8Array; publicKeyHex: string } | null> => {
    if (!tokenId || !username) return null
    const credentialId = getPasskeyCredential(tokenId)
    if (!credentialId) return null
    // Skip the ceremony if we've previously proven this credential lacks PRF.
    if (prfCapableForCredential(credentialId) === false) return null

    try {
      const rpId = typeof window !== 'undefined' ? window.location.hostname : ''
      const salt = await buildPrfSalt(ownerAddress)

      // One challenge + one passkey ceremony that ALSO evaluates PRF.
      const { challenge } = await apiFetch<{ challenge: `0x${string}` }>('/api/wallet/blob/challenge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: ownerAddress }),
      })
      const result = await signWithPasskey({ credentialId, digest: challenge, rpId, prfSalt: salt })
      markPrfCapable(credentialId, !!result.prfSecret)
      if (!result.prfSecret) return null // authenticator didn't return a PRF secret

      const { prfBlob } = await apiFetch<{ blob: string; prfBlob: string | null }>(
        '/api/wallet/blob/retrieve', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ address: ownerAddress, challenge, signature: result.sig }),
        })
      if (!prfBlob) return null // no PRF blob enrolled yet → password path (which enrolls one)

      const parsed = JSON.parse(prfBlob)
      if (!validatePrfBackupBlobShape(parsed)) return null

      const aesKey = await prfSecretToAesKey(result.prfSecret)
      let recoveryKey: Uint8Array | null = null
      try {
        recoveryKey = await decryptBackupBlobWithKey(parsed, aesKey)
        const acct = privateKeyToAccount(bytesToHex(recoveryKey))
        const dmSignMessage = (msg: string): Promise<string> =>
          acct.signMessage({ message: msg }).then(sig => sig as string)
        return await deriveKeyPair(dmSignMessage, tokenId, username)
      } finally {
        recoveryKey?.fill(0)
      }
    } catch (e) {
      console.warn('[DM][prf] PRF recovery failed; falling back to vault password:', e)
      return null
    }
  }

  // After a successful PASSWORD unlock, if this authenticator supports PRF but no
  // PRF blob is stored yet, wrap the recovery key under the PRF secret and upload
  // it so the NEXT cold load skips the password (opportunistic migration). One
  // extra Face ID prompt; fire-and-forget and fully non-fatal.
  const _maybeEnrollPrf = async (ownerAddress: string, recoveryKey: Uint8Array): Promise<void> => {
    if (!tokenId) return
    const credentialId = getPasskeyCredential(tokenId)
    if (!credentialId) return
    if (prfCapableForCredential(credentialId) === false) return
    try {
      const rpId = typeof window !== 'undefined' ? window.location.hostname : ''
      const salt = await buildPrfSalt(ownerAddress)
      // Use a REAL server challenge as the WebAuthn challenge so the resulting
      // assertion also authorizes the passkey-gated /blob/prf WRITE (which stops
      // an attacker overwriting someone else's prfBlob). The same ceremony yields
      // the PRF secret via the prfSalt extension — one Face ID, both jobs.
      const { challenge } = await apiFetch<{ challenge: `0x${string}` }>('/api/wallet/blob/challenge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: ownerAddress }),
      })
      const result = await signWithPasskey({ credentialId, digest: challenge, rpId, prfSalt: salt })
      markPrfCapable(credentialId, !!result.prfSecret)
      if (!result.prfSecret) return
      const aesKey = await prfSecretToAesKey(result.prfSecret)
      const addr = ownerAddress as `0x${string}`
      const prfBlob = await encryptBackupBlobWithKey(recoveryKey, aesKey, addr)
      await apiFetch('/api/wallet/blob/prf', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: ownerAddress,
          prfBlob: JSON.stringify(prfBlob),
          challenge,
          signature: result.sig,
        }),
      })
      console.log('[DM][prf] enrolled PRF blob — future cold loads skip the password')
    } catch (e) {
      console.warn('[DM][prf] PRF enrollment skipped (non-fatal):', e)
    }
  }

  const _deriveFromVaultPassword = async (
    promptVaultPassword: (opts?: { error?: string }) => Promise<string>,
    ownerAddress: string,
  ): Promise<{ privateKey: Uint8Array; publicKeyHex: string; rawSignature?: string; sigMessage?: string } | null> => {
    if (!tokenId || !username) return null

    // Step 0: Try the PRF fast-unlock FIRST (one Face ID, no password). If it
    // succeeds we're done; otherwise fall through to the vault-password flow.
    const prfResult = await _tryPrfRecovery(ownerAddress)
    if (prfResult) return prfResult

    // Step 1: Prompt vault password (shows modal before the passkey ceremony
    // so the user understands what's about to happen). On a WRONG password we
    // re-prompt inline with the error shown, rather than failing the whole
    // DM-enable flow — the user can retry without restarting.
    let password: string
    try {
      password = await promptVaultPassword()
    } catch {
      // User cancelled the password prompt
      return null
    }

    // Step 2: Fetch a server challenge for passkey-gated blob retrieval.
    let challenge: `0x${string}`
    try {
      const challengeRes = await apiFetch<{ challenge: `0x${string}` }>('/api/wallet/blob/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: ownerAddress }),
      })
      challenge = challengeRes.challenge
    } catch {
      // Server blob unavailable (no blob stored, or network error) → caller
      // falls through to the file-based backup path.
      return null
    }

    // Step 3: Sign the challenge with the passkey (biometric prompt via
    // IdentitySigningProvider). rootSigner.signDigest dispatches to WebAuthn
    // on new devices where the recovery key isn't in memory.
    let signature: `0x${string}`
    try {
      signature = await rootSigner.signDigest(challenge)
    } catch {
      // Passkey signing cancelled or failed — not a fatal error; let the
      // caller fall back to the file-upload recovery path.
      return null
    }

    // Step 4: Retrieve the blob (server validates the passkey assertion on-chain).
    let blobJson: unknown
    try {
      const retrieveRes = await apiFetch<{ blob: string }>('/api/wallet/blob/retrieve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: ownerAddress, challenge, signature }),
      })
      blobJson = JSON.parse(retrieveRes.blob)
    } catch {
      // Blob unavailable or passkey assertion rejected
      return null
    }
    if (!validateBackupBlobShape(blobJson)) return null

    // Step 5: Decrypt the blob with the vault password. On a wrong password,
    // re-prompt inline (up to a few tries) with the error shown — the passkey
    // ceremony + blob are already done, so a retry only re-asks for the password.
    let recoveryKey: Uint8Array | null = null
    const MAX_PW_TRIES = 4
    for (let attempt = 0; attempt < MAX_PW_TRIES; attempt++) {
      try {
        recoveryKey = await decryptBackupBlob(blobJson, password)
        break
      } catch {
        if (attempt === MAX_PW_TRIES - 1) {
          throw new Error('Incorrect vault password. Try again, or use your backup file.')
        }
        // Re-prompt with the error shown so the user can retry.
        try {
          password = await promptVaultPassword({ error: 'Incorrect vault password. Please try again.' })
        } catch {
          return null // user cancelled the retry prompt
        }
      }
    }
    if (!recoveryKey) return null

    // Step 6: Derive DM keys from the recovered secp256k1 key — deterministic,
    // same result as onboarding priming and recovery-mode live derivation.
    // Zero the recovery key bytes as soon as the DM key is derived so the raw
    // recovery key doesn't linger in the JS heap longer than necessary (it's
    // only needed to produce the one deterministic signature).
    try {
      const acct = privateKeyToAccount(bytesToHex(recoveryKey))
      const dmSignMessage = (msg: string): Promise<string> =>
        acct.signMessage({ message: msg }).then(sig => sig as string)
      const derived = await deriveKeyPair(dmSignMessage, tokenId, username)
      // Opportunistic PRF migration: now that we hold the recovery key (via the
      // password), enrol a PRF blob so the NEXT cold load needs no password.
      // Await it (one extra Face ID) BEFORE zeroing recoveryKey; non-fatal.
      await _maybeEnrollPrf(ownerAddress, recoveryKey)
      return derived
    } finally {
      recoveryKey.fill(0)
    }
  }

  const initializeClient = useCallback(async (
    promptVaultPassword?: () => Promise<string>,
  ) => {
    const isPasskey = rootSigner.kind === 'passkey'
    console.log('[DM] initializeClient called, walletClient:', !!walletClient, 'isPasskey:', isPasskey, 'tokenId:', tokenId)
    // Population A needs a wagmi walletClient; Population B signs via rootSigner
    // (ecdsaFallback in recovery mode). Either way we need a tokenId.
    if (!tokenId || (!walletClient && !isPasskey)) {
      const err = new Error('Wallet not connected')
      console.log('[DM] No signer or tokenId, throwing')
      setError(err)
      throw err
    }

    // Pre-flight: the connected wallet must own the active token. The
    // server-side verify-dm rejects mismatches with a 403, but by that
    // point the user has already gone through the wallet sign prompt for
    // a request that was always going to fail. Surface the mismatch
    // upfront so the message is "switch wallet" rather than a confusing
    // signature failure.
    //
    // SKIP for passkey (Pop-B) accounts: the wagmi `connectedAddress` is
    // irrelevant to a passkey profile — signing routes through rootSigner
    // (WebAuthn/ecdsaFallback), not the connected wallet. On a browser the
    // passkey account roamed into, an unrelated EOA may be connected via
    // wagmi; comparing it against the passkey-owned token would falsely abort
    // with "wrong wallet" even though the passkey is the correct signer.
    if (
      !isPasskey &&
      connectedAddress &&
      activeToken?.address &&
      connectedAddress.toLowerCase() !== activeToken.address.toLowerCase()
    ) {
      const err = new Error(
        `Connected wallet (${connectedAddress.slice(0, 6)}…${connectedAddress.slice(-4)}) doesn't own @${username || tokenId}. Switch to ${activeToken.address.slice(0, 6)}…${activeToken.address.slice(-4)} or pick a different profile.`
      )
      ;(err as any).code = 'WRONG_WALLET'
      console.log('[DM] Wrong wallet for active token — aborting before sign')
      setError(err)
      throw err
    }

    if (hasCachedKeyPair(tokenId)) {
      console.log('[DM] Keys already cached for this tokenId, checking server identity...')

      // If the server has no identity for this tokenId, the cached keys are
      // stale (different deployment, different account, cleared DB, etc.).
      // Wipe them and fall through to the fresh-setup path so the user signs
      // the correct "Enable DMs" message and we call verify-dm — which does
      // both auth AND identity registration in one signature. Otherwise we'd
      // prompt them for the generic auth message ("Verify wallet ownership
      // for CAW") which is the wrong message for this flow.
      const identityCheck = await fetch(`${API_HOST}/api/dm/identity/${tokenId}`).then(r => r.json())
      if (!identityCheck.hasIdentity) {
        console.log('[DM] Server has no identity — treating cached keys as stale and re-deriving')
        clearKeyCache(tokenId)
        // Fall through to fresh-setup path below
      } else {
        // Cached keys + server identity exist — just need auth session if missing
        if (!useAuthStore.getState().isTokenAuthorized(tokenId)) {
          console.log('[DM] Token not authorized, verifying wallet...')
          const ok = await verify()
          if (!ok) throw new Error('Wallet verification was cancelled or failed')
          if (!useAuthStore.getState().isTokenAuthorized(tokenId)) {
            console.warn('[DM] Verified OK but token still not authorized — server may not recognize this wallet as owning any CAW names')
            throw new Error('Your wallet was verified but is not linked to any CAW name. Make sure you are connected with the correct wallet.')
          }
        }
        privateKeyRef = getCachedPrivateKey()
        setIsInitialized(true)
        await loadConversations()
        return
      }
    }

    if (isPasskey) {
      // Pop-B passkey user: check if we can proceed without the recovery key.
      // If the DM cache was just cleared (stale) or never primed (new device),
      // we need a signer. Prefer the recovery key (in-memory) → vault-password
      // blob unwrap → existing "use your backup file" fallback.
      if (!recovery.isInRecoveryMode) {
        // No recovery key in memory. Try vault-password path if caller provides it.
        if (promptVaultPassword && activeToken?.address) {
          // Will throw with "Incorrect vault password" if password is wrong;
          // returns null if server blob unavailable (fall through to file path).
          const keyResult = await _deriveFromVaultPassword(promptVaultPassword, activeToken.address)
          if (keyResult !== null) {
            // Success — DM keys are now cached. Run the fresh-setup flow using
            // the derived publicKey + rawSignature to call verify-dm and register
            // identity (fresh setup only; needsKeyDerivation=true means the
            // server already has this identity and we just needed to re-derive).
            const { privateKey, publicKeyHex, rawSignature, sigMessage } = keyResult
            privateKeyRef = privateKey
            console.log('[DM] DM keys derived via vault-password blob unwrap')
            setIsLoading(true)
            setError(null)
            try {
              if (!needsKeyDerivation && rawSignature && sigMessage) {
                // Fresh setup: call verify-dm for combined auth + DM key registration.
                console.log('[DM] Fresh setup via vault-password path — calling verify-dm...')
                const sessionToken = useAuthStore.getState().sessionToken
                const data = await retryOnIndexing(() =>
                  apiFetch<{
                    sessionToken: string
                    authorizedTokenIds: number[]
                    authorizedAddresses: string[]
                    expiresAt: number
                  }>('/api/auth/verify-dm', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      signature: rawSignature,
                      message: sigMessage,
                      userId: tokenId,
                      publicKey: publicKeyHex,
                    }),
                  })
                )
                if (sessionToken && data.sessionToken === sessionToken) {
                  useAuthStore.getState().addAuthorization(data.authorizedTokenIds, data.authorizedAddresses)
                } else {
                  useAuthStore.getState().setSession(
                    data.sessionToken,
                    data.authorizedTokenIds,
                    data.authorizedAddresses,
                    data.expiresAt,
                  )
                }
              } else if (!useAuthStore.getState().isTokenAuthorized(tokenId)) {
                // Server already has identity (needsKeyDerivation=true) — just
                // need an auth session if missing. Use the generic verify flow.
                const ok = await verify()
                if (!ok) throw new Error('Wallet verification was cancelled or failed')
              }
              setIsInitialized(true)
              setNeedsKeyDerivation(false)
              await loadConversations()
            } catch (err) {
              console.error('[DM] initializeClient vault-password path error:', err)
              setError(err as Error)
              throw err
            } finally {
              setIsLoading(false)
            }
            return
          }
          // Server blob unavailable — fall through to rootSigner (will throw
          // "use your backup file" which caller can present as file-fallback).
        }
        // Either no promptVaultPassword, or blob unavailable: require the
        // recovery key (rootSigner.ensureReady throws with a clear message).
        await rootSigner.ensureReady()
      }
      // Recovery key is in memory — proceed with rootSigner.signMessage below.
    }

    setIsLoading(true)
    setError(null)
    try {
      console.log('[DM] Deriving key pair...')
      const signMessage = async (message: string) => {
        console.log('[DM] Requesting root-signer signature for key derivation...')
        // rootSigner → wagmi walletClient (Pop A) or ecdsaFallback (Pop B).
        // Both are EIP-191 personal_sign; the DM key derivation is identical.
        return rootSigner.signMessage(message)
      }

      const { privateKey, publicKeyHex, rawSignature, sigMessage } = await deriveKeyPair(
        signMessage, tokenId, username
      )
      privateKeyRef = privateKey
      console.log('[DM] Key pair derived, needsKeyDerivation:', needsKeyDerivation)

      // If identity already exists on server, just re-derive keys — no need to
      // re-register or re-verify auth (avoids logging out the other account)
      if (!needsKeyDerivation) {
        // Fresh setup — use the DM signature for both auth + identity registration.
        //
        // Tier 3 of the "RPC out of API request handlers" refactor:
        // /api/auth/verify-dm now returns 202 when the User row or
        // ownership isn't indexed yet (fresh mint, fresh transfer).
        // retryOnIndexing handles the backoff loop transparently.
        console.log('[DM] Fresh setup — calling verify-dm (combined auth + DM registration)...')
        const sessionToken = useAuthStore.getState().sessionToken
        const data = await retryOnIndexing(() =>
          apiFetch<{
            sessionToken: string
            authorizedTokenIds: number[]
            authorizedAddresses: string[]
            expiresAt: number
          }>('/api/auth/verify-dm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              signature: rawSignature,
              message: sigMessage,
              userId: tokenId,
              publicKey: publicKeyHex
            })
          })
        )

        // Update auth store with session from the combined endpoint
        if (sessionToken && data.sessionToken === sessionToken) {
          useAuthStore.getState().addAuthorization(data.authorizedTokenIds, data.authorizedAddresses)
        } else {
          useAuthStore.getState().setSession(
            data.sessionToken,
            data.authorizedTokenIds,
            data.authorizedAddresses,
            data.expiresAt
          )
        }
        console.log('[DM] Combined auth + DM registration complete')
      }

      setIsInitialized(true)
      setNeedsKeyDerivation(false)
      await loadConversations()
      console.log('[DM] Initialization complete')
    } catch (err) {
      console.error('[DM] initializeClient error:', err)
      setError(err as Error)
      throw err
    } finally {
      setIsLoading(false)
    }
  }, [walletClient, tokenId, loadConversations, rootSigner, recovery.isInRecoveryMode, activeToken?.address, needsKeyDerivation, username])

  const startConversation = useCallback(async (peerUserId: number) => {
    if (!tokenId) throw new Error('Not initialized')

    // Check peer has DM identity
    const peerData = await apiFetch<{ publicKey: string | null; hasIdentity: boolean }>(
      `/api/dm/identity/${peerUserId}`
    )
    if (!peerData.hasIdentity) {
      throw new Error('This user has not enabled DMs yet')
    }

    // Create/get conversation — use direct fetch to parse structured error bodies
    const convRes = await fetch('/api/dm/conversations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
        ...(tokenId ? { 'x-user-id': String(tokenId) } : {})
      },
      body: JSON.stringify({ userId: tokenId, peerUserId })
    })

    const conversation = await convRes.json()

    if (!convRes.ok) {
      if (conversation.error === 'DM_PRIVACY') {
        const privacyErr = new Error(conversation.message) as any
        privacyErr.code = 'DM_PRIVACY'
        privacyErr.reason = conversation.reason
        privacyErr.peer = conversation.peer
        throw privacyErr
      }
      throw new Error(conversation.error || `API ${convRes.status} ${convRes.statusText}`)
    }

    // Seed both caches so the first sendMessage on this fresh conversation
    // can resolve everything synchronously. Without this, the legacy
    // /api/dm/conversations fallback inside getOrComputeSharedSecret
    // can't find the brand-new empty conversation (the API filters them
    // out of the inbox query) and surfaces "Cannot encrypt" to the user.
    conversationPeerCache.set(conversation.id, peerUserId)
    if (peerData.publicKey) {
      peerPublicKeyCache.set(peerUserId, peerData.publicKey)
    }
    // Compute shared secret for this peer if we have the private key.
    // The cache key is peerUserId (per-pair ECDH) so the same key serves
    // any future DM-or-group conversation with this peer.
    if (privateKeyRef && peerData.publicKey) {
      await computeSharedSecret(privateKeyRef, peerData.publicKey, peerUserId, conversation.id)
    }

    // Optimistically prepend the conversation to local state so the chat
    // header (selectedConversation.participants[].identity.user) resolves
    // immediately. Without this the header shows blank avatar/username
    // until the user sends a message and the conversation lands in the
    // inbox query (the API filters out empty conversations from
    // /api/dm/conversations, so a plain loadConversations() reload won't
    // surface it). Skip if we already have it (existing conversation, or
    // a websocket NEW_CONVERSATION race added it first).
    setConversations(prev => {
      if (prev.some(c => c.id === conversation.id)) return prev
      const otherParticipants = (conversation.participants || []).filter(
        (p: any) => p.userId !== tokenId
      )
      const visibleParticipants: UiParticipant[] = otherParticipants.map((p: any) => ({
        userId: p.userId,
        publicKey: p.identity?.publicKey ?? null,
        role: (p.role as 'OWNER' | 'MEMBER') ?? 'MEMBER',
        identity: {
          user: {
            username: p.identity?.user?.username || 'Unknown',
            displayName: p.identity?.user?.displayName,
            image: p.identity?.user?.avatarUrl ?? p.identity?.user?.image,
            avatarUrl: p.identity?.user?.avatarUrl ?? null,
            defaultAvatarId: p.identity?.user?.defaultAvatarId ?? null,
            address: p.identity?.user?.address,
            tokenId: p.userId,
          },
        },
      }))
      const optimistic: UiConversation = {
        id: conversation.id,
        type: 'DM',
        name: null,
        avatarUrl: null,
        participants: visibleParticipants,
        unreadCount: 0,
        myStatus: 'ACCEPTED',
      }
      return [optimistic, ...prev]
    })

    return conversation
  }, [tokenId])

  const clearUnreadCount = useCallback((conversationId: string) => {
    setConversations(prev => {
      const updated = prev.map(c =>
        c.id === conversationId ? { ...c, unreadCount: 0 } : c
      )
      useDmUnreadStore.getState().setUnreadFromConversations(updated)
      return updated
    })
  }, [])

  // ---------- group operations ----------
  const createGroup = useCallback(async (params: {
    memberUserIds: number[]
    name?: string
    avatarUrl?: string
  }) => {
    if (!tokenId) throw new Error('Not initialized')
    const conv = await apiFetch<any>('/api/dm/groups', {
      method: 'POST',
      body: JSON.stringify({ userId: tokenId, ...params }),
      headers: { 'Content-Type': 'application/json' },
    })
    await loadConversations()
    return conv
  }, [tokenId, loadConversations])

  const addMembers = useCallback(async (conversationId: string, targetUserIds: number[]) => {
    if (!tokenId) throw new Error('Not initialized')
    const conv = await apiFetch<any>(`/api/dm/groups/${conversationId}/members`, {
      method: 'POST',
      body: JSON.stringify({ userId: tokenId, targetUserIds }),
      headers: { 'Content-Type': 'application/json' },
    })
    await loadConversations()
    return conv
  }, [tokenId, loadConversations])

  const removeMember = useCallback(async (conversationId: string, targetUserId: number) => {
    if (!tokenId) throw new Error('Not initialized')
    const conv = await apiFetch<any>(`/api/dm/groups/${conversationId}/members/${targetUserId}`, {
      method: 'DELETE',
      body: JSON.stringify({ actorUserId: tokenId }),
      headers: { 'Content-Type': 'application/json' },
    })
    await loadConversations()
    return conv
  }, [tokenId, loadConversations])

  const leaveGroup = useCallback(async (conversationId: string) => {
    if (!tokenId) throw new Error('Not initialized')
    const out = await apiFetch<any>(`/api/dm/groups/${conversationId}/leave`, {
      method: 'POST',
      body: JSON.stringify({ userId: tokenId }),
      headers: { 'Content-Type': 'application/json' },
    })
    await loadConversations()
    return out
  }, [tokenId, loadConversations])

  const renameGroup = useCallback(async (conversationId: string, name: string) => {
    if (!tokenId) throw new Error('Not initialized')
    const out = await apiFetch<any>(`/api/dm/groups/${conversationId}`, {
      method: 'PATCH',
      body: JSON.stringify({ userId: tokenId, name }),
      headers: { 'Content-Type': 'application/json' },
    })
    await loadConversations()
    return out
  }, [tokenId, loadConversations])

  const updateGroupAvatar = useCallback(async (conversationId: string, avatarUrl: string | null) => {
    if (!tokenId) throw new Error('Not initialized')
    const out = await apiFetch<any>(`/api/dm/groups/${conversationId}`, {
      method: 'PATCH',
      body: JSON.stringify({ userId: tokenId, avatarUrl }),
      headers: { 'Content-Type': 'application/json' },
    })
    await loadConversations()
    return out
  }, [tokenId, loadConversations])

  const mintInvite = useCallback(async (conversationId: string, params: { expiresAt: string; maxUses: number }) => {
    if (!tokenId) throw new Error('Not initialized')
    return apiFetch<any>(`/api/dm/groups/${conversationId}/invites`, {
      method: 'POST',
      body: JSON.stringify({ userId: tokenId, ...params }),
      headers: { 'Content-Type': 'application/json' },
    })
  }, [tokenId])

  const revokeInvite = useCallback(async (conversationId: string, inviteId: string) => {
    if (!tokenId) throw new Error('Not initialized')
    return apiFetch<any>(`/api/dm/groups/${conversationId}/invites/${inviteId}`, {
      method: 'DELETE',
      body: JSON.stringify({ userId: tokenId }),
      headers: { 'Content-Type': 'application/json' },
    })
  }, [tokenId])

  const listInvites = useCallback(async (conversationId: string) => {
    if (!tokenId) throw new Error('Not initialized')
    return apiFetch<{ invites: any[] }>(`/api/dm/groups/${conversationId}/invites?userId=${tokenId}`)
  }, [tokenId])

  const previewInvite = useCallback(async (token: string) => {
    return apiFetch<any>(`/api/dm/groups/join/${encodeURIComponent(token)}`)
  }, [])

  const redeemInvite = useCallback(async (token: string) => {
    if (!tokenId) throw new Error('Not initialized')
    const out = await apiFetch<any>(`/api/dm/groups/join/${encodeURIComponent(token)}`, {
      method: 'POST',
      body: JSON.stringify({ userId: tokenId }),
      headers: { 'Content-Type': 'application/json' },
    })
    await loadConversations()
    return out
  }, [tokenId, loadConversations])

  const setAllowGroupInvites = useCallback(async (allow: boolean) => {
    if (!tokenId) throw new Error('Not initialized')
    return apiFetch<{ allowGroupInvites: boolean }>('/api/dm/groups/settings', {
      method: 'PUT',
      body: JSON.stringify({ userId: tokenId, allowGroupInvites: allow }),
      headers: { 'Content-Type': 'application/json' },
    })
  }, [tokenId])

  return {
    isInitialized,
    needsKeyDerivation: needsKeyDerivation && checkedTokenIdRef.current === tokenId,
    isLoading,
    conversationsLoading,
    conversationsLoaded,
    error,
    initializeClient,
    conversations,
    hasMoreConversations,
    loadMoreConversations: () => loadConversations(true),
    startConversation,
    clearUnreadCount,
    refreshConversations: loadConversations,
    // Inbox tabs (Main / Requests).
    inbox,
    setInbox,
    requestCount,
    refreshRequestCount,
    acceptConversation,
    // Group operations.
    createGroup,
    addMembers,
    removeMember,
    leaveGroup,
    renameGroup,
    updateGroupAvatar,
    mintInvite,
    revokeInvite,
    listInvites,
    previewInvite,
    redeemInvite,
    setAllowGroupInvites,
  }
}

export type DmMessagesGroupContext = {
  /** True when conversation.type === 'GROUP'. Drives encryption keyset
   *  on send + per-sender ECDH on decrypt. */
  isGroup: boolean
  /** Active members (incl. self), with publicKey. Sender uses these to
   *  fan out sealed-per-recipient ciphertext on POST /api/dm/messages. */
  members: Array<{ userId: number; publicKey: string }>
}

export function useDmMessages(
  conversationId: string,
  tokenId?: number,
  peerUserId?: number,
  groupContext?: DmMessagesGroupContext,
) {
  const [messages, setMessages] = useState<UiMessage[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [isLoadingOlder, setIsLoadingOlder] = useState(false)
  const [hasMoreMessages, setHasMoreMessages] = useState(true)
  const [isSending, setIsSending] = useState(false)
  const [peerLastReadAt, setPeerLastReadAt] = useState<string | null>(null)

  // Clear messages immediately when conversation changes
  useEffect(() => {
    setMessages([])
    setPeerLastReadAt(null)
    setHasMoreMessages(true)
  }, [conversationId])

  // Load and decrypt messages
  useEffect(() => {
    if (!conversationId || !tokenId) return
    // peerUserId is meaningful for DMs only; for groups it's always undefined.
    if (!groupContext?.isGroup && peerUserId === undefined) return

    let cancelled = false

    const load = async () => {
      setIsLoading(true)
      try {
        const data = await apiFetch<{ messages: any[], peerLastReadAt: string | null }>(
          `/api/dm/conversations/${conversationId}/messages?userId=${tokenId}`
        )

        if (cancelled) return

        setPeerLastReadAt(data.peerLastReadAt || null)

        // For DMs, one shared secret covers every message. For groups,
        // we resolve per-sender on the fly inside the loop below.
        const sharedSecret = groupContext?.isGroup
          ? null
          : await getOrComputeSharedSecret(conversationId, tokenId, peerUserId)

        if (!groupContext?.isGroup && !sharedSecret) {
          // Can't decrypt yet — show encrypted messages as-is
          setMessages(data.messages.map((msg: any) => ({
            id: msg.id,
            content: '[Encrypted]',
            senderId: msg.senderId,
            createdAt: msg.createdAt,
            status: msg.status,
            conversationId: msg.conversationId,
            isFromCurrentUser: msg.senderId === tokenId,
            reactions: msg.reactions || [],
            replyToMessageId: msg.replyToMessageId || null,
            sender: msg.sender ? {
              user: {
                username: msg.sender.user?.username || 'Unknown',
                displayName: msg.sender.user?.displayName,
                avatarUrl: msg.sender.user?.avatarUrl,
                tokenId: msg.senderId
              }
            } : undefined
          })))
          return
        }

        // Decrypt each message
        const decryptedMessages: UiMessage[] = []
        for (const msg of data.messages) {
          // Handle tombstoned (deleted) messages
          if (msg.contentType === 'deleted') {
            decryptedMessages.push({
              id: msg.id,
              content: '',
              contentType: 'deleted',
              senderId: msg.senderId,
              createdAt: msg.createdAt,
              status: msg.status,
              conversationId: msg.conversationId,
              isFromCurrentUser: msg.senderId === tokenId,
              reactions: msg.reactions || [],
              replyToMessageId: msg.replyToMessageId || null,
              sender: msg.sender ? {
                user: {
                  username: msg.sender.user?.username || 'Unknown',
                  displayName: msg.sender.user?.displayName,
                  avatarUrl: msg.sender.user?.avatarUrl,
                  tokenId: msg.senderId
                }
              } : undefined
            })
            continue
          }

          // Resolve the AES key for THIS message — per-sender for groups,
          // single conversation key for DMs.
          let key: CryptoKey | null = sharedSecret
          if (groupContext?.isGroup && privateKeyRef) {
            const sender = groupContext.members.find(m => m.userId === msg.senderId)
            if (sender) {
              key = await computeSharedSecretForPeer(privateKeyRef, sender.userId, sender.publicKey)
            } else {
              key = null
            }
          }

          const msgRecipientId = groupContext?.isGroup
            ? tokenId
            : (msg.senderId === tokenId ? (peerUserId ?? tokenId) : tokenId)
          const msgAad = buildDmAad({
            conversationId,
            senderId: msg.senderId,
            recipientId: msgRecipientId,
          })

          let content: string
          let decryptOk = false
          if (!key) {
            content = '[Unable to decrypt]'
          } else {
            try {
              content = await decrypt(msg.encryptedPayload, key, msgAad)
              decryptOk = true
            } catch {
              content = '[Unable to decrypt]'
            }
          }

          // Decrypt edit history if present
          let editHistory: Array<{ content: string; editedAt: string }> | undefined
          if (msg.editHistory && key) {
            try {
              const historyEntries = JSON.parse(msg.editHistory)
              editHistory = []
              for (const entry of historyEntries) {
                const parsed = JSON.parse(entry)
                try {
                  const decryptedContent = await decrypt(parsed.encryptedPayload, key, msgAad)
                  editHistory.push({ content: decryptedContent, editedAt: parsed.editedAt })
                } catch {
                  editHistory.push({ content: '[Unable to decrypt]', editedAt: parsed.editedAt })
                }
              }
            } catch {}
          }

          decryptedMessages.push({
            id: msg.id,
            content,
            contentType: msg.contentType,
            editHistory,
            senderId: msg.senderId,
            createdAt: msg.createdAt,
            status: msg.status,
            conversationId: msg.conversationId,
            isFromCurrentUser: msg.senderId === tokenId,
            reactions: msg.reactions || [],
            replyToMessageId: msg.replyToMessageId || null,
            verifiedSender: msg.verifiedSender ?? null,
            decryptOk,
            sender: msg.sender ? {
              user: {
                username: msg.sender.user?.username || 'Unknown',
                displayName: msg.sender.user?.displayName,
                avatarUrl: msg.sender.user?.avatarUrl,
                tokenId: msg.senderId
              }
            } : undefined
          })
        }

        if (!cancelled) {
          setMessages(decryptedMessages)
          setHasMoreMessages(data.messages.length >= 50) // If we got a full page, there might be more
        }
      } catch (err) {
        console.error('[DM] Failed to load messages:', err)
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }

    load()
    return () => { cancelled = true }
  }, [conversationId, tokenId, peerUserId, groupContext])

  const sendMessage = useCallback(async (content: string, replyToMessageId?: string) => {
    if (!conversationId || !tokenId) return

    setIsSending(true)
    try {
      // Inner sender sig over the message envelope. Receivers verify
      // against DmIdentity.walletAddress for senderId — closes the
      // cross-instance forgery vector. Same canonicalization for DM
      // and group messages: recipientId is 0 for groups (no single
      // recipient), so the sig binds (senderId, conversationId,
      // contentType, encryptedPayload, timestamp). Audit fix
      // 2026-05-09 (Round 7 #1b).
      const timestamp = Date.now()
      const contentType = 'text'

      let body: Record<string, any>
      if (groupContext?.isGroup) {
        if (!privateKeyRef) {
          throw new Error('Cannot encrypt: keys not derived. Try re-enabling DMs.')
        }
        const recipientPayloads = await encryptForRecipients(
          content,
          privateKeyRef,
          groupContext.members,
          { conversationId, senderId: tokenId },
        )
        // For groups, sign over the ciphertext encrypted to the
        // sender's OWN identity key (which they always include). Every
        // group member also receives a per-recipient ciphertext, but
        // the sig binds to one canonical bytestring everyone can find
        // — the sender's self-payload (recipientPayloads[tokenId]).
        const senderPayload = recipientPayloads[tokenId]
          ?? Object.values(recipientPayloads)[0]
          ?? ''
        const envelopeForSig: SenderEnvelope = {
          encryptedPayload: senderPayload,
          senderId: tokenId,
          recipientId: 0,
          conversationId,
          contentType,
          timestamp,
        }
        const senderSig = await signSenderEnvelope(envelopeForSig, privateKeyRef)
        body = {
          conversationId,
          senderId: tokenId,
          recipientPayloads,
          contentType,
          timestamp,
          senderSig,
          ...(replyToMessageId ? { replyToMessageId } : {}),
        }
      } else {
        const sharedSecret = await getOrComputeSharedSecret(conversationId, tokenId, peerUserId)
        if (!sharedSecret) throw new Error('Cannot encrypt: encryption key not available. Try re-enabling DMs.')
        if (!privateKeyRef) throw new Error('Cannot sign: DM identity key not available.')
        const sendAad = peerUserId !== undefined
          ? buildDmAad({ conversationId, senderId: tokenId, recipientId: peerUserId })
          : undefined
        const encryptedPayload = sendAad
          ? await encrypt(content, sharedSecret, KDF_VERSION_V3, sendAad)
          : await encrypt(content, sharedSecret)
        const envelopeForSig: SenderEnvelope = {
          encryptedPayload,
          senderId: tokenId,
          recipientId: peerUserId ?? 0,
          conversationId,
          contentType,
          timestamp,
        }
        const senderSig = await signSenderEnvelope(envelopeForSig, privateKeyRef)
        body = {
          conversationId,
          senderId: tokenId,
          encryptedPayload,
          contentType,
          timestamp,
          senderSig,
          ...(replyToMessageId ? { replyToMessageId } : {}),
        }
      }

      // Use direct fetch instead of apiFetch so we can parse structured error bodies
      const res = await fetch('/api/dm/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAuthHeaders(),
          ...(tokenId ? { 'x-user-id': String(tokenId) } : {})
        },
        body: JSON.stringify(body)
      })

      const msg = await res.json()

      if (!res.ok) {
        if (msg.error === 'DM_PRIVACY') {
          const privacyErr = new Error(msg.message) as any
          privacyErr.code = 'DM_PRIVACY'
          privacyErr.reason = msg.reason
          privacyErr.peer = msg.peer
          throw privacyErr
        }
        throw new Error(msg.error || `API ${res.status} ${res.statusText}`)
      }

      // Add decrypted message to local state optimistically
      setMessages(prev => [...prev, {
        id: msg.id,
        content,
        senderId: tokenId,
        createdAt: msg.createdAt,
        status: 'SENT',
        conversationId,
        isFromCurrentUser: true,
        replyToMessageId: msg.replyToMessageId || null,
        sender: msg.sender ? {
          user: {
            username: msg.sender.user?.username || 'Unknown',
            displayName: msg.sender.user?.displayName,
            avatarUrl: msg.sender.user?.avatarUrl,
            tokenId
          }
        } : undefined
      }])
    } finally {
      setIsSending(false)
    }
  }, [conversationId, tokenId, peerUserId, groupContext])

  const markAsRead = useCallback(async () => {
    if (!tokenId || messages.length === 0) return

    const unreadIds = messages
      .filter(m => !m.isFromCurrentUser)
      .map(m => m.id)

    if (unreadIds.length === 0) return

    try {
      await apiFetch('/api/dm/messages/read', {
        method: 'POST',
        body: JSON.stringify({ messageIds: unreadIds, userId: tokenId })
      })
    } catch (err) {
      console.error('[DM] Failed to mark messages as read:', err)
    }
  }, [tokenId, messages])

  // Handle incoming WebSocket messages
  const addIncomingMessage = useCallback(async (encryptedMsg: any) => {
    if (encryptedMsg.conversationId !== conversationId) return
    if (encryptedMsg.senderId === tokenId) return // Skip own messages

    try {
      // System events arrive without payloads — surface a marker row
      // and skip the decrypt path entirely.
      if (encryptedMsg.contentType?.startsWith('system:')) {
        setMessages(prev => {
          if (prev.some(m => m.id === encryptedMsg.id)) return prev
          return [...prev, {
            id: encryptedMsg.id,
            content: renderSystemPreview(encryptedMsg.contentType),
            contentType: encryptedMsg.contentType,
            senderId: encryptedMsg.senderId,
            createdAt: encryptedMsg.createdAt,
            status: encryptedMsg.status || 'SENT',
            conversationId: encryptedMsg.conversationId,
            isFromCurrentUser: false,
            replyToMessageId: null,
          }]
        })
        return
      }

      // For group messages, the FE only receives the system-level
      // broadcast with no per-recipient ciphertext; we hop to the REST
      // GET to pull THIS user's row for that message. Cheap; runs once
      // per inbound group message. For DMs, the WS payload already
      // carries encryptedPayload so we decrypt directly.
      let cipher = encryptedMsg.encryptedPayload as string | undefined
      if (groupContext?.isGroup && !cipher && tokenId) {
        try {
          const fresh = await apiFetch<{ messages: any[] }>(
            `/api/dm/conversations/${conversationId}/messages?userId=${tokenId}&limit=1`,
          )
          const match = fresh.messages?.find((m: any) => m.id === encryptedMsg.id)
          cipher = match?.encryptedPayload
        } catch { /* leave cipher undefined */ }
      }

      let key: CryptoKey | null = null
      if (groupContext?.isGroup && privateKeyRef) {
        const sender = groupContext.members.find(m => m.userId === encryptedMsg.senderId)
        if (sender) key = await computeSharedSecretForPeer(privateKeyRef, sender.userId, sender.publicKey)
      } else {
        key = await getOrComputeSharedSecret(conversationId, tokenId!, peerUserId)
      }

      let content = '[Encrypted]'
      if (key && cipher) {
        try {
          const wsAad = tokenId
            ? buildDmAad({
                conversationId,
                senderId: encryptedMsg.senderId,
                recipientId: groupContext?.isGroup
                  ? tokenId
                  : (encryptedMsg.senderId === tokenId ? (peerUserId ?? tokenId) : tokenId),
              })
            : undefined
          content = await decrypt(cipher, key, wsAad)
        } catch {
          content = '[Unable to decrypt]'
        }
      }

      setMessages(prev => {
        if (prev.some(m => m.id === encryptedMsg.id)) return prev
        return [...prev, {
          id: encryptedMsg.id,
          content,
          senderId: encryptedMsg.senderId,
          createdAt: encryptedMsg.createdAt,
          status: encryptedMsg.status || 'SENT',
          conversationId: encryptedMsg.conversationId,
          isFromCurrentUser: false,
          replyToMessageId: encryptedMsg.replyToMessageId || null,
          sender: encryptedMsg.sender ? {
            user: {
              username: encryptedMsg.sender.user?.username || 'Unknown',
              displayName: encryptedMsg.sender.user?.displayName,
              avatarUrl: encryptedMsg.sender.user?.avatarUrl,
              tokenId: encryptedMsg.senderId
            }
          } : undefined
        }]
      })
    } catch (err) {
      console.error('[DM] Failed to process incoming message:', err)
    }
  }, [conversationId, tokenId, peerUserId, groupContext])

  const loadOlderMessages = useCallback(async () => {
    if (!conversationId || !tokenId || isLoadingOlder || !hasMoreMessages || messages.length === 0) return

    const oldestMessage = messages[0]
    setIsLoadingOlder(true)

    try {
      const data = await apiFetch<{ messages: any[] }>(
        `/api/dm/conversations/${conversationId}/messages?userId=${tokenId}&before=${oldestMessage.id}`
      )

      if (data.messages.length === 0) {
        setHasMoreMessages(false)
        return
      }

      if (data.messages.length < 50) {
        setHasMoreMessages(false)
      }

      const sharedSecret = groupContext?.isGroup
        ? null
        : await getOrComputeSharedSecret(conversationId, tokenId, peerUserId)
      if (!groupContext?.isGroup && !sharedSecret) return

      const decrypted: UiMessage[] = []
      for (const msg of data.messages) {
        if (msg.contentType === 'deleted') {
          decrypted.push({
            id: msg.id, content: '', contentType: 'deleted',
            senderId: msg.senderId, createdAt: msg.createdAt, status: msg.status,
            conversationId: msg.conversationId, isFromCurrentUser: msg.senderId === tokenId,
            replyToMessageId: msg.replyToMessageId || null,
            sender: msg.sender ? { user: { username: msg.sender.user?.username || 'Unknown', displayName: msg.sender.user?.displayName, avatarUrl: msg.sender.user?.avatarUrl, tokenId: msg.senderId } } : undefined
          })
          continue
        }

        let key: CryptoKey | null = sharedSecret
        if (groupContext?.isGroup && privateKeyRef) {
          const sender = groupContext.members.find(m => m.userId === msg.senderId)
          key = sender ? await computeSharedSecretForPeer(privateKeyRef, sender.userId, sender.publicKey) : null
        }

        const olderRecipientId = groupContext?.isGroup
          ? tokenId
          : (msg.senderId === tokenId ? (peerUserId ?? tokenId) : tokenId)
        const olderAad = buildDmAad({
          conversationId,
          senderId: msg.senderId,
          recipientId: olderRecipientId,
        })

        let content: string
        if (!key) content = '[Unable to decrypt]'
        else { try { content = await decrypt(msg.encryptedPayload, key, olderAad) } catch { content = '[Unable to decrypt]' } }

        let editHistory: Array<{ content: string; editedAt: string }> | undefined
        if (msg.editHistory && key) {
          try {
            const entries = JSON.parse(msg.editHistory)
            editHistory = []
            for (const entry of entries) {
              const parsed = JSON.parse(entry)
              try { editHistory.push({ content: await decrypt(parsed.encryptedPayload, key, olderAad), editedAt: parsed.editedAt }) }
              catch { editHistory.push({ content: '[Unable to decrypt]', editedAt: parsed.editedAt }) }
            }
          } catch {}
        }

        decrypted.push({
          id: msg.id, content, contentType: msg.contentType, editHistory,
          senderId: msg.senderId, createdAt: msg.createdAt, status: msg.status,
          conversationId: msg.conversationId, isFromCurrentUser: msg.senderId === tokenId,
          replyToMessageId: msg.replyToMessageId || null,
          sender: msg.sender ? { user: { username: msg.sender.user?.username || 'Unknown', displayName: msg.sender.user?.displayName, avatarUrl: msg.sender.user?.avatarUrl, tokenId: msg.senderId } } : undefined
        })
      }

      // Prepend older messages
      setMessages(prev => [...decrypted, ...prev])
    } catch (err) {
      console.error('[DM] Failed to load older messages:', err)
    } finally {
      setIsLoadingOlder(false)
    }
  }, [conversationId, tokenId, peerUserId, groupContext, isLoadingOlder, hasMoreMessages, messages])

  const getSharedSecret = useCallback(async (): Promise<CryptoKey | null> => {
    if (!conversationId || !tokenId) return null
    return getOrComputeSharedSecret(conversationId, tokenId, peerUserId)
  }, [conversationId, tokenId, peerUserId])

  const editMessage = useCallback(async (messageId: string, newContent: string) => {
    if (!conversationId || !tokenId) return

    if (groupContext?.isGroup) {
      // v1 group edits replace the per-recipient ciphertext set wholesale —
      // no per-recipient edit history. Sender re-encrypts to ALL active
      // members and PATCH'es the message; the route layer accepts a
      // recipientPayloads map alongside encryptedPayload (DM-only field).
      if (!privateKeyRef) throw new Error('Cannot encrypt: keys not derived')
      const recipientPayloads = await encryptForRecipients(
        newContent,
        privateKeyRef,
        groupContext.members,
        { conversationId, senderId: tokenId },
      )
      await apiFetch(`/api/dm/messages/${messageId}`, {
        method: 'PATCH',
        body: JSON.stringify({ recipientPayloads }),
      })
      setMessages(prev => prev.map(m =>
        m.id === messageId ? { ...m, content: newContent } : m,
      ))
      return
    }

    const sharedSecret = await getOrComputeSharedSecret(conversationId, tokenId, peerUserId)
    if (!sharedSecret) throw new Error('Cannot encrypt')

    // Find original message to pass its encrypted payload as history
    const original = messages.find(m => m.id === messageId)
    const editAad = peerUserId !== undefined
      ? buildDmAad({ conversationId, senderId: tokenId, recipientId: peerUserId })
      : undefined
    const previousEncryptedPayload = original
      ? (editAad
          ? await encrypt(original.content, sharedSecret, KDF_VERSION_V3, editAad)
          : await encrypt(original.content, sharedSecret))
      : undefined

    const encryptedPayload = editAad
      ? await encrypt(newContent, sharedSecret, KDF_VERSION_V3, editAad)
      : await encrypt(newContent, sharedSecret)

    await apiFetch(`/api/dm/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ encryptedPayload, previousEncryptedPayload })
    })

    // Update local state
    setMessages(prev => prev.map(m =>
      m.id === messageId
        ? { ...m, content: newContent, editHistory: [...(m.editHistory || []), { content: m.content, editedAt: new Date().toISOString() }] }
        : m
    ))
  }, [conversationId, tokenId, peerUserId, groupContext, messages])

  const deleteForMe = useCallback(async (messageId: string) => {
    if (!tokenId) return

    await apiFetch(`/api/dm/messages/${messageId}/hide`, {
      method: 'POST',
      body: JSON.stringify({ userId: tokenId })
    })

    // Remove from local state
    setMessages(prev => prev.filter(m => m.id !== messageId))
  }, [tokenId])

  const deleteForEveryone = useCallback(async (messageId: string) => {
    await apiFetch(`/api/dm/messages/${messageId}`, {
      method: 'DELETE'
    })

    // Replace with tombstone in local state
    setMessages(prev => prev.map(m =>
      m.id === messageId
        ? { ...m, content: '', contentType: 'deleted', editHistory: undefined }
        : m
    ))
  }, [])

  /**
   * Toggle a reaction on a message. Optimistic — flips local state
   * immediately, the websocket event reconciles for everyone (and us)
   * once the server has persisted. If the API rejects, the websocket
   * event simply never arrives, so the local state stays optimistic;
   * caller can verify by hitting the endpoint and checking the response
   * body if they want strict accuracy.
   */
  const toggleReaction = useCallback(async (messageId: string, emoji: string) => {
    if (!tokenId) return
    setMessages(prev => prev.map(m => {
      if (m.id !== messageId) return m
      const reactions = m.reactions || []
      const existing = reactions.find(r => r.userId === tokenId && r.emoji === emoji)
      if (existing) {
        return { ...m, reactions: reactions.filter(r => r.id !== existing.id) }
      }
      // Synthetic id — websocket event will replace with real one when it lands.
      return {
        ...m,
        reactions: [
          ...reactions,
          { id: -Date.now(), userId: tokenId, emoji, createdAt: new Date().toISOString() },
        ],
      }
    }))
    try {
      await apiFetch<{ added: boolean }>(`/api/dm/messages/${messageId}/reactions`, {
        method: 'POST',
        body: JSON.stringify({ userId: tokenId, emoji }),
      })
    } catch (err) {
      console.error('[DM] Failed to toggle reaction:', err)
      // Roll the optimistic flip back on error so the UI matches the
      // server. The user can retry if it was transient.
      setMessages(prev => prev.map(m => {
        if (m.id !== messageId) return m
        const reactions = m.reactions || []
        const existing = reactions.find(r => r.userId === tokenId && r.emoji === emoji && r.id < 0)
        if (existing) {
          return { ...m, reactions: reactions.filter(r => r.id !== existing.id) }
        }
        // Couldn't find the optimistic insert — leave the (possibly
        // stale) state and let the next page load reconcile.
        return m
      }))
    }
  }, [tokenId])

  /**
   * Apply a reaction-{added,removed} websocket event to local state.
   * Idempotent against the optimistic insert from toggleReaction.
   */
  const applyReactionEvent = useCallback((payload: {
    messageId: string
    userId: number
    emoji: string
    added: boolean
    id?: number
  }) => {
    setMessages(prev => prev.map(m => {
      if (m.id !== payload.messageId) return m
      const reactions = m.reactions || []
      if (payload.added) {
        // Replace any optimistic placeholder for the same (userId, emoji)
        // with the canonical row. If neither exists yet (peer reacted),
        // append.
        const placeholderIdx = reactions.findIndex(r => r.userId === payload.userId && r.emoji === payload.emoji)
        if (placeholderIdx >= 0) return m // already present, nothing to do
        return {
          ...m,
          reactions: [
            ...reactions,
            { id: payload.id ?? Date.now(), userId: payload.userId, emoji: payload.emoji, createdAt: new Date().toISOString() },
          ],
        }
      }
      // Removed — drop matching (userId, emoji) regardless of id.
      return {
        ...m,
        reactions: reactions.filter(r => !(r.userId === payload.userId && r.emoji === payload.emoji)),
      }
    }))
  }, [])

  return { messages, isLoading, isLoadingOlder, hasMoreMessages, loadOlderMessages, isSending, sendMessage, editMessage, deleteForMe, deleteForEveryone, markAsRead, addIncomingMessage, peerLastReadAt, getSharedSecret, toggleReaction, applyReactionEvent }
}

function renderSystemPreview(contentType: string): string {
  switch (contentType) {
    case 'system:created':         return 'Group created'
    case 'system:added':           return 'New member added'
    case 'system:removed':         return 'A member was removed'
    case 'system:left':            return 'A member left'
    case 'system:renamed':         return 'Group renamed'
    case 'system:avatarChanged':   return 'Group avatar updated'
    case 'system:ownerTransferred':return 'Group ownership transferred'
    default:                       return ''
  }
}

// Module-scoped cache for peer DM public keys. The conversation list refresh
// pulls a key per peer; without caching, switching tabs / reloading kicks N
// requests for the same N peers we already saw last second. Keys are stable
// per user — they only change if a peer re-derives, in which case the next
// "decrypt failed" path will refetch.
const peerPublicKeyCache = new Map<number, string>()

// Module-scoped cache mapping conversationId → peer userId so the encrypt
// path can resolve the peer without the conversations list. Brand-new
// conversations are absent from /api/dm/conversations (the API filters out
// empty ones), so the legacy fallback inside getOrComputeSharedSecret would
// fail on the user's first message; seeding this map at conversation
// creation + load time keeps the encrypt path one-shot.
const conversationPeerCache = new Map<string, number>()

async function getPeerPublicKey(peerUserId: number): Promise<string | null> {
  const cached = peerPublicKeyCache.get(peerUserId)
  if (cached) return cached
  const peerData = await fetch(`${API_HOST}/api/dm/identity/${peerUserId}`).then(r => r.json())
  if (!peerData?.publicKey) return null
  peerPublicKeyCache.set(peerUserId, peerData.publicKey)
  return peerData.publicKey
}

/**
 * Get or compute the shared secret for a conversation.
 * Pass `peerUserId` to skip the conversations-list fetch — the previous
 * implementation called /api/dm/conversations on every invocation just to
 * find the peer, so a 20-conversation inbox load triggered 20 redundant
 * /api/dm/conversations requests. Callers that don't already know the peer
 * (e.g. shared-secret used after a websocket message arrives without a
 * cached conversation) can omit the param to keep the legacy behavior.
 */
async function getOrComputeSharedSecret(
  conversationId: string,
  currentUserId: number,
  peerUserId?: number,
): Promise<CryptoKey | null> {
  if (!privateKeyRef) return null

  try {
    let resolvedPeerId = peerUserId ?? conversationPeerCache.get(conversationId)
    if (resolvedPeerId === undefined) {
      // Fallback: look up the conversation to find the peer. Kept for
      // callers without the peer in hand AND without a cached entry —
      // mostly a safety net for legacy callers / WS message-arrival
      // paths where the conversation list refresh hasn't run yet.
      const data = await apiFetch<{ conversations: any[] }>(`/api/dm/conversations?userId=${currentUserId}`)
      const conv = data.conversations?.find((c: any) => c.id === conversationId)
      if (!conv) return null
      const peer = conv.participants.find((p: any) => p.userId !== currentUserId)
      if (!peer) return null
      resolvedPeerId = peer.userId
      conversationPeerCache.set(conversationId, peer.userId)
    }

    const publicKey = await getPeerPublicKey(resolvedPeerId!)
    if (!publicKey) return null

    return computeSharedSecret(privateKeyRef, publicKey, resolvedPeerId!, conversationId)
  } catch (err) {
    console.error('[DM] Failed to compute shared secret:', err)
    return null
  }
}
