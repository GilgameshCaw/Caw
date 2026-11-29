import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import PostForm from './PostForm'

const mocks = vi.hoisted(() => ({
  allocate: vi.fn(),
  submit: vi.fn(),
  owner: '0x0000000000000000000000000000000000000001',
}))
vi.mock('../api/actions', () => ({
  allocateCawonces: mocks.allocate,
  useSignAndSubmitAction: () => mocks.submit,
  buildTypedData: vi.fn(),
  TYPES: {},
}))
vi.mock('wagmi', () => ({
  useAccount: () => ({ isConnected: true, address: mocks.owner }),
  useConnections: () => [],
  useSignTypedData: () => ({ signTypedDataAsync: vi.fn() }),
}))
vi.mock('~/store/tokenDataStore', () => {
  const token = { tokenId: 17, owner: mocks.owner, username: 'tester', withdrawable: 0n, ownerBalance: 0n }
  const state = { activeTokenId: 17, lastAddress: mocks.owner, tokensByAddress: { [mocks.owner]: [token] }, avatarsByTokenId: {}, setCawonce: vi.fn(), bumpCawonce: vi.fn() }
  const store = Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state })
  return { useActiveToken: () => token, useTokenDataStore: store }
})
vi.mock('~/hooks/useConnectModalBridge', () => ({ useConnectModalBridge: () => ({}) }))
vi.mock('~/hooks/useHasActiveSession', () => ({ useHasActiveSession: () => true }))
vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
vi.mock('~/hooks/useUserData', () => ({ useUserByUsername: () => ({ data: undefined }) }))
vi.mock('~/i18n/I18nProvider', () => ({ useT: () => (key: string) => key }))
vi.mock('~/utils/localizedRouter', () => ({ useNavigate: () => vi.fn(), Link: () => null }))
vi.mock('~/api/client', () => ({ apiFetch: vi.fn(async () => ({})) }))
vi.mock('./MediaUpload', () => ({ default: () => null }))
vi.mock('./GifPicker', () => ({ default: () => null }))
vi.mock('./MentionAutocomplete', () => ({ default: () => null }))
vi.mock('./PollComposer', () => ({ default: () => null }))
vi.mock('./TipAttachmentControl', () => ({ default: () => null }))
vi.mock('./modals/AiProviderConnectModal', () => ({ default: () => null }))
vi.mock('./modals/AiImageGenerateModal', () => ({ default: () => null }))

afterEach(() => { cleanup(); vi.clearAllMocks() })

it('keeps a draft after number allocation fails and sends it once after a retry', async () => {
  mocks.allocate.mockRejectedValueOnce(new Error('RPC unavailable')).mockResolvedValueOnce([714])
  mocks.submit.mockResolvedValue({ txQueueId: 1, cawonce: 714 })
  render(<PostForm autoFocus={false} />)
  const draft = screen.getAllByRole('textbox')[0]
  const post = () => screen.getAllByRole('button', { name: 'post_form.button.post' })[0]

  fireEvent.change(draft, { target: { value: 'A draft worth keeping' } })
  fireEvent.click(post())
  expect(await screen.findByRole('alert')).toHaveTextContent('post_form.number.failed')
  expect(draft).toHaveValue('A draft worth keeping')
  expect(mocks.submit).not.toHaveBeenCalled()

  fireEvent.change(draft, { target: { value: 'A draft worth keeping, edited' } })
  expect(screen.getByRole('alert')).toHaveTextContent('post_form.number.failed')
  fireEvent.click(post())
  await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1))
  expect(mocks.allocate).toHaveBeenCalledTimes(2)
  expect(mocks.submit).toHaveBeenCalledWith(expect.objectContaining({ cawonce: 714 }))
  await waitFor(() => expect(draft).toHaveValue(''))
})

