import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { shouldFilterPost, useMutePreferences } from './useMutePreferences'

vi.mock('~/store/blockedUsersStore', () => {
  const state = {
    blockedUsers: [{ tokenId: 87 }],
    blockUser: vi.fn(),
    unblockUser: vi.fn(),
  }
  return { useBlockedUsersStore: (select: (value: typeof state) => unknown) => select(state) }
})

const post = { id: '12', user: { tokenId: 32 }, content: 'sunflower' }

describe('stored mute preferences', () => {
  beforeEach(() => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('falls back to empty lists for stored JSON that is not an array', () => {
    localStorage.setItem('mutedThreads', '"old"')
    localStorage.setItem('mutedWords', '{}')
    localStorage.setItem('hiddenPosts', 'null')
    localStorage.setItem('mutedAccounts', '32')

    const { result } = renderHook(() => useMutePreferences())

    expect(shouldFilterPost(post, result.current.preferences)).toBe(false)
    expect(result.current.preferences).toEqual({
      mutedThreads: [],
      mutedWords: [],
      hiddenPosts: [],
      mutedAccounts: [],
      blockedAccounts: [87],
    })
    expect(localStorage.getItem('hiddenPosts')).toBe('null')

    act(() => result.current.addHiddenPost(post.id))
    expect(shouldFilterPost(post, result.current.preferences)).toBe(true)
    expect(localStorage.getItem('hiddenPosts')).toBe('["12"]')
  })

  it('handles a storage update with an invalid list while the feed is mounted', () => {
    localStorage.setItem('hiddenPosts', '["12"]')
    const { result } = renderHook(() => useMutePreferences())
    expect(shouldFilterPost(post, result.current.preferences)).toBe(true)

    act(() => {
      localStorage.setItem('hiddenPosts', '{}')
      window.dispatchEvent(new StorageEvent('storage', { key: 'hiddenPosts' }))
    })

    expect(shouldFilterPost(post, result.current.preferences)).toBe(false)
    expect(result.current.preferences.blockedAccounts).toEqual([87])
  })

  it('keeps valid lists and treats malformed JSON as empty', () => {
    localStorage.setItem('mutedThreads', '[')
    localStorage.setItem('mutedWords', '["sunflower"]')
    localStorage.setItem('hiddenPosts', '[12]')
    localStorage.setItem('mutedAccounts', '[32]')

    const { result } = renderHook(() => useMutePreferences())

    expect(result.current.preferences).toEqual({
      mutedThreads: [],
      mutedWords: ['sunflower'],
      hiddenPosts: [12],
      mutedAccounts: [32],
      blockedAccounts: [87],
    })
    expect(shouldFilterPost(post, result.current.preferences)).toBe(true)
  })
})
