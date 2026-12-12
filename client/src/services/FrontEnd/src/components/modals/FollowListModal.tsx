import { UserAvatar } from "~/components/Avatar"
// src/components/modals/FollowListModal.tsx
import React, { useState, useEffect, useRef } from 'react'
import { useNavigate } from '~/utils/localizedRouter'
import { useModalStore } from '~/store/modalStore'
import { useTheme } from '~/hooks/useTheme'
import { apiFetch } from '~/api/client'
import { themeText, themeTextMuted, themeTextSecondary, themeDivide } from '~/utils/theme'
import { useActiveToken } from '~/store/tokenDataStore'
import { FollowButton } from '~/components/FollowButton'
import ModalWrapper from './ModalWrapper'
import ModalHeader from './ModalHeader'
import { useT } from '~/i18n/I18nProvider'

type UserItem = {
  id: number
  tokenId: number
  username: string
  image?: string
  displayName?: string
  bio?: string
  avatarUrl?: string
  isFollowing?: boolean
  followPending?: boolean
}

type Props = {
  type: 'following' | 'followers' | 'notificationActors'
}

type NotificationActorType = 'FOLLOW' | 'LIKE' | 'REPOST' | 'TIP'

const FollowListModal: React.FC<Props> = ({ type }) => {
  const t = useT()
  const { modal, modalData, closeModal } = useModalStore()
  const { isDark } = useTheme()
  const navigate = useNavigate()
  const activeToken = useActiveToken()
  const [users, setUsers] = useState<UserItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [nextCursor, setNextCursor] = useState<string | number | undefined>(undefined)
  const [hasMore, setHasMore] = useState(true)
  const [followingStates, setFollowingStates] = useState<Record<number, boolean>>({})
  const listRequest = useRef<{ loadingMore: boolean } | null>(null)

  const isOpen = type === 'notificationActors'
    ? modal === 'notificationActors'
    : modal === (type === 'following' ? 'followingList' : 'followersList')

  // Data for notificationActors mode
  const groupKey: string | undefined = modalData?.groupKey
  const groupId: number | undefined = modalData?.groupId
  const notificationUserId: number | undefined = modalData?.userId
  const notificationType: NotificationActorType | undefined = modalData?.notificationType
  // Data for following/followers mode
  const username = modalData?.username

  // Build the API endpoint for the initial fetch
  const buildEndpoint = (cursor?: string | number) => {
    if (type === 'notificationActors') {
      const params = new URLSearchParams()
      if (notificationUserId != null) params.set('userId', String(notificationUserId))
      // Prefer groupId (precise — scoped to one NotificationGroup row).
      // Always include groupKey too as a legacy fallback for servers that
      // haven't deployed the groupId path yet.
      if (groupId != null) params.set('groupId', String(groupId))
      if (groupKey) params.set('groupKey', groupKey)
      if (notificationType) params.set('type', notificationType)
      params.set('limit', '50')
      if (cursor != null) params.set('cursor', String(cursor))
      return `/api/notifications/group-actors?${params.toString()}`
    }
    const base = type === 'following'
      ? `/api/users/${username}/following`
      : `/api/users/${username}/followers`
    return cursor != null ? `${base}?cursor=${cursor}` : base
  }

  // Resolve the modal title
  const modalTitle = () => {
    if (type === 'notificationActors') {
      switch (notificationType) {
        case 'FOLLOW': return t('notifications.actors_modal.followed_you')
        case 'LIKE': return t('notifications.actors_modal.liked_your_caw')
        case 'REPOST': return t('notifications.actors_modal.recawed_your_caw')
        case 'TIP': return t('notifications.actors_modal.tipped_you')
        default: return t('notifications.actors_modal.default')
      }
    }
    return type === 'following' ? t('profile.stats.following') : t('profile.stats.followers')
  }

  // Fetch users
  useEffect(() => {
    if (!isOpen) return
    if (type === 'notificationActors' && !groupKey && !groupId) return
    if (type !== 'notificationActors' && !username) return

    const request = { loadingMore: false }
    listRequest.current = request

    const fetchUsers = async () => {
      setLoading(true)
      setError(null)
      setUsers([])
      setNextCursor(undefined)
      setHasMore(false)

      try {
        const endpoint = buildEndpoint()
        const response = await apiFetch<{
          items?: UserItem[]
          actors?: UserItem[]
          nextCursor?: string | number
        }>(endpoint)
        if (listRequest.current !== request) return

        const items = response.items ?? response.actors ?? []
        setUsers(items)
        setNextCursor(response.nextCursor)
        setHasMore(response.nextCursor != null)

        // Initialize following states from API data
        const states: Record<number, boolean> = {}
        for (const user of items) {
          states[user.tokenId] = user.isFollowing || false
        }
        setFollowingStates(states)
      } catch (err) {
        if (listRequest.current !== request) return
        console.error('Failed to fetch users:', err)
        setError(t('follow_list.error'))
      } finally {
        if (listRequest.current === request) setLoading(false)
      }
    }

    fetchUsers()
    return () => { listRequest.current = null }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, username, groupKey, groupId, notificationUserId, notificationType, type, activeToken?.tokenId])

  // Load more users
  const loadMore = async () => {
    const request = listRequest.current
    if (!request || request.loadingMore || !hasMore || nextCursor == null) return
    request.loadingMore = true

    try {
      const endpoint = buildEndpoint(nextCursor)
      const response = await apiFetch<{
        items?: UserItem[]
        actors?: UserItem[]
        nextCursor?: string | number
      }>(endpoint)
      if (listRequest.current !== request) return

      const items = response.items ?? response.actors ?? []
      setUsers(prev => [...prev, ...items])
      setNextCursor(response.nextCursor)
      setHasMore(response.nextCursor != null)

      // Update following states for new users from API data
      const states: Record<number, boolean> = {}
      for (const user of items) {
        states[user.tokenId] = user.isFollowing || false
      }
      setFollowingStates(prev => ({ ...prev, ...states }))
    } catch (err) {
      if (listRequest.current === request) console.error('Failed to load more users:', err)
    } finally {
      request.loadingMore = false
    }
  }

  // Handle clicking on a user to navigate to their profile
  const handleUserClick = (username: string) => {
    closeModal()
    navigate(`/users/${username}`)
  }

  return (
    <ModalWrapper
      isOpen={isOpen}
      onClose={closeModal}
      maxWidth="max-w-lg"
      className="max-h-[80vh] max-h-[80dvh] overflow-hidden"
    >
      <ModalHeader
        title={modalTitle()}
        onClose={closeModal}
      />

      {/* Content */}
      <div className="overflow-y-auto overscroll-contain max-h-[calc(80vh-4rem)] max-h-[calc(80dvh-4rem)]">
        {loading && users.length === 0 ? (
          <div className="p-8 text-center">
            <div className="animate-spin text-2xl">⌛</div>
          </div>
        ) : error ? (
          <div className="p-8 text-center text-error-dim">
            {error}
          </div>
        ) : users.length === 0 ? (
          <div className="p-8 text-center text-gray-500">
            {type === 'notificationActors'
              ? t('follow_list.empty.notification_actors')
              : type === 'following'
                ? t('follow_list.empty.following')
                : t('follow_list.empty.followers')}
          </div>
        ) : (
          <div className={`divide-y ${themeDivide(isDark)}`}>
            {users.map((user) => (
              <div key={user.tokenId} className="p-4 flex items-center justify-between">
                <div
                  className="flex items-center space-x-3 cursor-pointer flex-1"
                  onClick={() => handleUserClick(user.username)}
                >
                  <div className={`w-10 h-10 flex-shrink-0 rounded-full overflow-hidden ${isDark ? 'bg-gray-700' : 'bg-gray-200'}`}>
                    <UserAvatar
                      user={user}
                      alt={user.username}
                      className="w-full h-full rounded-full"
                      size="small"
                    />
                  </div>
                  <div>
                    <div className={`font-medium ${themeText(isDark)}`}>
                      {user.displayName || user.username}
                    </div>
                    <div className={`text-sm ${themeTextMuted(isDark)}`}>
                      @{user.username}
                    </div>
                    {user.bio && (
                      <div className={`text-sm mt-1 line-clamp-2 ${themeTextSecondary(isDark)}`}>
                        {user.bio}
                      </div>
                    )}
                  </div>
                </div>

                {/* Follow button */}
                {activeToken && user.tokenId !== activeToken.tokenId && (
                  <FollowButton
                    targetUserId={user.tokenId}
                    initialIsFollowing={followingStates[user.tokenId] || false}
                    initialIsPending={user.followPending || false}
                    onFollowStateChange={(newState) => {
                      setFollowingStates(prev => ({
                        ...prev,
                        [user.tokenId]: newState
                      }))
                    }}
                    size="small"
                  />
                )}
              </div>
            ))}

            {/* Load more */}
            {hasMore && (
              <div className="p-4 text-center">
                <button
                  onClick={loadMore}
                  className={`text-sm hover:underline ${themeTextMuted(isDark)}`}
                >
                  Load more
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </ModalWrapper>
  )
}

export default FollowListModal
