import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CawPage } from './CawPage'

vi.mock('~/components/FeedItem', () => ({
  default: ({ item }: { item: { content: string } }) => <article>{item.content}</article>,
}))
vi.mock('~/components/PostForm', () => ({ default: () => null }))
vi.mock('~/components/Avatar', () => ({ UserAvatar: () => null }))
vi.mock('~/components/modals/SignInModal', () => ({ default: () => null }))
vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: true }) }))
vi.mock('~/hooks/useViewTracking', () => ({ useViewTrackingSingle: () => {} }))
vi.mock('~/store/tokenDataStore', () => ({
  useTokenDataStore: () => undefined,
  useActiveToken: () => undefined,
  usePriceStore: () => 0,
}))
vi.mock('~/store/pendingPostsStore', () => {
  const posts: unknown[] = []
  return { usePendingPostsStore: () => posts }
})
vi.mock('~/i18n/I18nProvider', () => ({ useT: () => (key: string) => key }))

vi.mock('~/api/client', () => {
  const root = { id: '1', content: 'Thread opener', action: 'CAW', user: { username: 'root' } }
  const parent = {
    id: '2', content: 'The parent begins here', action: 'CAW',
    user: { username: 'parent', displayName: 'Parent Author' },
    parent: root, replyThreadRootId: '1',
  }
  const reply = {
    id: '3', content: 'Nested reply', action: 'CAW',
    user: { username: 'reply' }, parent, replyThreadRootId: '1',
  }
  const quote = { ...reply, id: '4', action: 'RECAW', isQuote: true, replyThreadRootId: null }
  return {
    RemovedCawError: class extends Error {},
    apiFetch: async (path: string) => ({
      caw: [root, parent, reply, quote].find(post => path === `/api/caws/${post.id}`),
      comments: [],
    }),
  }
})

function openPost(id: string) {
  render(
    <MemoryRouter initialEntries={[`/caws/${id}`]}>
      <Routes>
        <Route path="/caws/:id" element={<CawPage />} />
        <Route path="/users/:username/caw/:idSlug" element={<CawPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(cleanup)

describe('reply context on the post detail page', () => {
  it('shows the parent author and text, then opens the parent', async () => {
    openPost('3')
    const link = await screen.findByRole('link', { name: /Parent Author @parent The parent begins here/ })
    fireEvent.click(link)
    expect(await screen.findByRole('article')).toHaveTextContent('The parent begins here')
    expect(screen.queryByRole('link', { name: 'caw_page.thread_start' })).toBeNull()
    expect(screen.getByRole('link', { name: /@root Thread opener/ })).toHaveAttribute('href', '/caws/1')
  })

  it('opens the thread start directly from a nested reply', async () => {
    openPost('3')
    fireEvent.click(await screen.findByRole('link', { name: 'caw_page.thread_start' }))
    expect(await screen.findByRole('article')).toHaveTextContent('Thread opener')
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('does not label a quote as a reply', async () => {
    openPost('4')
    await screen.findByRole('article')
    expect(screen.queryByRole('complementary')).toBeNull()
  })
})
