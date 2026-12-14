/**
 * RotateEcdsaFallbackDialog.tsx
 *
 * Allows a Population B user to rotate their secp256k1 ecdsaFallback key.
 *
 * Flow (save-before-mutate 2-step):
 *   1. User enters a NEW vault password + confirmation (with strength meter).
 *   2. Step 1 — User clicks "Download backup" →
 *      a. Generate fresh secp256k1 keypair.
 *      b. Encrypt with new vault password → new BackupBlob.
 *      c. Save prepared keypair + blob in component state (`pendingRotation`)
 *         and immediately trigger `downloadBackupBlob` so the user has the
 *         file BEFORE any irreversible on-chain mutation.
 *   3. Step 2 — User clicks "Rotate recovery key" →
 *      a. Submit `SmartEOA.rotateEcdsaFallback(newPubkey)` via `onRotate`.
 *      b. On error, keep `pendingRotation` intact so retrying reuses the exact
 *         same keypair/blob already downloaded.
 *      c. On success, keep `pendingRotation` intact until the modal closes so
 *         the user can re-download the backup if needed, and surface a warning
 *         if syncing the encrypted backup to the server failed.
 *
 * Sponsor note: SmartEOA.rotateEcdsaFallback is NOT covered by the v5
 * sponsor entry points (only mintAndDeposit, depositFor, authenticate are).
 * Population B users must therefore fund their own EOA with a small amount
 * of ETH to submit this tx directly. If `needsEthFunding` is true the dialog
 * shows the user's EOA address with a copy button and a clear warning.
 *
 * For Wave 3, the parent decides whether sponsoring is available. If it is,
 * `onRotate` abstracts the signing + submission. If not, the parent should
 * set `needsEthFunding: true` and the dialog informs the user.
 */

import React, { useState, useCallback, useEffect } from 'react'
import { HiRefresh, HiExclamation, HiClipboard, HiCheck } from 'react-icons/hi'
import ModalWrapper from '~/components/modals/ModalWrapper'
import ModalHeader from '~/components/modals/ModalHeader'
import { useTheme } from '~/hooks/useTheme'
import { useT } from '~/i18n/I18nProvider'
import { StrengthMeter, MIN_VAULT_PASSWORD_LENGTH } from './StrengthMeter'
import { generateSecp256k1Keypair } from '~/services/identity/secp256k1Key'
import { encryptBackupBlob, type BackupBlob } from '~/services/identity/backupBlob'
import { downloadBackupBlob } from '~/services/identity/cloudBackup'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RotateResult {
  /** Ethereum address of the new secp256k1 key (new ecdsaFallback address). */
  newEcdsaAddress: `0x${string}`
  /**
   * Encrypted BackupBlob JSON as a string — pass to the caller to download.
   * The dialog downloads it automatically after a successful rotation.
   */
  newBlobJson: string
}

export interface RotateEcdsaFallbackDialogProps {
  open: boolean
  onClose: () => void

  /** Current EOA address of the connected Population B wallet. */
  walletAddress: `0x${string}`

  /** Current ecdsaFallback address shown in the "you are rotating away from" hint. */
  currentFallbackAddress?: `0x${string}`

  /**
   * When true, the sponsor does not support this action and the user must
   * fund their EOA directly. The dialog shows a "Send ETH to <address>"
   * notice instead of the rotate form.
   *
   * If false (default), show the rotate form and use `onRotate` to submit.
   */
  needsEthFunding?: boolean

  /**
   * Callback that submits the rotateEcdsaFallback tx and optionally syncs
   * the encrypted backup to the server.
   * Receives the new secp256k1 address, encrypted blob JSON, and optional
   * password context for client-side DM backup re-encryption.
   */
  onRotate: (
    newEcdsaAddress: `0x${string}`,
    newBlobJson: string,
    opts?: { currentPassword?: string; newPassword?: string; expectedVersion?: number },
  ) => Promise<void | { serverSyncFailed?: boolean; serverSyncError?: string; dmReencryptPreservedOldPassword?: boolean }>

