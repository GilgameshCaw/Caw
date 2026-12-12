import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import FollowListModal from './FollowListModal'

const { apiFetch, modalState } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  modalState: { modal: '', modalData: {} as Record<string, unknown>, closeModal: vi.fn() },
}))

vi.mock('~/api/client', () => ({ apiFetch }))
vi.mock('~/store/modalStore', () => ({ useModalStore: () => modalState }))
vi.mock('~/store/tokenDataStore', () => ({ useActiveToken: () => undefined }))
vi.mock('~/utils/localizedRouter', () => ({ useNavigate: () => vi.fn() }))
vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
vi.mock('~/i18n/I18nProvider', () => ({ useT: () => (key: string) => key }))
vi.mock('~/components/Avatar', () => ({ UserAvatar: () => null }))
vi.mock('~/components/FollowButton', () => ({ FollowButton: () => null }))

function user(tokenId: number, username: string) {
  return { id: tokenId, tokenId, username }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function loadMore() {
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
}

describe('FollowListModal pagination', () => {
  beforeEach(() => {
    apiFetch.mockReset()
    modalState.modal = 'followersList'
    modalState.modalData = { username: 'alice' }
  })

  it.each([
    ['followers', 'followersList', { username: 'alice' }, 'items'],
    ['notificationActors', 'notificationActors', { groupId: 18 }, 'actors'],
  ] as const)('requests only one page for repeated clicks in %s', async (type, modal, modalData, resultKey) => {
    modalState.modal = modal
    modalState.modalData = modalData
    const second = deferred<unknown>()
    apiFetch.mockResolvedValueOnce({ [resultKey]: [user(1, 'first')], nextCursor: 20 })
      .mockReturnValue(second.promise)

    render(<FollowListModal type={type} />)
    await screen.findByText('@first')

    loadMore()
    loadMore()
    await act(async () => second.resolve({ [resultKey]: [user(2, 'second')], nextCursor: 40 }))

    expect(screen.getAllByText('@second')).toHaveLength(1)
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(apiFetch.mock.calls[1][0]).toMatch(/[?&]cursor=20(?:&|$)/)

    apiFetch.mockResolvedValueOnce({ [resultKey]: [user(3, 'third')] })
    loadMore()
    await screen.findByText('@third')
    expect(apiFetch.mock.calls[2][0]).toMatch(/[?&]cursor=40(?:&|$)/)
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('retries the same cursor after a failed page', async () => {
    apiFetch.mockResolvedValueOnce({ items: [user(1, 'first')], nextCursor: 20 })
      .mockRejectedValueOnce(new Error('Temporary failure'))
      .mockResolvedValueOnce({ items: [user(2, 'second')] })

    render(<FollowListModal type="followers" />)
    await screen.findByText('@first')
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await act(async () => loadMore())
    } finally {
      warning.mockRestore()
    }

    loadMore()
    await screen.findByText('@second')
    expect(apiFetch.mock.calls[1][0]).toBe(apiFetch.mock.calls[2][0])
  })

  it('keeps the new list and cursor when an old page arrives late', async () => {
    const oldPage = deferred<unknown>()
    apiFetch.mockResolvedValueOnce({ items: [user(1, 'first')], nextCursor: 20 })
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({ items: [user(3, 'current')], nextCursor: 50 })
      .mockResolvedValueOnce({ items: [user(4, 'next')] })

    const { rerender } = render(<FollowListModal type="followers" />)
    await screen.findByText('@first')
    loadMore()

    modalState.modalData = { username: 'bob' }
    rerender(<FollowListModal type="followers" />)
    await screen.findByText('@current')
    await act(async () => oldPage.resolve({ items: [user(2, 'obsolete')], nextCursor: 21 }))
    expect(screen.queryByText('@obsolete')).toBeNull()

    loadMore()
    await screen.findByText('@next')
    expect(apiFetch.mock.calls[3][0]).toBe('/api/users/bob/followers?cursor=50')
  })

  it('ignores the old first page after switching lists', async () => {
    const oldFirst = deferred<unknown>()
    apiFetch.mockReturnValueOnce(oldFirst.promise)
      .mockResolvedValueOnce({ items: [user(2, 'current')] })

    const { rerender } = render(<FollowListModal type="followers" />)
    modalState.modalData = { username: 'bob' }
    rerender(<FollowListModal type="followers" />)
    await screen.findByText('@current')

    await act(async () => oldFirst.resolve({ items: [user(1, 'obsolete')], nextCursor: 20 }))
    expect(screen.queryByText('@obsolete')).toBeNull()
    expect(screen.queryByText('@current')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })
})
