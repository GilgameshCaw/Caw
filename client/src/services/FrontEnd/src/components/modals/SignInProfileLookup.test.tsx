import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ProfileLookupAction from '~/components/ProfileLookupAction'
import { WalletProfileLookupContext } from '~/config/walletProfileLookup'
import useTokenDataUpdate from '~/hooks/useTokenDataUpdate'
import { useTokenDataStore } from '~/store/tokenDataStore'
import SignInModal from './SignInModal'
import PostForm from '~/components/PostForm'
import MainLayout from '~/layouts/MainLayout'
import CaptiveSplash from '~/pages/CaptiveSplash'

const profile = vi.hoisted(() => ({
  owner: '0x0000000000000000000000000000000000000001',
  connected: true,
  tokensQuery: vi.fn(),
  l1: {} as { data?: unknown[]; isFetching?: boolean; isError?: boolean; isSuccess?: boolean },
  otherWalletL1: undefined as undefined | { data: unknown[]; isSuccess: boolean },
  l2: {} as { data?: unknown[]; isFetching?: boolean; isError?: boolean; isSuccess?: boolean },
  readL1: vi.fn(),
  readL2: vi.fn(),
  readBatch: vi.fn(),
}))

vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: profile.connected, address: profile.connected ? profile.owner : undefined }),
  useReadContract: ({ functionName, args, query }: {
    functionName: string; args?: unknown[]; query?: { enabled?: boolean }
  }) => {
    if (functionName !== 'tokens') return { ...profile.l2, refetch: profile.readL2 }
    profile.tokensQuery(args?.[0], query?.enabled)
    return { ...(args?.[0] === profile.owner ? profile.l1 : profile.otherWalletL1), refetch: profile.readL1 }
  },
  useConnections: () => [],
  useSignTypedData: () => ({ signTypedDataAsync: vi.fn() }),
  useReadContracts: () => ({ refetch: profile.readBatch }),
}))
vi.mock('~/hooks/useSessionKey', () => ({ clearSessionIfOnChainDead: vi.fn() }))
vi.mock('~/hooks/useEnsureWallet', () => ({ useEnsureWallet: () => vi.fn() }))
vi.mock('~/api/client', () => ({ apiFetch: vi.fn() }))
vi.mock('~/i18n/I18nProvider', () => ({ useT: () => (key: string) => key }))
vi.mock('~/utils/localizedRouter', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))
vi.mock('./ModalWrapper', () => ({
  default: ({ children, isOpen }: { children: ReactNode; isOpen: boolean }) => isOpen ? <>{children}</> : null,
}))

vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useLocation: () => ({ pathname: '/resources/getting-started' }),
}))
vi.mock('~/hooks/useConnectModalBridge', () => ({ useConnectModalBridge: () => ({}) }))
vi.mock('~/hooks/useHasActiveSession', () => ({ useHasActiveSession: () => true }))
vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
vi.mock('~/hooks/useUserData', () => ({ useUserByUsername: () => ({}) }))
vi.mock('~/api/actions', () => ({
  allocateCawonces: vi.fn(), useSignAndSubmitAction: () => vi.fn(), buildTypedData: vi.fn(), TYPES: {},
}))
vi.mock('~/components/modals/Modals', () => ({ Modals: () => null }))
vi.mock('~/components/Sidebar', () => ({ default: () => null }))
vi.mock('~/components/Trending', () => ({ default: () => null }))
vi.mock('~/components/SearchBar', () => ({ default: () => null }))
vi.mock('~/components/modals/BugReportModal', () => ({ default: () => null }))
vi.mock('~/components/landing/LandingHeader', () => ({
  default: ({ rightExtra }: { rightExtra?: ReactNode }) => <header>{rightExtra}</header>,
}))
vi.mock('~/components/landing/LandingFooter', () => ({ default: () => null }))
vi.mock('~/components/buttons/WalletAccountButton', () => ({ default: () => null }))
vi.mock('~/components/LanguageSwitcher', () => ({ default: () => null }))
vi.mock('~/components/identity/RecoveryProvider', () => ({
  useRecoveryContext: () => ({ isInRecoveryMode: false }),
}))
vi.mock('~/components/identity/SignInChoiceModal', () => ({ SignInChoiceModal: () => null }))
vi.mock('~/components/MediaUpload', () => ({ default: () => null }))
vi.mock('~/components/GifPicker', () => ({ default: () => null }))
vi.mock('~/components/MentionAutocomplete', () => ({ default: () => null }))
vi.mock('~/components/PollComposer', () => ({ default: () => null }))
vi.mock('~/components/TipAttachmentControl', () => ({ default: () => null }))
vi.mock('~/components/modals/AiProviderConnectModal', () => ({ default: () => null }))
vi.mock('~/components/modals/AiImageGenerateModal', () => ({ default: () => null }))