  /**
   * Optional callback to retry syncing the encrypted backup blob to the server
   * when the initial post-rotation sync failed.
   */
  onRetrySync?: (
    blobJson: string,
    opts?: {
      currentPassword?: string
      newPassword?: string
      newEcdsaAddress?: `0x${string}`
      expectedVersion?: number
    },
  ) => Promise<void | { dmReencryptPreservedOldPassword?: boolean }>

  /**
   * Optional callback invoked once during Step 1 (Prepare) to pin the current
   * server WalletBlob version (0 if absent) for optimistic concurrency on PUT.
   */
  onFetchExpectedVersion?: () => Promise<number>

  /**
   * Optional pre-submit client-side check verifying whether `currentPassword`
   * can decrypt and validate the existing DM root key before submitting the
   * irreversible on-chain rotation tx.
   */
  onCheckDmReencrypt?: (
    currentPassword: string,
    newPassword: string,
  ) => Promise<'verified' | 'failed'>

  /** Optional username for the downloaded file name. */
  username?: string
}

// ─── Internal phase state ─────────────────────────────────────────────────────

type Phase =
  | { name: 'idle' }
  | { name: 'preparing' }
  | { name: 'submitting' }
  | { name: 'success' }
  | { name: 'error'; message: string }

interface PendingRotation {
  newEcdsaAddress: `0x${string}`
  blob: BackupBlob
  blobJson: string
  expectedVersion?: number
}

// ─── Component ────────────────────────────────────────────────────────────────

