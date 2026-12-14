/**
 * RotateEcdsaFallbackDialog.test.tsx
 *
 * Tests for RotateEcdsaFallbackDialog — password validation, strength
 * meter, mismatch error, and the ETH-funding notice.
 */

import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RotateEcdsaFallbackDialog } from './RotateEcdsaFallbackDialog'
import { generateSecp256k1Keypair } from '~/services/identity/secp256k1Key'
import { encryptBackupBlob } from '~/services/identity/backupBlob'
import { downloadBackupBlob } from '~/services/identity/cloudBackup'

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('~/components/modals/ModalWrapper', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? <div data-testid="modal-wrapper">{children}</div> : null,
}))

vi.mock('~/components/modals/ModalHeader', () => ({
  default: ({ title, onClose }: { title: string; onClose: () => void }) => (
    <div data-testid="modal-header">
      <span>{title}</span>
      <button onClick={onClose} data-testid="modal-close-btn">X</button>
    </div>
  ),
}))

vi.mock('~/hooks/useTheme', () => ({
  useTheme: () => ({ isDark: true }),
}))

vi.mock('~/i18n/I18nProvider', () => ({
  useT: () => (key: string) => key,
}))

// Mock identity services — we don't need real crypto in component tests.
vi.mock('~/services/identity/secp256k1Key', () => ({
  generateSecp256k1Keypair: vi.fn().mockReturnValue({
    privateKey: new Uint8Array(32).fill(0xab),
    publicKey: '0x04' + 'aa'.repeat(64),
    address: '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12' as `0x${string}`,
  }),
}))

vi.mock('~/services/identity/backupBlob', () => ({
  encryptBackupBlob: vi.fn().mockResolvedValue({
    version: 1,
    argon2: { memorySize: 65536, iterations: 3, parallelism: 1 },
    salt: '0x' + '00'.repeat(16),
    iv: '0x' + '00'.repeat(12),
    ciphertext: '0x' + 'aa'.repeat(48),
    pubkeyAddress: '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12',
  }),
}))

vi.mock('~/services/identity/cloudBackup', () => ({
  downloadBackupBlob: vi.fn(),
}))

// ─── Helpers ──────────────────────────────────────────────────────────────────

const WALLET_ADDR = '0x1234567890123456789012345678901234567890' as `0x${string}`

