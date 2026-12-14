/**
 * IdentitySection.test.tsx
 *
 * Tests for IdentitySection — population gating, skeleton loading state,
 * and enrolled-passkey list rendering from mocked useQuery results.
 */

import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { IdentitySection } from './IdentitySection'

// ─── Mocks ────────────────────────────────────────────────────────────────────

// Population hook — controlled per test via a factory that reads from a
// module-level state object (vi.mock hoisting requires this pattern).
let _mockPop: 'A' | 'B' | 'C' | 'none' = 'B'
let _mockLoading = false
const WALLET_ADDR = '0x1111111111111111111111111111111111111111' as `0x${string}`

vi.mock('~/hooks/useWalletPopulation', () => ({
  useWalletPopulation: () => ({
    population: _mockPop,
    loading: _mockLoading,
    address: WALLET_ADDR,
  }),
}))

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: WALLET_ADDR }),
  usePublicClient: () => _mockPublicClient,
}))

vi.mock('~/constants/passkeyStorage', () => ({
  getPasskeyCredential: () => 'cred-id-test-123',
}))

vi.mock('~/services/identity/passkey', () => ({
  signWithPasskey: (...args: unknown[]) => mockSignWithPasskey(...args),
}))

// React Query — mock useQuery to return controlled state.
let mockQueryResult: { data: unknown; isLoading: boolean } = {
  data: { enrolled: [], pending: [], ecdsaFallbackAddress: undefined },
  isLoading: false,
}

vi.mock('@tanstack/react-query', () => ({
  useQuery: vi.fn(() => ({ ...mockQueryResult, refetch: vi.fn() })),
}))

vi.mock('~/hooks/useTheme', () => ({
  useTheme: () => ({ isDark: true }),
}))

vi.mock('~/i18n/I18nProvider', () => ({
  useT: () => (key: string) => key,
}))

const { mockApiFetch, mockSmartEoaExecute, mockSignManagement, mockSignWithPasskey, mockGetLogs } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockSmartEoaExecute: vi.fn(),
  mockSignManagement: vi.fn(),
  mockSignWithPasskey: vi.fn(),
  mockGetLogs: vi.fn(),
}))

let _mockPublicClient: { getLogs: typeof mockGetLogs } | null = null

let capturedOnRotate:
  | ((
      newEcdsaAddress: `0x${string}`,
      blobJson: string,
      opts?: { currentPassword?: string; newPassword?: string; expectedVersion?: number },
    ) => Promise<void | { serverSyncFailed?: boolean; serverSyncError?: string }>)
  | undefined

vi.mock('react-router-dom', () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}))

vi.mock('~/hooks/useHasActiveSession', () => ({
  useHasActiveSession: () => false,
}))

vi.mock('~/components/modals/QuickSignModal', () => ({
  useQuickSignPromptStore: () => ({ openPrompt: vi.fn() }),
}))

vi.mock('~/api/client', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}))

vi.mock('~/hooks/useSmartEoaExecute', () => ({
  useSmartEoaExecute: () => ({
    execute: mockSmartEoaExecute,
    account: WALLET_ADDR,
  }),
}))

vi.mock('~/hooks/useSmartEoaManagement', () => ({
  useSmartEoaManagement: () => ({
    signManagement: mockSignManagement,
    signManagementWithRecoveryKey: vi.fn(),
  }),
}))

// Mock child dialogs so they don't explode without full wagmi context.
vi.mock('./AddPasskeyDialog', () => ({
  default: () => null,
  AddPasskeyDialog: () => null,
}))
vi.mock('./RotateEcdsaFallbackDialog', () => ({
  default: (props: { onRotate?: typeof capturedOnRotate }) => {
    capturedOnRotate = props.onRotate
    return null
  },
  RotateEcdsaFallbackDialog: (props: { onRotate?: typeof capturedOnRotate }) => {
    capturedOnRotate = props.onRotate
    return null
  },
}))
vi.mock('./ReDownloadBackupDialog', () => ({
  default: () => null,
  ReDownloadBackupDialog: () => null,
}))
vi.mock('./RemovePasskeyDialog', () => ({
  default: () => null,
  RemovePasskeyDialog: () => null,
}))