export function RotateEcdsaFallbackDialog({
  open,
  onClose,
  walletAddress,
  currentFallbackAddress,
  needsEthFunding = false,
  onRotate,
  onRetrySync,
  onFetchExpectedVersion,
  onCheckDmReencrypt,
  username = 'user',
}: RotateEcdsaFallbackDialogProps): JSX.Element {
  const { isDark } = useTheme()
  const t = useT()

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [phase, setPhase] = useState<Phase>({ name: 'idle' })
  const [copied, setCopied] = useState(false)
  const [pendingRotation, setPendingRotation] = useState<PendingRotation | null>(null)
  const [hasDownloaded, setHasDownloaded] = useState(false)
  const [hasConfirmedSaved, setHasConfirmedSaved] = useState(false)
  const [serverSyncFailed, setServerSyncFailed] = useState(false)
  const [dmReencryptPreservedOldPassword, setDmReencryptPreservedOldPassword] = useState(false)
  const [preSubmitDmNotice, setPreSubmitDmNotice] = useState<'none' | 'no_current_password' | 'verify_failed'>('none')
  const [retryingSync, setRetryingSync] = useState(false)
  const [syncRetrySuccess, setSyncRetrySuccess] = useState(false)
  const [syncRetryError, setSyncRetryError] = useState<string | null>(null)
  const [confirmCloseWhileUnsynced, setConfirmCloseWhileUnsynced] = useState(false)

  // Reset on open and close.
  useEffect(() => {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setShowNew(false)
    setShowConfirm(false)
    setPhase({ name: 'idle' })
    setCopied(false)
    setPendingRotation(null)
    setHasDownloaded(false)
    setHasConfirmedSaved(false)
    setServerSyncFailed(false)
    setDmReencryptPreservedOldPassword(false)
    setPreSubmitDmNotice('none')
    setRetryingSync(false)
    setSyncRetrySuccess(false)
    setSyncRetryError(null)
    setConfirmCloseWhileUnsynced(false)
  }, [open])

  const isTooShort = newPassword.length > 0 && newPassword.length < MIN_VAULT_PASSWORD_LENGTH
  const mismatch = confirmPassword.length > 0 && newPassword !== confirmPassword
  const canRotate =
    !needsEthFunding &&
    newPassword.length >= MIN_VAULT_PASSWORD_LENGTH &&
    newPassword === confirmPassword

  const handleCopyAddress = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(walletAddress)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard access denied — ignore
    }
  }, [walletAddress])

  const backupFilename = `caw-recovery-${username}.json`

  const handleNewPasswordChange = useCallback((value: string) => {
    setNewPassword(value)
    setPendingRotation(null)
    setHasDownloaded(false)
    setHasConfirmedSaved(false)
    setPreSubmitDmNotice('none')
    setPhase(prev => (prev.name === 'error' ? { name: 'idle' } : prev))
  }, [])

  const handleConfirmPasswordChange = useCallback((value: string) => {
    setConfirmPassword(value)
    setPendingRotation(null)
    setHasDownloaded(false)
    setHasConfirmedSaved(false)
    setPreSubmitDmNotice('none')
    setPhase(prev => (prev.name === 'error' ? { name: 'idle' } : prev))
  }, [])

  const handleDownloadPending = useCallback(() => {
    if (!pendingRotation) return
    downloadBackupBlob(pendingRotation.blob, backupFilename)
    setHasDownloaded(true)
  }, [pendingRotation, backupFilename])

  const handlePrepareBackup = useCallback(async () => {
    if (!canRotate || phase.name === 'preparing' || phase.name === 'submitting') return
    setPhase({ name: 'preparing' })

    try {
      const newKeypair = generateSecp256k1Keypair()
      const blob = await encryptBackupBlob(
        newKeypair.privateKey,
        newPassword,
        newKeypair.address,
      )
      const blobJson = JSON.stringify(blob, null, 2)

      // Pre-submit client-side check for DM backup re-encryption notice.
      if (!currentPassword.trim()) {
        setPreSubmitDmNotice('no_current_password')
      } else if (onCheckDmReencrypt) {
        try {
          const checkResult = await onCheckDmReencrypt(currentPassword, newPassword)
          setPreSubmitDmNotice(checkResult === 'verified' ? 'none' : 'verify_failed')
        } catch {
          setPreSubmitDmNotice('verify_failed')
        }
      } else {
        setPreSubmitDmNotice('none')
      }

      let expectedVersion: number | undefined
      if (onFetchExpectedVersion) {
        try {
          expectedVersion = await onFetchExpectedVersion()
        } catch {
          expectedVersion = undefined
        }
      }

      setPendingRotation({
        newEcdsaAddress: newKeypair.address,
        blob,
        blobJson,
        expectedVersion,
      })
      setHasDownloaded(false)
      setHasConfirmedSaved(false)
      setPhase({ name: 'idle' })
    } catch (err: unknown) {
      setPhase({
        name: 'error',
        message: err instanceof Error ? err.message : 'Failed to prepare backup',
      })
    }
  }, [canRotate, newPassword, currentPassword, onCheckDmReencrypt, onFetchExpectedVersion, phase.name])

  const handleConfirmRotate = useCallback(async () => {
    if (
      !canRotate ||
      !pendingRotation ||
      !hasDownloaded ||
      !hasConfirmedSaved ||
      phase.name === 'preparing' ||
      phase.name === 'submitting'
    ) {
      return
    }
    setPhase({ name: 'submitting' })

    try {
      const result = await onRotate(pendingRotation.newEcdsaAddress, pendingRotation.blobJson, {
        currentPassword: currentPassword || undefined,
        newPassword,
        ...(pendingRotation.expectedVersion !== undefined
          ? { expectedVersion: pendingRotation.expectedVersion }
          : {}),
      })
      setServerSyncFailed(Boolean(result?.serverSyncFailed))
      setDmReencryptPreservedOldPassword(Boolean(result?.dmReencryptPreservedOldPassword))
      setSyncRetrySuccess(false)
      setSyncRetryError(result?.serverSyncError ?? null)
      setPhase({ name: 'success' })
    } catch (err: unknown) {
      // Keep pendingRotation, hasDownloaded, and hasConfirmedSaved intact so
      // retrying reuses the exact same keypair/blob.
      setPhase({
        name: 'error',
        message: err instanceof Error ? err.message : 'Rotation failed',
      })
    }
  }, [canRotate, pendingRotation, hasDownloaded, hasConfirmedSaved, onRotate, phase.name, currentPassword, newPassword])

  const handleRetrySync = useCallback(async () => {
    if (!onRetrySync || !pendingRotation || retryingSync) return
    setRetryingSync(true)
    setSyncRetryError(null)
    try {
      const result = await onRetrySync(pendingRotation.blobJson, {
        currentPassword: currentPassword || undefined,
        newPassword,
        newEcdsaAddress: pendingRotation.newEcdsaAddress,
        ...(pendingRotation.expectedVersion !== undefined
          ? { expectedVersion: pendingRotation.expectedVersion }
          : {}),
      })
      setServerSyncFailed(false)
      setDmReencryptPreservedOldPassword(Boolean(result?.dmReencryptPreservedOldPassword))
      setConfirmCloseWhileUnsynced(false)
      setSyncRetrySuccess(true)
    } catch (err: unknown) {
      setServerSyncFailed(true)
      setSyncRetryError(err instanceof Error ? err.message : 'Failed to sync backup to server')
    } finally {
      setRetryingSync(false)
    }
  }, [onRetrySync, pendingRotation, retryingSync, currentPassword, newPassword])

  const handleRequestClose = useCallback(() => {
    if (phase.name === 'success' && serverSyncFailed && !confirmCloseWhileUnsynced) {
      setConfirmCloseWhileUnsynced(true)
      return
    }
    onClose()
  }, [phase.name, serverSyncFailed, confirmCloseWhileUnsynced, onClose])

  // ── Theme classes ──
  const strongClass = isDark ? 'text-white' : 'text-gray-900'
  const mutedClass = isDark ? 'text-white/60' : 'text-gray-500'
  const inputBg = isDark
    ? 'bg-white/5 border-white/20 text-white placeholder-white/30 focus:border-yellow-500/60'
    : 'bg-gray-50 border-gray-300 text-gray-900 placeholder-gray-400 focus:border-yellow-500'
  const subtleBg = isDark ? 'bg-white/5' : 'bg-gray-50'

  // ─────────────────────────────────────────────────────────────────────────
  // Render: needs ETH funding path
  // ─────────────────────────────────────────────────────────────────────────
  if (needsEthFunding) {
    return (
      <ModalWrapper
        isOpen={open}
        onClose={onClose}
        maxWidth="max-w-md"
        zIndex={80}
        usePortal
        backdropClass="bg-black/60"
      >
        <ModalHeader
          title={t('identity.rotate_fallback.title')}
          onClose={onClose}
          icon={<HiRefresh className="w-5 h-5 text-yellow-500" />}
          iconBg="bg-yellow-500/20"
        />

        <div className="px-4 pb-5 space-y-4">
          <div
            className={`rounded-lg p-4 border ${
              isDark ? 'bg-yellow-900/20 border-yellow-500/30' : 'bg-yellow-50 border-yellow-200'
            }`}
            data-testid="eth-funding-notice"
          >
            <p className={`text-sm font-medium mb-2 ${isDark ? 'text-yellow-300' : 'text-yellow-800'}`}>
              {t('identity.rotate_fallback.needs_eth_title')}
            </p>
            <p className={`text-sm mb-3 ${isDark ? 'text-yellow-400/70' : 'text-yellow-700'}`}>
              {t('identity.rotate_fallback.needs_eth_body')}
            </p>
            <div className={`rounded p-2 flex items-center gap-2 ${subtleBg}`}>
              <p className={`text-xs font-mono flex-1 break-all ${strongClass}`}>
                {walletAddress}
              </p>
              <button
                type="button"
                onClick={handleCopyAddress}
                data-testid="copy-address-btn"
                className={`flex-shrink-0 p-1.5 rounded transition-colors cursor-pointer ${
                  isDark ? 'text-white/60 hover:text-white hover:bg-white/10' : 'text-gray-500 hover:text-gray-700 hover:bg-gray-200'
                }`}
                aria-label="Copy address"
              >
                {copied
                  ? <HiCheck className="w-4 h-4 text-green-500" />
                  : <HiClipboard className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className={`w-full py-2.5 px-4 rounded-lg text-sm font-medium transition-colors cursor-pointer ${
              isDark ? 'bg-white/10 text-white hover:bg-white/20' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
            }`}
          >
            {t('common.close')}
          </button>
        </div>
      </ModalWrapper>
    )
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Render: rotate form
  // ─────────────────────────────────────────────────────────────────────────
  return (
    <ModalWrapper
      isOpen={open}
      onClose={handleRequestClose}
      maxWidth="max-w-md"
      zIndex={80}
      usePortal
      backdropClass="bg-black/60"
    >
      <ModalHeader
        title={t('identity.rotate_fallback.title')}
        onClose={handleRequestClose}
        icon={<HiRefresh className="w-5 h-5 text-yellow-500" />}
        iconBg="bg-yellow-500/20"
      />

      <div className="px-4 pb-5 space-y-4">

        {/* Big red warning */}
        <div className={`rounded-lg p-3 flex gap-2 ${
          isDark ? 'bg-red-900/30 border border-red-500/30' : 'bg-red-50 border border-red-200'
        }`}>
          <HiExclamation className={`w-4 h-4 mt-0.5 flex-shrink-0 ${isDark ? 'text-red-400' : 'text-red-600'}`} />
          <p className={`text-sm ${isDark ? 'text-red-300' : 'text-red-700'}`}>
            {t('identity.rotate_fallback.warning')}
          </p>
        </div>

        {/* Local-JSON-only user notice for decrypting historical DMs */}
        <div
          className={`rounded-lg p-3 border text-xs ${
            isDark ? 'bg-amber-900/20 border-amber-500/30 text-amber-200' : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
          data-testid="local-json-dm-notice"
        >
          {t('identity.rotate_fallback.local_json_dm_notice')}
        </div>

        {/* Current fallback address */}
        {currentFallbackAddress && (
          <div className={`rounded-lg p-3 ${isDark ? 'bg-white/5' : 'bg-gray-50'}`}>
            <p className={`text-xs font-medium mb-1 ${mutedClass}`}>
              {t('identity.rotate_fallback.current_label')}
            </p>
            <p className={`text-xs font-mono break-all ${strongClass}`}>
              {currentFallbackAddress}
            </p>
          </div>
        )}

        {/* Success state */}
        {phase.name === 'success' && (
          <div className="space-y-3">
            <div
              className={`rounded-lg p-4 ${isDark ? 'bg-green-900/30 border border-green-500/30' : 'bg-green-50 border border-green-200'}`}
              data-testid="rotate-success"
            >
              <p className={`text-sm font-medium ${isDark ? 'text-green-300' : 'text-green-800'}`}>
                {t('identity.rotate_fallback.success_title')}
              </p>
              <p className={`text-xs mt-1 ${isDark ? 'text-green-400/70' : 'text-green-700'}`}>
                {t('identity.rotate_fallback.success_body')}
              </p>
            </div>

            {serverSyncFailed && (
              <div
                className={`rounded-lg p-3 space-y-2 ${
                  isDark ? 'bg-amber-900/30 border border-amber-500/40' : 'bg-amber-50 border border-amber-300'
                }`}
                data-testid="server-sync-warning"
                role="alert"
              >
                <div className="flex gap-2">
                  <HiExclamation className={`w-4 h-4 mt-0.5 flex-shrink-0 ${isDark ? 'text-amber-400' : 'text-amber-600'}`} />
                  <p className={`text-xs ${isDark ? 'text-amber-200' : 'text-amber-800'}`}>
                    {t('identity.rotate_fallback.server_sync_warning')}
                  </p>
                </div>
                {syncRetryError && (
                  <p className={`text-xs ${isDark ? 'text-red-300' : 'text-red-700'}`} data-testid="retry-sync-error">
                    {syncRetryError}
                  </p>
                )}
                {onRetrySync && pendingRotation && (
                  <button
                    type="button"
                    data-testid="retry-server-sync-btn"
                    onClick={handleRetrySync}
                    disabled={retryingSync}
                    className={`w-full py-1.5 px-3 rounded text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                      isDark
                        ? 'bg-amber-500/20 text-amber-200 hover:bg-amber-500/30 border border-amber-500/40'
                        : 'bg-amber-100 text-amber-900 hover:bg-amber-200 border border-amber-300'
                    }`}
                  >
                    {retryingSync
                      ? t('identity.rotate_fallback.retrying_sync')
                      : t('identity.rotate_fallback.retry_sync_btn')}
                  </button>
                )}
              </div>
            )}

            {syncRetrySuccess && !serverSyncFailed && (
              <div
                className={`rounded-lg p-3 text-xs ${
                  isDark ? 'bg-green-900/20 border border-green-500/30 text-green-300' : 'bg-green-50 border border-green-200 text-green-800'
                }`}
                data-testid="server-sync-success"
              >
                {t('identity.rotate_fallback.server_sync_success')}
              </div>
            )}

            {dmReencryptPreservedOldPassword && (
              <div
                className={`rounded-lg p-3 text-xs border ${
                  isDark ? 'bg-amber-900/20 border-amber-500/30 text-amber-200' : 'bg-amber-50 border-amber-200 text-amber-800'
                }`}
                data-testid="dm-reencrypt-fallback-notice"
              >
                {t('identity.rotate_fallback.dm_reencrypt_fallback_notice')}
              </div>
            )}

            {pendingRotation && (
              <button
                type="button"
                data-testid="redownload-backup-btn"
                onClick={handleDownloadPending}
                className={`w-full py-2 px-4 rounded-lg text-sm font-medium border transition-colors cursor-pointer ${
                  isDark
                    ? 'border-white/20 bg-white/5 text-white hover:bg-white/10'
                    : 'border-gray-300 bg-white text-gray-800 hover:bg-gray-50'
                }`}
              >
                {t('identity.rotate_fallback.redownload_btn')}
              </button>
            )}

            {serverSyncFailed && confirmCloseWhileUnsynced && (
              <div
                className={`rounded-lg p-3 space-y-3 border ${
                  isDark ? 'bg-red-900/30 border-red-500/40' : 'bg-red-50 border-red-300'
                }`}
                data-testid="unsynced-close-confirm"
                role="alert"
              >
                <p className={`text-xs ${isDark ? 'text-red-200' : 'text-red-800'}`}>
                  {t('identity.rotate_fallback.unsynced_close_confirm')}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-testid="cancel-close-unsynced-btn"
                    onClick={() => setConfirmCloseWhileUnsynced(false)}
                    className={`flex-1 py-1.5 px-3 rounded text-xs font-medium transition-colors cursor-pointer ${
                      isDark ? 'bg-white/10 text-white hover:bg-white/20' : 'bg-gray-100 text-gray-800 hover:bg-gray-200'
                    }`}
                  >
                    {t('identity.rotate_fallback.keep_open_btn')}
                  </button>
                  <button
                    type="button"
                    data-testid="confirm-close-unsynced-btn"
                    onClick={onClose}
                    className="flex-1 py-1.5 px-3 rounded text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition-colors cursor-pointer"
                  >
                    {t('identity.rotate_fallback.close_anyway_btn')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {phase.name !== 'success' && (
          <>
            {/* Optional current vault password (used client-side to re-encrypt DM backup under new password) */}
            <div className="space-y-1">
              <label className={`block text-sm font-medium ${strongClass}`}>
                {t('identity.rotate_fallback.current_password_label')}
              </label>
              <input
                type="password"
                data-testid="current-password-input"
                value={currentPassword}
                onChange={e => setCurrentPassword(e.target.value)}
                placeholder={t('identity.rotate_fallback.current_password_placeholder')}
                autoComplete="current-password"
                className={`w-full px-3 py-2.5 rounded-lg border text-sm outline-none transition-colors ${inputBg}`}
              />
            </div>

            {/* New vault password */}
            <div className="space-y-1">
              <label className={`block text-sm font-medium ${strongClass}`}>
                {t('identity.rotate_fallback.new_password_label')}
              </label>
              <div className="relative">
                <input
                  type={showNew ? 'text' : 'password'}
                  data-testid="new-password-input"
                  value={newPassword}
                  onChange={e => handleNewPasswordChange(e.target.value)}
                  placeholder={t('identity.rotate_fallback.password_placeholder')}
                  autoComplete="new-password"
                  className={`w-full px-3 py-2.5 pr-10 rounded-lg border text-sm outline-none transition-colors ${inputBg}`}
                />
                <button
                  type="button"
                  onClick={() => setShowNew(v => !v)}
                  className={`absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer ${mutedClass}`}
                  aria-label={showNew ? 'Hide password' : 'Show password'}
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    {showNew ? (
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                        d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                    ) : (
                      <>
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                      </>
                    )}
                  </svg>
                </button>
              </div>
              <StrengthMeter password={newPassword} />
              {isTooShort && (
                <p className={`text-xs ${isDark ? 'text-red-400' : 'text-red-600'}`}>
                  {t('identity.rotate_fallback.min_length', { n: MIN_VAULT_PASSWORD_LENGTH })}
                </p>
              )}
            </div>

            {/* Confirm password */}
            <div className="space-y-1">
              <label className={`block text-sm font-medium ${strongClass}`}>
                {t('identity.rotate_fallback.confirm_label')}
              </label>
              <div className="relative">
                <input
                  type={showConfirm ? 'text' : 'password'}
                  data-testid="confirm-password-input"
                  value={confirmPassword}
                  onChange={e => handleConfirmPasswordChange(e.target.value)}
                  placeholder={t('identity.rotate_fallback.confirm_placeholder')}
                  autoComplete="new-password"
                  className={`w-full px-3 py-2.5 pr-10 rounded-lg border text-sm outline-none transition-colors ${
                    mismatch ? 'border-red-500' : ''
                  } ${inputBg}`}
                />
                <button
                  type="button"
                  onClick={() => setShowConfirm(v => !v)}
                  className={`absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer ${mutedClass}`}
                  aria-label={showConfirm ? 'Hide confirm password' : 'Show confirm password'}
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    {showConfirm ? (
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                        d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                    ) : (
                      <>
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                      </>
                    )}
                  </svg>
                </button>
              </div>
              {mismatch && (
                <p className={`text-xs ${isDark ? 'text-red-400' : 'text-red-600'}`} role="alert">
                  {t('identity.rotate_fallback.mismatch')}
                </p>
              )}
            </div>

            {/* Step 2: explicit synchronous download + user save confirmation */}
            {pendingRotation && (
              <div
                className={`rounded-lg p-3 space-y-3 border ${
                  isDark ? 'bg-green-900/20 border-green-500/30' : 'bg-green-50 border-green-200'
                }`}
                data-testid="backup-prepared-notice"
              >
                <p className={`text-xs ${isDark ? 'text-green-300' : 'text-green-800'}`}>
                  {t('identity.rotate_fallback.backup_prepared_notice')}
                </p>
                <button
                  type="button"
                  data-testid="download-backup-btn"
                  onClick={handleDownloadPending}
                  disabled={phase.name === 'submitting'}
                  className={`w-full py-2 px-3 rounded-lg text-xs font-medium border transition-colors cursor-pointer disabled:opacity-50 ${
                    isDark
                      ? 'border-green-500/40 bg-green-500/20 text-green-200 hover:bg-green-500/30'
                      : 'border-green-300 bg-white text-green-800 hover:bg-green-100'
                  }`}
                >
                  {hasDownloaded
                    ? t('identity.rotate_fallback.redownload_btn')
                    : t('identity.rotate_fallback.download_btn')}
                </button>
                <label className={`flex items-start gap-2 text-xs cursor-pointer select-none ${strongClass}`}>
                  <input
                    type="checkbox"
                    data-testid="confirm-backup-saved-checkbox"
                    checked={hasConfirmedSaved}
                    onChange={e => setHasConfirmedSaved(e.target.checked)}
                    disabled={phase.name === 'submitting'}
                    className="mt-0.5 accent-yellow-500"
                  />
                  <span>{t('identity.rotate_fallback.confirm_saved_label')}</span>
                </label>
                {preSubmitDmNotice !== 'none' && (
                  <div
                    className={`rounded-lg p-2.5 text-xs border ${
                      isDark ? 'bg-amber-900/30 border-amber-500/40 text-amber-200' : 'bg-amber-50 border-amber-300 text-amber-800'
                    }`}
                    data-testid="dm-reencrypt-pre-submit-notice"
                  >
                    {preSubmitDmNotice === 'verify_failed'
                      ? t('identity.rotate_fallback.dm_reencrypt_pre_submit_verify_failed')
                      : t('identity.rotate_fallback.dm_reencrypt_pre_submit_no_current_pw')}
                  </div>
                )}
              </div>
            )}

            {/* Error */}
            {phase.name === 'error' && (
              <p
                role="alert"
                data-testid="rotate-error"
                className={`text-sm ${isDark ? 'text-red-400' : 'text-red-600'}`}
              >
                {phase.message}
              </p>
            )}

            {/* Buttons */}
            <div className="flex gap-3 pt-1">
              <button
                type="button"
                onClick={onClose}
                disabled={phase.name === 'preparing' || phase.name === 'submitting'}
                className={`flex-1 py-2.5 px-4 rounded-lg text-sm font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                  isDark ? 'bg-white/10 text-white hover:bg-white/20' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                {t('common.cancel')}
              </button>
              {!pendingRotation ? (
                <button
                  type="button"
                  data-testid="prepare-backup-btn"
                  onClick={handlePrepareBackup}
                  disabled={!canRotate || phase.name === 'preparing'}
                  className="flex-1 py-2.5 px-4 rounded-lg text-sm font-medium bg-yellow-500 text-black hover:bg-yellow-400 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {phase.name === 'preparing'
                    ? t('identity.rotate_fallback.preparing')
                    : t('identity.rotate_fallback.prepare_btn')}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="rotate-confirm-btn"
                  onClick={handleConfirmRotate}
                  disabled={!canRotate || !hasDownloaded || !hasConfirmedSaved || phase.name === 'submitting'}
                  className="flex-1 py-2.5 px-4 rounded-lg text-sm font-medium bg-yellow-500 text-black hover:bg-yellow-400 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {phase.name === 'submitting'
                    ? t('identity.rotate_fallback.submitting')
                    : t('identity.rotate_fallback.confirm_rotate_btn')}
                </button>
              )}
            </div>
          </>
        )}

        {phase.name === 'success' && (
          <button
            type="button"
            data-testid="rotate-success-close-btn"
            onClick={handleRequestClose}
            className={`w-full py-2.5 px-4 rounded-lg text-sm font-medium transition-colors cursor-pointer ${
              isDark ? 'bg-white/10 text-white hover:bg-white/20' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
            }`}
          >
            {t('common.close')}
          </button>
        )}
      </div>
    </ModalWrapper>
  )
}

export default RotateEcdsaFallbackDialog