function buildProps(overrides: Partial<React.ComponentProps<typeof RotateEcdsaFallbackDialog>> = {}) {
  return {
    open: true,
    onClose: vi.fn(),
    walletAddress: WALLET_ADDR,
    onRotate: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

async function fillPasswords(newPw: string, confirmPw: string) {
  const newInput = screen.getByTestId('new-password-input')
  const confirmInput = screen.getByTestId('confirm-password-input')
  await userEvent.type(newInput, newPw)
  await userEvent.type(confirmInput, confirmPw)
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('RotateEcdsaFallbackDialog — password validation', () => {
  it('Prepare button is disabled initially', () => {
    render(<RotateEcdsaFallbackDialog {...buildProps()} />)
    expect(screen.getByTestId('prepare-backup-btn')).toBeDisabled()
  })

  it('Prepare button is disabled when passwords are too short', async () => {
    render(<RotateEcdsaFallbackDialog {...buildProps()} />)
    await fillPasswords('short', 'short')
    expect(screen.getByTestId('prepare-backup-btn')).toBeDisabled()
  })

  it('shows mismatch error when passwords do not match', async () => {
    render(<RotateEcdsaFallbackDialog {...buildProps()} />)
    await fillPasswords('SuperSecurePassphrase!99', 'DifferentPassword!99')

    // Mismatch error is rendered via role="alert" or visible text
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('Prepare button is disabled when passwords mismatch', async () => {
    render(<RotateEcdsaFallbackDialog {...buildProps()} />)
    await fillPasswords('SuperSecurePassphrase!99', 'Mismatch!99')
    expect(screen.getByTestId('prepare-backup-btn')).toBeDisabled()
  })

  it('Prepare button is enabled with matching strong passwords', async () => {
    render(<RotateEcdsaFallbackDialog {...buildProps()} />)
    await fillPasswords('SuperSecurePassphrase!99', 'SuperSecurePassphrase!99')
    expect(screen.getByTestId('prepare-backup-btn')).not.toBeDisabled()
  })
})

describe('RotateEcdsaFallbackDialog — strength meter', () => {
  it('renders StrengthMeter when password is entered', async () => {
    render(<RotateEcdsaFallbackDialog {...buildProps()} />)
    await userEvent.type(screen.getByTestId('new-password-input'), 'test')
    expect(screen.getByTestId('strength-meter')).toBeInTheDocument()
  })

  it('does not render StrengthMeter when password is empty', () => {
    render(<RotateEcdsaFallbackDialog {...buildProps()} />)
    expect(screen.queryByTestId('strength-meter')).not.toBeInTheDocument()
  })
})

describe('RotateEcdsaFallbackDialog — ETH funding notice', () => {
  it('shows ETH funding notice when needsEthFunding=true', () => {
    render(<RotateEcdsaFallbackDialog {...buildProps({ needsEthFunding: true })} />)
    expect(screen.getByTestId('eth-funding-notice')).toBeInTheDocument()
  })

  it('does not show the rotate form when needsEthFunding=true', () => {
    render(<RotateEcdsaFallbackDialog {...buildProps({ needsEthFunding: true })} />)
    expect(screen.queryByTestId('prepare-backup-btn')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rotate-confirm-btn')).not.toBeInTheDocument()
  })

  it('shows the wallet address in the ETH funding notice', () => {
    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ needsEthFunding: true })}
      />,
    )
    expect(screen.getByTestId('eth-funding-notice')).toHaveTextContent(WALLET_ADDR)
  })

  it('copies address to clipboard when copy button is clicked', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ needsEthFunding: true })}
      />,
    )

    await userEvent.click(screen.getByTestId('copy-address-btn'))
    expect(writeText).toHaveBeenCalledWith(WALLET_ADDR)
  })

  it('shows the rotate form and local-JSON DM notice when needsEthFunding=false', () => {
    render(<RotateEcdsaFallbackDialog {...buildProps({ needsEthFunding: false })} />)
    expect(screen.getByTestId('prepare-backup-btn')).toBeInTheDocument()
    expect(screen.getByTestId('local-json-dm-notice')).toBeInTheDocument()
    expect(screen.queryByTestId('eth-funding-notice')).not.toBeInTheDocument()
  })
})