function WithLookup({ children }: { children: ReactNode }) {
  const lookup = useTokenDataUpdate()
  return (
    <WalletProfileLookupContext.Provider value={lookup}>
      {children}
    </WalletProfileLookupContext.Provider>
  )
}

function SignInWithLookup() {
  return <WithLookup><SignInModal isOpen /></WithLookup>
}

function LookupActionWithLookup() {
  return (
    <WithLookup>
      <ProfileLookupAction className="" createLabel="Create profile" />
      <SignInModal />
    </WithLookup>
  )
}

const owned = () => [{
  tokenId: 17, username: 'existing', owner: profile.owner, ownerBalance: 0n, withdrawable: 0n,
}]
const createLink = () => screen.queryByRole('link', { name: 'signin_modal.create_profile' })
const retry = () => screen.getByRole('button', { name: 'profile_lookup.retry' })

beforeEach(() => {
  profile.connected = true
  profile.l1 = {}
  profile.l2 = {}
  profile.otherWalletL1 = undefined
  vi.clearAllMocks()
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Live network disabled') }))
  useTokenDataStore.setState({
    tokensByAddress: {}, lastAddress: profile.owner, hasHydrated: true,
    activeTokenId: undefined, activeTokenIdByAddress: {},
  })
})

it('offers sign-in when there is no address and checks once a wallet connects', () => {
  profile.connected = false
  useTokenDataStore.setState({ lastAddress: undefined })
  const view = render(<LookupActionWithLookup />)

  expect(profile.tokensQuery).toHaveBeenCalled()
  expect(profile.tokensQuery.mock.calls.every(([owner, enabled]) => owner === undefined && enabled === false)).toBe(true)
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'common.sign_in' }))
  expect(screen.getByRole('button', { name: 'signin_modal.sign_in_passkey' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'signin_modal.sign_in_wallet' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
  expect(screen.queryByRole('link', { name: 'Create profile' })).toBeNull()
  expect(profile.readL1).not.toHaveBeenCalled()

  profile.connected = true
  profile.l1 = { isFetching: true }
  view.rerender(<LookupActionWithLookup />)
  expect(profile.tokensQuery).toHaveBeenCalledWith(profile.owner, true)
  expect(screen.getByRole('status')).toHaveTextContent('profile_lookup.checking')
  expect(screen.queryByRole('button', { name: 'common.sign_in' })).toBeNull()
})

afterEach(() => {
  cleanup()
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

it('keeps creation hidden while the wallet lookup has no result', () => {
  profile.l1 = { isFetching: true }
  render(<SignInWithLookup />)
  expect(screen.getByRole('status').textContent).toBe('profile_lookup.checking')
  expect(createLink()).toBeNull()
})

it('offers a read retry instead of minting after a failed lookup, even with an old empty result', () => {
  profile.l1 = { data: [], isError: true }
  render(<SignInWithLookup />)
  expect(createLink()).toBeNull()
  expect(screen.queryByText('signin_modal.default_message')).toBeNull()
  fireEvent.click(retry())
  expect(profile.readL1).toHaveBeenCalledOnce()
  expect(profile.readL2).not.toHaveBeenCalled()
})

it('shows creation only after a successful empty lookup finishes', () => {
  const empty: unknown[] = []
  profile.l1 = { data: empty, isFetching: true, isSuccess: true }
  const view = render(<SignInWithLookup />)
  expect(createLink()).toBeNull()
  profile.l1 = { data: empty, isSuccess: true }
  view.rerender(<SignInWithLookup />)
  expect(createLink()?.getAttribute('href')).toBe('/usernames/new')
})

it('does not offer creation when an existing profile is waiting for its L2 data', () => {
  profile.l1 = { data: owned(), isSuccess: true }
  profile.l2 = { isError: true }
  const view = render(<SignInWithLookup />)
  expect(createLink()).toBeNull()
  fireEvent.click(retry())
  expect(profile.readL1).toHaveBeenCalledOnce()
  expect(profile.readL2).toHaveBeenCalledOnce()
  profile.l2 = { data: [], isSuccess: true }
  view.rerender(<SignInWithLookup />)
  expect(screen.getByRole('button', { name: 'common.continue' })).toBeTruthy()
  expect(createLink()).toBeNull()
})

it('uses the connected wallet lookup rather than a cached profile viewed under a different owner', () => {
  useTokenDataStore.setState({ lastAddress: '0x0000000000000000000000000000000000000002' })
  profile.otherWalletL1 = { data: [], isSuccess: true }
  profile.l1 = { isError: true }
  render(<SignInWithLookup />)
  expect(retry()).toBeTruthy()
  expect(createLink()).toBeNull()
})

it('keeps the shared profile action on retry until a successful empty result', () => {
  profile.l1 = { data: [], isError: true }
  const view = render(<LookupActionWithLookup />)
  const create = () => screen.queryByRole('link', { name: 'Create profile' })
  expect(create()).toBeNull()
  fireEvent.click(retry())
  expect(profile.readL1).toHaveBeenCalledOnce()

  profile.l1 = { data: [], isSuccess: true }
  view.rerender(<LookupActionWithLookup />)
  expect(create()).toHaveAttribute('href', '/usernames/new')
})

it.each([
  ['post composer', <PostForm autoFocus={false} />],
  ['resource layout', <MainLayout><div>Guide</div></MainLayout>],
  ['welcome screen', <CaptiveSplash />],
] as const)('%s recovers the existing profile after a failed lookup', async (surface, page) => {
  if (surface === 'welcome screen') {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() { this.callback([{ isIntersecting: false }]) }
      disconnect() {}
    })
  }
  profile.l1 = { data: [], isError: true }
  profile.readL1.mockImplementationOnce(() => {
    profile.l1 = { data: owned(), isSuccess: true }
    profile.l2 = { data: [], isSuccess: true }
  })

  const view = render(<WithLookup>{page}</WithLookup>)
  const creationLinks = () => view.container.querySelectorAll('a[href="/usernames/new"]')
  expect(creationLinks()).toHaveLength(0)
  expect(screen.queryAllByRole('button', { name: /post_form.button.create_account|main_layout.create_profile/ })).toHaveLength(0)
  const retries = screen.getAllByRole('button', { name: 'profile_lookup.retry' })
  expect(retries).toHaveLength(surface === 'resource layout' ? 1 : 2)
  fireEvent.click(retries[0])
  expect(profile.readL1).toHaveBeenCalledOnce()

  view.rerender(<WithLookup>{page}</WithLookup>)
  await waitFor(() => {
    expect(useTokenDataStore.getState().tokensByAddress[profile.owner])
      .toEqual(expect.arrayContaining([expect.objectContaining({ tokenId: 17, username: 'existing' })]))
    expect(screen.queryAllByRole('button', { name: 'profile_lookup.retry' })).toHaveLength(0)
  })
  expect(creationLinks()).toHaveLength(0)
  expect(screen.queryAllByRole('button', { name: /post_form.button.create_account|main_layout.create_profile/ })).toHaveLength(0)
  if (surface === 'post composer') {
    expect(screen.getAllByRole('button', { name: 'post_form.button.post' })).toHaveLength(2)
  } else if (surface === 'resource layout') {
    expect(view.container.querySelector('nav a[href="/users/existing"]')).not.toBeNull()
  } else {
    expect(screen.getAllByRole('link', { name: 'captive_splash.go_to_feed' })).toHaveLength(2)
  }
})
