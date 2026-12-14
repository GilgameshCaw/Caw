/**
 * IdentitySection.test.tsx
 *
 * Tests for IdentitySection — population gating, skeleton loading state,
 * and enrolled-passkey list rendering from mocked useQuery results.
 */

import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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
  usePublicClient: () => null,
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

const { mockApiFetch, mockSmartEoaExecute, mockSignManagementWithRecoveryKey } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockSmartEoaExecute: vi.fn(),
  mockSignManagementWithRecoveryKey: vi.fn(),
}))

let capturedVerifyVaultPassword: unknown
let capturedRemoveOnConfirm:
  | ((params: { unlocked: boolean; recoveryPrivateKey?: Uint8Array }) => Promise<void>)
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
  useSmartEoaExecute: () => ({ execute: mockSmartEoaExecute, account: WALLET_ADDR }),
}))

vi.mock('~/hooks/useSmartEoaManagement', () => ({
  useSmartEoaManagement: () => ({
    signManagement: vi.fn(),
    signManagementWithRecoveryKey: mockSignManagementWithRecoveryKey,
  }),
}))

// Mock child dialogs so they don't explode without full wagmi context.
vi.mock('./AddPasskeyDialog', () => ({
  default: () => null,
  AddPasskeyDialog: () => null,
}))
vi.mock('./RotateEcdsaFallbackDialog', () => ({
  default: () => null,
  RotateEcdsaFallbackDialog: () => null,
}))
vi.mock('./ReDownloadBackupDialog', () => ({
  default: () => null,
  ReDownloadBackupDialog: () => null,
}))
vi.mock('./RemovePasskeyDialog', () => ({
  default: (props: {
    verifyVaultPassword?: unknown
    onConfirm?: typeof capturedRemoveOnConfirm
  }) => {
    capturedVerifyVaultPassword = props.verifyVaultPassword
    capturedRemoveOnConfirm = props.onConfirm
    return null
  },
  RemovePasskeyDialog: (props: {
    verifyVaultPassword?: unknown
    onConfirm?: typeof capturedRemoveOnConfirm
  }) => {
    capturedVerifyVaultPassword = props.verifyVaultPassword
    capturedRemoveOnConfirm = props.onConfirm
    return null
  },
  verifyRemovePasskeyVaultBackup: vi.fn(),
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

  it('passes verifyVaultPassword to RemovePasskeyDialog when removing an enrolled passkey', async () => {
    capturedVerifyVaultPassword = undefined
    const pubkeyHash = '0xdeadbeef01234567deadbeef01234567deadbeef01234567deadbeef01234567' as `0x${string}`
    mockQueryResult = {
      data: {
        enrolled: [{ pubkeyHash, isThisDevice: true }],
        pending: [],
        ecdsaFallbackAddress: '0x2222222222222222222222222222222222222222' as `0x${string}`,
      },
      isLoading: false,
    }

    renderSection()
    await userEvent.click(screen.getByTestId('remove-passkey-btn-deadbeef'))

    expect(typeof capturedVerifyVaultPassword).toBe('function')
  })

  it('forwards recoveryPrivateKey from RemovePasskeyDialog onConfirm to signManagementWithRecoveryKey and smartEoaExecute', async () => {
    vi.clearAllMocks()
    capturedRemoveOnConfirm = undefined
    const pubkeyHash = '0xdeadbeef01234567deadbeef01234567deadbeef01234567deadbeef01234567' as `0x${string}`
    const recoveryPrivateKey = new Uint8Array(32).fill(0x5a)
    mockQueryResult = {
      data: {
        enrolled: [{ pubkeyHash, isThisDevice: true }],
        pending: [],
        ecdsaFallbackAddress: '0x2222222222222222222222222222222222222222' as `0x${string}`,
      },
      isLoading: false,
    }
    mockApiFetch.mockResolvedValueOnce({
      relayer: '0x3333333333333333333333333333333333333333',
      minFeeCawWei: '1000',
      priceAvailable: true,
      cawAddress: '0x4444444444444444444444444444444444444444',
    })
    mockSignManagementWithRecoveryKey.mockResolvedValueOnce('0x' + '11'.repeat(65))
    mockSmartEoaExecute.mockResolvedValueOnce(undefined)

    renderSection()
    await userEvent.click(screen.getByTestId('remove-passkey-btn-deadbeef'))
    expect(capturedRemoveOnConfirm).toBeDefined()

    await capturedRemoveOnConfirm!({ unlocked: true, recoveryPrivateKey })

    expect(mockSignManagementWithRecoveryKey).toHaveBeenCalledWith(
      'removePasskey',
      expect.stringMatching(/^0x/),
      0,
      recoveryPrivateKey,
    )
    expect(mockSmartEoaExecute).toHaveBeenCalledTimes(1)
  })
})
