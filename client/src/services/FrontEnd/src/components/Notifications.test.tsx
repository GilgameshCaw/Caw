import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import Notifications from './Notifications'

const { openModal } = vi.hoisted(() => ({ openModal: vi.fn() }))
vi.mock('~/i18n/I18nProvider', async () => {
  const { translate } = await import('~/i18n')
  const { default: ja } = await import('~/i18n/locales/ja.json')
  return { useT: () => (key: string, vars?: Record<string, string | number>) => translate(ja, key, vars) }
})
vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: true }) }))
vi.mock('~/store/tokenDataStore', () => ({
  useActiveToken: () => ({ tokenId: 1 }),
  usePriceStore: () => 0,
}))
vi.mock('~/store/verifyWalletStore', () => ({ useVerifyWalletStore: {} }))
vi.mock('~/store/marketplaceStore', () => ({ useMarketplaceStore: {} }))
vi.mock('~/store/autoRetryStore', () => ({ useAutoRetryStore: () => new Set() }))
vi.mock('~/store/notificationUnreadStore', () => ({ useNotificationUnreadStore: () => () => {} }))
vi.mock('~/store/modalStore', () => ({ useModalStore: () => openModal }))
vi.mock('~/api/actions', () => ({ useSignAndSubmitAction: () => vi.fn() }))
vi.mock('~/components/UserHoverCard', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('~/components/Avatar', () => ({ default: () => null }))
vi.mock('~/components/PollMiniResults', () => ({ default: () => null }))
vi.mock('~/api/client', () => {
  const jin = { tokenId: 2, displayName: 'ジン', username: 'zinsanjp' }
  const ten = { tokenId: 3, username: 'tentencaw' }
  const reply = { type: 'REPLY', count: 4, createdAt: new Date().toISOString(), isRead: true }
  return {
    apiFetch: async (path: string) => path.startsWith('/api/notifications?')
      ? {
          notifications: [
            { ...reply, id: 11, groupId: 11, actor: jin, actorCount: 1, additionalActors: [], notificationIds: [11] },
            { ...reply, id: 12, groupId: 12, actor: ten, actorCount: 2, additionalActors: [jin], notificationIds: [12] },
          ],
          unreadCount: 0,
          hasMore: false,
        }
      : {},
  }
})

it('shows reply events for one actor and distinct other people for mixed replies', async () => {
  render(<MemoryRouter><Notifications /></MemoryRouter>)
  const repeatedReply = await screen.findByText('があなたの投稿に4件返信しました')
  expect(repeatedReply.parentElement).toHaveTextContent('ジンがあなたの投稿に4件返信しました')
  const others = screen.getByRole('button', { name: '1 人' })
  fireEvent.click(others)
  expect(openModal).toHaveBeenCalledWith('notificationActors', expect.objectContaining({ groupId: 12, notificationType: 'REPLY' }))
})
