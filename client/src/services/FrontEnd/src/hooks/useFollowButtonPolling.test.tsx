import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useFollowButton } from './useFollowButton'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))

vi.mock('~/api/actions', () => ({ useSignAndSubmitAction: () => vi.fn() }))
vi.mock('~/api/client', () => ({ apiFetch }))
vi.mock('wagmi', () => ({ useAccount: () => ({ address: '0xabc', isConnected: true }) }))
vi.mock('~/store/tokenDataStore', () => ({
  useActiveToken: () => ({ tokenId: 7, address: '0xabc' }),
  useTokenDataStore: (select: (state: { activeTokenId: number }) => unknown) => select({ activeTokenId: 7 }),
}))
vi.mock('~/hooks/useHasActiveSession', () => ({ useHasActiveSession: () => true }))
vi.mock('~/hooks/useWalletPopulation', () => ({ useWalletPopulation: () => ({ population: 'A' }) }))
vi.mock('~/i18n/I18nProvider', () => ({ useT: () => (key: string) => key }))

const confirmed = { isFollowing: true, isPending: false }

function deferredStatus() {
  let resolve!: (status: typeof confirmed) => void
  const promise = new Promise<typeof confirmed>(done => { resolve = done })
  return { promise, resolve }
}

function usePendingFollow(targetUserId: number, onFollowStateChange: (following: boolean) => void) {
  return useFollowButton({
    targetUserId,
    initialIsFollowing: false,
    initialIsPending: true,
    initialPendingAction: 'FOLLOW',
    onFollowStateChange,
  })
}

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

describe('useFollowButton status polling', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    apiFetch.mockReset()
  })

  it('keeps polling the current profile when the previous profile answers late', async () => {
    vi.useFakeTimers()
    const old = deferredStatus()
    const current = deferredStatus()
    const onOld = vi.fn()
    const onCurrent = vi.fn()
    apiFetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise).mockResolvedValueOnce(confirmed)

    const { rerender, result } = renderHook(
      ({ target, onChange }) => usePendingFollow(target, onChange),
      { initialProps: { target: 66, onChange: onOld } },
    )
    await tick(1500)
    expect(apiFetch).toHaveBeenNthCalledWith(1, '/api/users/follow-status?followerId=7&followingId=66')
    rerender({ target: 77, onChange: onCurrent })
    await tick(1500)
    expect(apiFetch).toHaveBeenNthCalledWith(2, '/api/users/follow-status?followerId=7&followingId=77')

    await act(async () => { old.resolve(confirmed) })
    expect(onOld).not.toHaveBeenCalled()
    expect(onCurrent).not.toHaveBeenCalled()
    expect(result.current.isPending).toBe(true)

    await tick(2000)
    expect(apiFetch).toHaveBeenNthCalledWith(3, '/api/users/follow-status?followerId=7&followingId=77')
    expect(onCurrent).toHaveBeenCalledExactlyOnceWith(true)
    expect(result.current.isPending).toBe(false)
  })

  it('ignores an outstanding response after unmount', async () => {
    vi.useFakeTimers()
    const old = deferredStatus()
    const onChange = vi.fn()
    apiFetch.mockReturnValueOnce(old.promise)
    const { unmount } = renderHook(() => usePendingFollow(66, onChange))
    await tick(1500)
    expect(apiFetch).toHaveBeenCalledTimes(1)
    unmount()
    await act(async () => { old.resolve(confirmed) })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps waiting while the current follow is pending and stops after confirmation', async () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    apiFetch.mockResolvedValueOnce({ isFollowing: false, isPending: true }).mockResolvedValueOnce(confirmed)
    const { result } = renderHook(() => usePendingFollow(66, onChange))
    await tick(1500)
    expect(result.current.isPending).toBe(true)
    expect(onChange).not.toHaveBeenCalled()
    await tick(2000)
    expect(result.current.isPending).toBe(false)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true)
    await tick(4000)
    expect(apiFetch).toHaveBeenCalledTimes(2)
  })
})