// ─── Helpers ──────────────────────────────────────────────────────────────────

function renderSection() {
  return render(<IdentitySection username="testuser" inMemoryPrivateKey={null} />)
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('IdentitySection — population gating', () => {
  it('renders for Population B', () => {
    _mockPop = 'B'
    _mockLoading = false

    renderSection()

    expect(screen.getByTestId('identity-section')).toBeInTheDocument()
  })

  it('does not render for Population A', () => {
    _mockPop = 'A'
    _mockLoading = false

    renderSection()

    expect(screen.queryByTestId('identity-section')).not.toBeInTheDocument()
  })

  it('does not render for Population C', () => {
    _mockPop = 'C'
    _mockLoading = false

    renderSection()

    expect(screen.queryByTestId('identity-section')).not.toBeInTheDocument()
  })

  it('does not render when population is none (not connected)', () => {
    _mockPop = 'none'
    _mockLoading = false

    renderSection()

    expect(screen.queryByTestId('identity-section')).not.toBeInTheDocument()
  })

  it('does not render while population is loading (returns none)', () => {
    // loading=true → population stays 'none' per hook implementation
    _mockPop = 'none'
    _mockLoading = true

    renderSection()

    expect(screen.queryByTestId('identity-section')).not.toBeInTheDocument()
  })
})

describe('IdentitySection — loading skeleton', () => {
  beforeEach(() => {
    _mockPop = 'B'
    _mockLoading = false
  })

  it('shows loading skeleton while passkey data is fetching', () => {
    mockQueryResult = { data: undefined, isLoading: true }

    renderSection()

    expect(screen.getByTestId('passkeys-loading')).toBeInTheDocument()
  })

  it('hides loading skeleton when data is ready', () => {
    mockQueryResult = {
      data: { enrolled: [], pending: [], ecdsaFallbackAddress: undefined },
      isLoading: false,
    }

    renderSection()

    expect(screen.queryByTestId('passkeys-loading')).not.toBeInTheDocument()
  })
})

describe('IdentitySection — enrolled passkey list', () => {
  beforeEach(() => {
    _mockPop = 'B'
    _mockLoading = false
  })

  it('shows "no passkeys" message when enrolled list is empty', () => {
    mockQueryResult = {
      data: { enrolled: [], pending: [], ecdsaFallbackAddress: undefined },
      isLoading: false,
    }

    renderSection()

    expect(screen.getByTestId('no-passkeys')).toBeInTheDocument()
  })

  it('renders a row for each enrolled passkey', () => {
    mockQueryResult = {
      data: {
        enrolled: [
          { pubkeyHash: '0xdeadbeef01234567deadbeef01234567deadbeef01234567deadbeef01234567' as `0x${string}`, isThisDevice: false },
          { pubkeyHash: '0xcafecafe01234567cafecafe01234567cafecafe01234567cafecafe01234567' as `0x${string}`, isThisDevice: false },
        ],
        pending: [],
        ecdsaFallbackAddress: undefined,
      },
      isLoading: false,
    }

    renderSection()

    // Short IDs are the first 8 chars after 0x prefix.
    expect(screen.getByTestId('enrolled-passkey-deadbeef')).toBeInTheDocument()
    expect(screen.getByTestId('enrolled-passkey-cafecafe')).toBeInTheDocument()
  })

  it('shows the add-passkey button', () => {
    mockQueryResult = {
      data: { enrolled: [], pending: [], ecdsaFallbackAddress: undefined },
      isLoading: false,
    }

    renderSection()

    expect(screen.getByTestId('add-passkey-btn')).toBeInTheDocument()
  })

  it('shows rotate and redownload buttons', () => {
    mockQueryResult = {
      data: { enrolled: [], pending: [], ecdsaFallbackAddress: undefined },
      isLoading: false,
    }

    renderSection()

    expect(screen.getByTestId('rotate-fallback-btn')).toBeInTheDocument()
    expect(screen.getByTestId('redownload-btn')).toBeInTheDocument()
  })
})

describe('IdentitySection — handleRotate server WalletBlob sync', () => {
  const NEW_ECDSA_ADDR = '0x2222222222222222222222222222222222222222' as `0x${string}`
  const RELAYER_ADDR = '0x3333333333333333333333333333333333333333' as `0x${string}`
  const CHALLENGE = ('0x' + 'aa'.repeat(32)) as `0x${string}`
  const PASSKEY_SIG = ('0x' + 'bb'.repeat(65)) as `0x${string}`
  const BLOB_JSON = JSON.stringify({ version: 1, ciphertext: '0xcc', pubkeyAddress: NEW_ECDSA_ADDR })

  beforeEach(() => {
    vi.clearAllMocks()
    _mockPop = 'B'
    _mockLoading = false
    _mockPublicClient = null
    capturedOnRotate = undefined
    mockQueryResult = {
      data: { enrolled: [], pending: [], ecdsaFallbackAddress: undefined },
      isLoading: false,
    }
    mockSignManagement.mockResolvedValue('0x' + '11'.repeat(65))
    mockSmartEoaExecute.mockResolvedValue(undefined)
    mockSignWithPasskey.mockResolvedValue({ signature: PASSKEY_SIG })
  })

  it('calls POST /api/wallet/blob/challenge -> signWithPasskey -> PUT /api/wallet/blob (NOT POST /api/wallet/blob) after smartEoaExecute succeeds', async () => {
    mockApiFetch
      .mockResolvedValueOnce({
        relayer: RELAYER_ADDR,
        minFeeCawWei: '1000',
        priceAvailable: true,
        cawAddress: '0x4444444444444444444444444444444444444444',
      })
      .mockResolvedValueOnce({ challenge: CHALLENGE })
      .mockResolvedValueOnce({ ok: true })

    renderSection()
    expect(capturedOnRotate).toBeDefined()

    const result = await capturedOnRotate!(NEW_ECDSA_ADDR, BLOB_JSON)

    expect(result).toBeUndefined()
    expect(mockSmartEoaExecute).toHaveBeenCalledTimes(1)
    expect(mockApiFetch).toHaveBeenCalledWith('/api/wallet/blob/challenge', {
      method: 'POST',
      body: JSON.stringify({ address: WALLET_ADDR }),
    })
    expect(mockSignWithPasskey).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialId: 'cred-id-test-123',
        digest: CHALLENGE,
        rpId: window.location.hostname,
      }),
    )
    expect(mockApiFetch).toHaveBeenCalledWith('/api/wallet/blob', {
      method: 'PUT',
      body: JSON.stringify({
        address: WALLET_ADDR,
        blob: BLOB_JSON,
        expectedVersion: 0,
        challenge: CHALLENGE,
        signature: PASSKEY_SIG,
      }),
    })
    // Ensure POST /api/wallet/blob is NOT called
    expect(mockApiFetch).not.toHaveBeenCalledWith(
      '/api/wallet/blob',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('skips smartEoaExecute when readPasskeyState already reports ecdsaFallbackAddress === newEcdsaAddress and still syncs via PUT /api/wallet/blob', async () => {
    _mockPublicClient = { getLogs: mockGetLogs }
    mockGetLogs.mockImplementation(async (params: { event?: { name?: string } }) => {
      if (params?.event?.name === 'EcdsaFallbackRotated') {
        return [{ topics: ['0x0', NEW_ECDSA_ADDR] }]
      }
      return []
    })
    mockApiFetch
      .mockResolvedValueOnce({ challenge: CHALLENGE })
      .mockResolvedValueOnce({ ok: true })

    renderSection()
    expect(capturedOnRotate).toBeDefined()

    const result = await capturedOnRotate!(NEW_ECDSA_ADDR, BLOB_JSON)

    expect(result).toBeUndefined()
    expect(mockSmartEoaExecute).not.toHaveBeenCalled()
    expect(mockApiFetch).toHaveBeenCalledWith('/api/wallet/blob', {
      method: 'PUT',
      body: JSON.stringify({
        address: WALLET_ADDR,
        blob: BLOB_JSON,
        expectedVersion: 0,
        challenge: CHALLENGE,
        signature: PASSKEY_SIG,
      }),
    })
  })

  it('returns { serverSyncFailed: true } without throwing when PUT /api/wallet/blob fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockApiFetch
      .mockResolvedValueOnce({
        relayer: RELAYER_ADDR,
        minFeeCawWei: '1000',
        priceAvailable: true,
        cawAddress: '0x4444444444444444444444444444444444444444',
      })
      .mockResolvedValueOnce({ challenge: CHALLENGE })
      .mockRejectedValueOnce(new Error('502 Bad Gateway'))

    renderSection()
    expect(capturedOnRotate).toBeDefined()

    const result = await capturedOnRotate!(NEW_ECDSA_ADDR, BLOB_JSON)

    expect(result).toEqual({ serverSyncFailed: true, serverSyncError: '502 Bad Gateway' })
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('aborts PUT /api/wallet/blob when on-chain ecdsaFallbackAddress differs from target newEcdsaAddress', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const OTHER_DEVICE_NEW_ADDR = '0x9999999999999999999999999999999999999999' as `0x${string}`
    _mockPublicClient = { getLogs: mockGetLogs }
    mockGetLogs.mockImplementation(async (params: { event?: { name?: string } }) => {
      if (params?.event?.name === 'EcdsaFallbackRotated') {
        return [{ topics: ['0x0', OTHER_DEVICE_NEW_ADDR] }]
      }
      return []
    })
    mockApiFetch.mockResolvedValueOnce({
      relayer: RELAYER_ADDR,
      minFeeCawWei: '1000',
      priceAvailable: true,
      cawAddress: '0x4444444444444444444444444444444444444444',
    })

    renderSection()
    const result = await capturedOnRotate!(NEW_ECDSA_ADDR, BLOB_JSON, { expectedVersion: 2 })

    expect(result).toEqual({
      serverSyncFailed: true,
      serverSyncError: 'identity.rotate_fallback.stale_onchain_mismatch',
    })
    expect(mockApiFetch).not.toHaveBeenCalledWith(
      '/api/wallet/blob',
      expect.objectContaining({ method: 'PUT' }),
    )
    warnSpy.mockRestore()
  })

  it('stops safely without auto-replacing version when server returns 409 Conflict', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const conflictErr = Object.assign(new Error('Stale backup version'), { status: 409 })
    mockApiFetch
      .mockResolvedValueOnce({
        relayer: RELAYER_ADDR,
        minFeeCawWei: '1000',
        priceAvailable: true,
        cawAddress: '0x4444444444444444444444444444444444444444',
      })
      .mockResolvedValueOnce({ challenge: CHALLENGE })
      .mockRejectedValueOnce(conflictErr)

    renderSection()
    const result = await capturedOnRotate!(NEW_ECDSA_ADDR, BLOB_JSON, { expectedVersion: 1 })

    expect(result).toEqual({
      serverSyncFailed: true,
      serverSyncError: 'identity.rotate_fallback.stale_version_conflict',
    })
    // Confirm PUT was called exactly once with expectedVersion: 1 (no automatic retry/replacement)
    const putCalls = mockApiFetch.mock.calls.filter(
      ([url, init]) => url === '/api/wallet/blob' && (init as { method?: string })?.method === 'PUT',
    )
    expect(putCalls).toHaveLength(1)
    expect(JSON.parse((putCalls[0][1] as { body: string }).body).expectedVersion).toBe(1)
    warnSpy.mockRestore()
  })
})
