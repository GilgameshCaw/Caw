import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import ProfileChooser from './ProfileChooser'

const lookup = vi.hoisted(() => ({ status: 'unavailable', retry: vi.fn() }))
vi.mock('~/config/walletProfileLookup', () => ({ useWalletProfileLookup: () => lookup }))
vi.mock('wagmi', async importOriginal => ({
  ...await importOriginal<typeof import('wagmi')>(),
  useAccount: () => ({ isConnected: true, address: '0x0000000000000000000000000000000000000001' }),
}))
vi.mock('~/hooks/useConnectModalBridge', () => ({ useConnectModalBridge: () => ({}) }))
vi.mock('~/hooks/useHasActiveSession', () => ({ useHasActiveSession: () => true }))
vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
vi.mock('~/hooks/useUserData', () => ({
  useUserByUsername: () => ({}), useUserByToken: () => ({}),
}))
vi.mock('~/hooks/useFollowerCounts', () => ({ useFollowerCounts: () => ({}) }))
vi.mock('~/components/modals/QuickSignModal', () => ({ useQuickSignPromptStore: {} }))
vi.mock('~/services/DmCryptoService', () => ({ clearKeyCache: vi.fn() }))
vi.mock('~/i18n/I18nProvider', () => ({ useT: () => (key: string) => key }))
vi.mock('~/utils/localizedRouter', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))
vi.mock('~/store/tokenDataStore', () => {
  const state = { hasHydrated: true, tokensByAddress: {}, avatarsByTokenId: {} }
  return {
    useTokenDataStore: (selector: (value: typeof state) => unknown) => selector(state),
    usePriceStore: () => undefined,
    useActiveToken: () => undefined,
  }
})

afterEach(cleanup)

it('offers retry in the profile chooser before offering to create a profile', () => {
  const view = render(<ProfileChooser />)
  const link = () => screen.queryByRole('link', { name: 'profile_chooser.create_profile' })
  expect(link()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'profile_lookup.retry' }))
  expect(lookup.retry).toHaveBeenCalledOnce()

  lookup.status = 'empty'
  view.rerender(<ProfileChooser />)
  expect(link()).toHaveAttribute('href', '/usernames/new')
})
