import { strict as assert } from 'node:assert'
import { canShowReplyAncestor, findReplyThreadRoot } from '../../../src/api/shared/replyContext'

const root = { id: 1, action: 'CAW', originalCawId: null, userId: 10, status: 'SUCCESS' }
const parent = { ...root, id: 2, originalCawId: 1, userId: 20 }
type ThreadPost = Parameters<typeof canShowReplyAncestor>[0]
const visible = (post: ThreadPost) => canShowReplyAncestor(post, undefined, new Set())

describe('reply thread root', () => {
  it('finds the first post through nested replies', async () => {
    assert.equal(await findReplyThreadRoot(3, parent, async () => root, visible), '1')
  })

  it('stops at a quote without following its referenced post', async () => {
    assert.equal(await findReplyThreadRoot(3, { ...parent, action: 'RECAW' }, async () => {
      assert.fail('the quoted post is outside the reply thread')
    }, visible), '2')
  })

  it('omits incomplete and cyclic threads', async () => {
    assert.equal(await findReplyThreadRoot(3, parent, async () => null, visible), null)
    assert.equal(await findReplyThreadRoot(3, parent, async () => ({ ...root, originalCawId: 3 }), visible), null)
  })

  it('stops at hidden, blocked and other authors’ failed posts', async () => {
    for (const status of ['HIDDEN', 'FAILED']) {
      assert.equal(await findReplyThreadRoot(3, parent, async () => ({ ...root, status }), visible), null)
    }
    const notBlocked = (post: ThreadPost) => canShowReplyAncestor(post, undefined, new Set([10]))
    assert.equal(await findReplyThreadRoot(3, parent, async () => root, notBlocked), null)
  })
})