describe('RotateEcdsaFallbackDialog — submit flow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  async function prepareDownloadAndConfirm() {
    await fillPasswords('SuperSecurePassphrase!99', 'SuperSecurePassphrase!99')
    await userEvent.click(screen.getByTestId('prepare-backup-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('backup-prepared-notice')).toBeInTheDocument()
    })
    await userEvent.click(screen.getByTestId('download-backup-btn'))
    await userEvent.click(screen.getByTestId('confirm-backup-saved-checkbox'))
  }

  it('Prepare step does not call onRotate or auto-download; rotate-confirm-btn stays disabled until downloaded AND confirmed', async () => {
    const onRotate = vi.fn().mockResolvedValue(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onRotate, needsEthFunding: false, username: 'alice' })}
      />,
    )

    await fillPasswords('SuperSecurePassphrase!99', 'SuperSecurePassphrase!99')
    await userEvent.click(screen.getByTestId('prepare-backup-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('backup-prepared-notice')).toBeInTheDocument()
    })
    expect(onRotate).not.toHaveBeenCalled()
    expect(downloadBackupBlob).not.toHaveBeenCalled()
    expect(screen.getByTestId('rotate-confirm-btn')).toBeDisabled()

    // Clicking download alone is not enough without checkbox confirmation.
    await userEvent.click(screen.getByTestId('download-backup-btn'))
    expect(downloadBackupBlob).toHaveBeenCalledTimes(1)
    expect(downloadBackupBlob).toHaveBeenCalledWith(
      expect.objectContaining({ version: 1 }),
      'caw-recovery-alice.json',
    )
    expect(screen.getByTestId('rotate-confirm-btn')).toBeDisabled()

    // Checking confirmation enables rotate-confirm-btn.
    await userEvent.click(screen.getByTestId('confirm-backup-saved-checkbox'))
    expect(screen.getByTestId('rotate-confirm-btn')).not.toBeDisabled()
  })

  it('Step 2 calls onRotate with the exact newEcdsaAddress and blobJson prepared in Step 1', async () => {
    const onRotate = vi.fn().mockResolvedValue(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onRotate, needsEthFunding: false })}
      />,
    )

    await prepareDownloadAndConfirm()

    const downloadedBlob = vi.mocked(downloadBackupBlob).mock.calls[0][0]
    const expectedBlobJson = JSON.stringify(downloadedBlob, null, 2)

    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))

    await waitFor(() => {
      expect(onRotate).toHaveBeenCalledWith(
        '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12',
        expectedBlobJson,
        {
          currentPassword: undefined,
          newPassword: 'SuperSecurePassphrase!99',
        },
      )
    })
  })

  it('shows success state and redownload button after successful rotation', async () => {
    const onRotate = vi.fn().mockResolvedValue(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onRotate, needsEthFunding: false, username: 'alice' })}
      />,
    )

    await prepareDownloadAndConfirm()
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('rotate-success')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('server-sync-warning')).not.toBeInTheDocument()

    const redownloadBtn = screen.getByTestId('redownload-backup-btn')
    expect(redownloadBtn).toBeInTheDocument()
    await userEvent.click(redownloadBtn)

    expect(downloadBackupBlob).toHaveBeenCalledTimes(2)
    expect(downloadBackupBlob).toHaveBeenLastCalledWith(
      expect.objectContaining({ version: 1 }),
      'caw-recovery-alice.json',
    )
  })

  it('reuses the exact same keypair/blob when retrying after onRotate throws', async () => {
    const onRotate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Contract reverted'))
      .mockResolvedValueOnce(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onRotate, needsEthFunding: false })}
      />,
    )

    await prepareDownloadAndConfirm()
    expect(generateSecp256k1Keypair).toHaveBeenCalledTimes(1)
    expect(encryptBackupBlob).toHaveBeenCalledTimes(1)

    // First attempt fails
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('rotate-error')).toHaveTextContent('Contract reverted')
    })

    // Retry reuses pendingRotation, hasDownloaded, and hasConfirmedSaved
    expect(screen.getByTestId('rotate-confirm-btn')).not.toBeDisabled()
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('rotate-success')).toBeInTheDocument()
    })

    expect(generateSecp256k1Keypair).toHaveBeenCalledTimes(1)
    expect(encryptBackupBlob).toHaveBeenCalledTimes(1)
    expect(onRotate).toHaveBeenCalledTimes(2)
    expect(onRotate.mock.calls[0]).toEqual(onRotate.mock.calls[1])
  })

  it('editing the password after Step 1 resets pendingRotation, hasDownloaded, and hasConfirmedSaved', async () => {
    const onRotate = vi.fn().mockResolvedValue(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onRotate, needsEthFunding: false })}
      />,
    )

    await prepareDownloadAndConfirm()

    // Edit password — invalidates pendingRotation and resets back to Step 1
    await userEvent.type(screen.getByTestId('new-password-input'), 'x')
    expect(screen.queryByTestId('backup-prepared-notice')).not.toBeInTheDocument()
    expect(screen.getByTestId('prepare-backup-btn')).toBeInTheDocument()

    // Make passwords match again and re-prepare — confirm checkbox & download state must be reset
    await userEvent.type(screen.getByTestId('confirm-password-input'), 'x')
    await userEvent.click(screen.getByTestId('prepare-backup-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('backup-prepared-notice')).toBeInTheDocument()
    })
    expect(screen.getByTestId('confirm-backup-saved-checkbox')).not.toBeChecked()
    expect(screen.getByTestId('rotate-confirm-btn')).toBeDisabled()
  })

  it('renders server-sync-warning and retry-server-sync-btn on serverSyncFailed and clears warning when retry succeeds', async () => {
    const onRotate = vi.fn().mockResolvedValue({ serverSyncFailed: true })
    const onRetrySync = vi.fn().mockResolvedValue(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onRotate, onRetrySync, needsEthFunding: false })}
      />,
    )

    await prepareDownloadAndConfirm()
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('rotate-success')).toBeInTheDocument()
      expect(screen.getByTestId('server-sync-warning')).toBeInTheDocument()
      expect(screen.getByTestId('retry-server-sync-btn')).toBeInTheDocument()
    })

    const expectedBlobJson = onRotate.mock.calls[0][1]
    await userEvent.click(screen.getByTestId('retry-server-sync-btn'))

    await waitFor(() => {
      expect(onRetrySync).toHaveBeenCalledWith(expectedBlobJson, {
        currentPassword: undefined,
        newPassword: 'SuperSecurePassphrase!99',
        newEcdsaAddress: '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12',
      })
      expect(screen.queryByTestId('server-sync-warning')).not.toBeInTheDocument()
      expect(screen.getByTestId('server-sync-success')).toBeInTheDocument()
    })
  })

  it('guards Close and modal-close-btn when serverSyncFailed is true, allows cancelling or confirming close', async () => {
    const onClose = vi.fn()
    const onRotate = vi.fn().mockResolvedValue({ serverSyncFailed: true })

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onClose, onRotate, needsEthFunding: false })}
      />,
    )

    await prepareDownloadAndConfirm()
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('rotate-success')).toBeInTheDocument()
      expect(screen.getByTestId('server-sync-warning')).toBeInTheDocument()
    })

    // Clicking Close button shows confirmation instead of closing
    await userEvent.click(screen.getByTestId('rotate-success-close-btn'))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('unsynced-close-confirm')).toBeInTheDocument()

    // Clicking Keep open dismisses confirmation without calling onClose
    await userEvent.click(screen.getByTestId('cancel-close-unsynced-btn'))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByTestId('unsynced-close-confirm')).not.toBeInTheDocument()

    // Clicking header/wrapper close button also triggers confirmation
    await userEvent.click(screen.getByTestId('modal-close-btn'))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('unsynced-close-confirm')).toBeInTheDocument()

    // Clicking Close anyway calls onClose
    await userEvent.click(screen.getByTestId('confirm-close-unsynced-btn'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes immediately without confirmation when serverSyncFailed is false', async () => {
    const onClose = vi.fn()
    const onRotate = vi.fn().mockResolvedValue(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onClose, onRotate, needsEthFunding: false })}
      />,
    )

    await prepareDownloadAndConfirm()
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('rotate-success')).toBeInTheDocument()
    })

    await userEvent.click(screen.getByTestId('rotate-success-close-btn'))
    expect(screen.queryByTestId('unsynced-close-confirm')).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('passes optional currentPassword to onRotate and shows dm-reencrypt-fallback-notice when old password is preserved', async () => {
    const onRotate = vi.fn().mockResolvedValue({ dmReencryptPreservedOldPassword: true })

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onRotate, needsEthFunding: false })}
      />,
    )

    await userEvent.type(screen.getByTestId('current-password-input'), 'OldVaultPassword!88')
    await prepareDownloadAndConfirm()
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))

    await waitFor(() => {
      expect(onRotate).toHaveBeenCalledWith(
        '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12',
        expect.any(String),
        {
          currentPassword: 'OldVaultPassword!88',
          newPassword: 'SuperSecurePassphrase!99',
        },
      )
      expect(screen.getByTestId('dm-reencrypt-fallback-notice')).toBeInTheDocument()
    })
  })

  it('shows pre-submit PRF rescue notice when currentPassword is empty before on-chain submit', async () => {
    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ needsEthFunding: false })}
      />,
    )

    await fillPasswords('SuperSecurePassphrase!99', 'SuperSecurePassphrase!99')
    await userEvent.click(screen.getByTestId('prepare-backup-btn'))

    await waitFor(() => {
      const notice = screen.getByTestId('dm-reencrypt-pre-submit-notice')
      expect(notice).toBeInTheDocument()
      expect(notice).toHaveTextContent('identity.rotate_fallback.dm_reencrypt_pre_submit_no_current_pw')
    })
  })

  it('shows pre-submit verify-failed warning when currentPassword fails client-side DM verification, without blocking rotation', async () => {
    const onCheckDmReencrypt = vi.fn().mockResolvedValue('failed')

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onCheckDmReencrypt, needsEthFunding: false })}
      />,
    )

    await userEvent.type(screen.getByTestId('current-password-input'), 'WrongOldPassword!1')
    await fillPasswords('SuperSecurePassphrase!99', 'SuperSecurePassphrase!99')
    await userEvent.click(screen.getByTestId('prepare-backup-btn'))

    await waitFor(() => {
      const notice = screen.getByTestId('dm-reencrypt-pre-submit-notice')
      expect(notice).toBeInTheDocument()
      expect(notice).toHaveTextContent('identity.rotate_fallback.dm_reencrypt_pre_submit_verify_failed')
    })
    // Still allows downloading + confirming + rotating
    await userEvent.click(screen.getByTestId('download-backup-btn'))
    await userEvent.click(screen.getByTestId('confirm-backup-saved-checkbox'))
    expect(screen.getByTestId('rotate-confirm-btn')).not.toBeDisabled()
  })

  it('hides pre-submit warning when currentPassword passes client-side DM verification', async () => {
    const onCheckDmReencrypt = vi.fn().mockResolvedValue('verified')

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({ onCheckDmReencrypt, needsEthFunding: false })}
      />,
    )

    await userEvent.type(screen.getByTestId('current-password-input'), 'ValidOldPassword!1')
    await fillPasswords('SuperSecurePassphrase!99', 'SuperSecurePassphrase!99')
    await userEvent.click(screen.getByTestId('prepare-backup-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('backup-prepared-notice')).toBeInTheDocument()
    })
    expect(onCheckDmReencrypt).toHaveBeenCalledWith('ValidOldPassword!1', 'SuperSecurePassphrase!99')
    expect(screen.queryByTestId('dm-reencrypt-pre-submit-notice')).not.toBeInTheDocument()
  })

  it('pins expectedVersion from Step 1 and reuses the exact same expectedVersion on retry without re-fetching', async () => {
    const onFetchExpectedVersion = vi.fn().mockResolvedValue(3)
    const onRotate = vi.fn().mockResolvedValue({ serverSyncFailed: true })
    const onRetrySync = vi.fn().mockResolvedValue(undefined)

    render(
      <RotateEcdsaFallbackDialog
        {...buildProps({
          onFetchExpectedVersion,
          onRotate,
          onRetrySync,
          needsEthFunding: false,
        })}
      />,
    )

    await prepareDownloadAndConfirm()
    await userEvent.click(screen.getByTestId('rotate-confirm-btn'))
    await waitFor(() => {
      expect(onRotate).toHaveBeenCalledWith(
        '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12',
        expect.any(String),
        expect.objectContaining({ expectedVersion: 3 }),
      )
    })

    await userEvent.click(screen.getByTestId('retry-server-sync-btn'))
    await waitFor(() => {
      expect(onRetrySync).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          expectedVersion: 3,
          newEcdsaAddress: '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12',
        }),
      )
    })
    // Must never re-fetch version on retry
    expect(onFetchExpectedVersion).toHaveBeenCalledTimes(1)
  })
})
