type ThreadPost = {
  id: number
  action: string
  originalCawId: number | null
  userId: number
  status: string
}

export function canShowReplyAncestor(
  post: ThreadPost,
  viewerId: number | undefined,
  blockedIds: ReadonlySet<number>,
): boolean {
  return !blockedIds.has(post.userId) && (
    post.status === 'SUCCESS' || post.status === 'PENDING' ||
    (post.status === 'FAILED' && post.userId === viewerId)
  )
}

export async function findReplyThreadRoot(
  replyId: number,
  parent: ThreadPost,
  load: (id: number) => Promise<ThreadPost | null>,
  canShow: (post: ThreadPost) => boolean,
): Promise<string | null> {
  const seen = new Set([replyId])
  let post: ThreadPost | null = parent
  // Bound database work for very long threads and guard against cycles.
  while (post && seen.size <= 64 && !seen.has(post.id) && canShow(post)) {
    if (post.action !== 'CAW' || post.originalCawId === null) return String(post.id)
    seen.add(post.id)
    if (seen.has(post.originalCawId) || seen.size > 64) break
    post = await load(post.originalCawId)
  }
  return null
}
