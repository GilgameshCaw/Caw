import assert from 'node:assert/strict'
import {
  processTransferEventsBatch,
  type TransferProcessorDeps,
  type TransferEventLike,
} from '../../../src/services/NftTransferWatcher/transferProcessor'

const ZERO = '0x0000000000000000000000000000000000000000'
const ALICE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const BOB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const CHARLIE = '0xcccccccccccccccccccccccccccccccccccccccc'

function createHarness(opts?: {
  initialUsers?: Record<number, string>
  initialDmIdentities?: Record<number, { relayedWalletAddress: string | null; revoked: boolean }>
  onChainOwners?: Record<number, string>
  failPrune?: boolean
  failDmUpdateOnce?: boolean
}) {
  const users = new Map<number, { address: string }>()
  for (const [id, addr] of Object.entries(opts?.initialUsers ?? {})) {
    users.set(Number(id), { address: addr.toLowerCase() })
  }

  const dmIdentities = new Map<number, { relayedWalletAddress: string | null; revoked: boolean }>()
  for (const [id, row] of Object.entries(opts?.initialDmIdentities ?? {})) {
    dmIdentities.set(Number(id), { ...row })
  }

  const onChainOwners = new Map<number, string>()
  for (const [id, addr] of Object.entries(opts?.onChainOwners ?? {})) {
    onChainOwners.set(Number(id), addr.toLowerCase())
  }

  const prunedTokens: number[] = []
  const disconnectedTokens: Array<{ tokenId: number; reason: string }> = []
  const updatedAddresses: Array<{ tokenId: number; address: string }> = []
  const ownerOfCalls: number[] = []
  let dmUpdateFailuresRemaining = opts?.failDmUpdateOnce ? 1 : 0

  const deps: TransferProcessorDeps = {
    findUserByTokenId: async (tokenId) => {
      const u = users.get(tokenId)
      return u ? { address: u.address } : null
    },
    findOrCreateUser: async (tokenId) => {
      const owner = onChainOwners.get(tokenId)
      if (!owner) throw new Error(`missing on-chain owner for ${tokenId}`)
      users.set(tokenId, { address: owner })
    },
    isStaleTokenError: () => false,
    resolveCanonicalOwner: async (tokenId) => {
      ownerOfCalls.push(tokenId)
      const owner = onChainOwners.get(tokenId)
      if (!owner) throw new Error(`ownerOf failed for ${tokenId}`)
      return owner
    },
    updateUserAddress: async (tokenId, address) => {
      updatedAddresses.push({ tokenId, address })
      users.set(tokenId, { address: address.toLowerCase() })
    },
    dmIdentity: {
      findUnique: async ({ where }) => {
        const row = dmIdentities.get(where.userId)
        return row ? { ...row } : null
      },
      update: async ({ where, data }) => {
        if (dmUpdateFailuresRemaining > 0) {
          dmUpdateFailuresRemaining--
          throw new Error('transient DB error in dmIdentity.update')
        }
        const row = dmIdentities.get(where.userId)
        if (!row) throw new Error('missing dmIdentity')
        if (data.revoked !== undefined) row.revoked = data.revoked
        if (data.relayedWalletAddress !== undefined) row.relayedWalletAddress = data.relayedWalletAddress
      },
    },
    pruneTokenIdFromAllSessions: async (tokenId) => {
      if (opts?.failPrune) throw new Error('Redis connection refused')
      prunedTokens.push(tokenId)
      return 1
    },
    disconnectUser: (tokenId, reason) => {
      disconnectedTokens.push({ tokenId, reason })
    },
    log: () => {},
    warn: () => {},
  }

  return {
    deps,
    users,
    dmIdentities,
    prunedTokens,
    disconnectedTokens,
    updatedAddresses,
    ownerOfCalls,
  }
}

describe('NftTransferWatcher transferProcessor', () => {
  it('1. unindexed token historical Transfer (toAddr=Alice) does not overwrite findOrCreateUser L1 owner Bob or revoke Bob DmIdentity', async () => {
    const h = createHarness({
      initialDmIdentities: {
        10: { relayedWalletAddress: BOB, revoked: false },
      },
      onChainOwners: { 10: BOB },
    })

    const events: TransferEventLike[] = [{ args: [ZERO, ALICE, 10n] }]
    const res = await processTransferEventsBatch(events, h.deps)

    assert.equal(res.anyFailed, false)
    assert.equal(h.users.get(10)?.address, BOB)
    assert.equal(h.updatedAddresses.length, 0)
    // Tentative relayedWalletAddress matching Bob is cleared, not revoked
    assert.equal(h.dmIdentities.get(10)?.revoked, false)
    assert.equal(h.dmIdentities.get(10)?.relayedWalletAddress, null)
  })

  it('2. indexed token (owner Bob) rescanning historical Transfers does not rewind User.address or revoke Bob DmIdentity', async () => {
    const h = createHarness({
      initialUsers: { 20: BOB },
      initialDmIdentities: {
        20: { relayedWalletAddress: BOB, revoked: false },
      },
      onChainOwners: { 20: BOB },
    })

    const events: TransferEventLike[] = [
      { args: [ZERO, ALICE, 20n] },
      { args: [ALICE, CHARLIE, 20n] },
    ]
    const res = await processTransferEventsBatch(events, h.deps)

    assert.equal(res.anyFailed, false)
    assert.deepEqual(h.ownerOfCalls, [20])
    assert.equal(h.users.get(20)?.address, BOB)
    assert.equal(h.updatedAddresses.length, 0)
    assert.equal(h.dmIdentities.get(20)?.revoked, false)
  })

  it('3. multiple same-block Transfers (Alice -> Bob -> Charlie) update User.address to final canonical owner Charlie', async () => {
    const h = createHarness({
      initialUsers: { 30: ALICE },
      onChainOwners: { 30: CHARLIE },
    })

    const events: TransferEventLike[] = [
      { args: [ALICE, BOB, 30n] },
      { args: [BOB, CHARLIE, 30n] },
    ]
    const res = await processTransferEventsBatch(events, h.deps)

    assert.equal(res.anyFailed, false)
    assert.equal(h.users.get(30)?.address, CHARLIE)
    assert.deepEqual(h.updatedAddresses, [{ tokenId: 30, address: CHARLIE }])
    assert.deepEqual(h.prunedTokens, [30])
    assert.equal(h.disconnectedTokens.length, 1)
    assert.equal(h.disconnectedTokens[0].tokenId, 30)
  })

  it('4. round-trip Transfer (Alice -> Bob -> Alice) keeps Alice as owner but still prunes sessions and disconnects WS', async () => {
    const h = createHarness({
      initialUsers: { 40: ALICE },
      onChainOwners: { 40: ALICE },
    })

    const events: TransferEventLike[] = [
      { args: [ALICE, BOB, 40n] },
      { args: [BOB, ALICE, 40n] },
    ]
    const res = await processTransferEventsBatch(events, h.deps)

    assert.equal(res.anyFailed, false)
    assert.equal(h.users.get(40)?.address, ALICE)
    assert.equal(h.updatedAddresses.length, 0)
    assert.deepEqual(h.prunedTokens, [40])
    assert.equal(h.disconnectedTokens.length, 1)
    assert.equal(h.disconnectedTokens[0].tokenId, 40)
  })

  it('5. legitimate Transfer (Alice -> Bob, ownerOf=Bob) updates User.address to Bob and revokes Alice tentative DmIdentity', async () => {
    const h = createHarness({
      initialUsers: { 50: ALICE },
      initialDmIdentities: {
        50: { relayedWalletAddress: ALICE, revoked: false },
      },
      onChainOwners: { 50: BOB },
    })

    const events: TransferEventLike[] = [{ args: [ALICE, BOB, 50n] }]
    const res = await processTransferEventsBatch(events, h.deps)

    assert.equal(res.anyFailed, false)
    assert.equal(h.users.get(50)?.address, BOB)
    assert.equal(h.dmIdentities.get(50)?.revoked, true)
    assert.deepEqual(h.prunedTokens, [50])
    assert.equal(h.disconnectedTokens.length, 1)
  })

  it('6. Redis session prune failure still calls dmWebSocketService.disconnectUser via isolated try/catch', async () => {
    const h = createHarness({
      initialUsers: { 60: ALICE },
      onChainOwners: { 60: BOB },
      failPrune: true,
    })

    const events: TransferEventLike[] = [{ args: [ALICE, BOB, 60n] }]
    const res = await processTransferEventsBatch(events, h.deps)

    assert.equal(res.anyFailed, false)
    assert.equal(h.users.get(60)?.address, BOB)
    assert.equal(h.prunedTokens.length, 0)
    assert.equal(h.disconnectedTokens.length, 1)
    assert.equal(h.disconnectedTokens[0].tokenId, 60)
  })

  it('7. reconcileDmIdentity DB failure sets anyFailed=true (holds checkpoint) and succeeds on retry tick', async () => {
    const h = createHarness({
      initialDmIdentities: {
        70: { relayedWalletAddress: ALICE, revoked: false },
      },
      onChainOwners: { 70: BOB },
      failDmUpdateOnce: true,
    })

    const events: TransferEventLike[] = [{ args: [ALICE, BOB, 70n] }]

    // Tick 1: unindexed token created with Bob, then reconcileDmIdentity throws -> anyFailed=true
    const res1 = await processTransferEventsBatch(events, h.deps)
    assert.equal(res1.anyFailed, true)
    assert.equal(h.users.get(70)?.address, BOB)
    assert.equal(h.dmIdentities.get(70)?.revoked, false)

    // Tick 2 (retry): User.address is already Bob in DB; reconcileDmIdentity is still retried and completes
    const res2 = await processTransferEventsBatch(events, h.deps)
    assert.equal(res2.anyFailed, false)
    assert.equal(h.users.get(70)?.address, BOB)
    assert.equal(h.dmIdentities.get(70)?.revoked, true)
  })

  it('8. self-transfer (Alice -> Alice) does not prune sessions or disconnect WS', async () => {
    const h = createHarness({
      initialUsers: { 80: ALICE },
      onChainOwners: { 80: ALICE },
    })

    const events: TransferEventLike[] = [{ args: [ALICE, ALICE, 80n] }]
    const res = await processTransferEventsBatch(events, h.deps)

    assert.equal(res.anyFailed, false)
    assert.equal(h.users.get(80)?.address, ALICE)
    assert.equal(h.ownerOfCalls.length, 0)
    assert.equal(h.prunedTokens.length, 0)
    assert.equal(h.disconnectedTokens.length, 0)
  })

  it('9. skips OZ v4 "ERC721: invalid token ID" and OZ v5 0x7e273289 reverts, but holds checkpoint on unknown CALL_EXCEPTION or transient RPC error', async () => {
    const h = createHarness({
      initialUsers: { 90: ALICE, 91: ALICE, 92: ALICE, 93: ALICE },
    })

    const depsWithRevert: TransferProcessorDeps = {
      ...h.deps,
      resolveCanonicalOwner: async (tokenId) => {
        if (tokenId === 90) {
          // ethers v6 shape for OZ ^4.8.1 string revert
          const err: any = new Error('call revert exception')
          err.code = 'CALL_EXCEPTION'
          err.reason = 'ERC721: invalid token ID'
          throw err
        }
        if (tokenId === 91) {
          // OZ 5.x custom error selector ERC721NonexistentToken(uint256)
          const err: any = new Error('execution reverted')
          err.code = 'CALL_EXCEPTION'
          err.data = '0x7e273289000000000000000000000000000000000000000000000000000000000000005b'
          throw err
        }
        if (tokenId === 92) {
          const err: any = new Error('execution reverted (unknown reason)')
          err.code = 'CALL_EXCEPTION'
          throw err
        }
        throw new Error('ETIMEDOUT')
      },
    }

    // OZ v4 "ERC721: invalid token ID" -> skipped cleanly, anyFailed=false
    const resOz4 = await processTransferEventsBatch([{ args: [ALICE, BOB, 90n] }], depsWithRevert)
    assert.equal(resOz4.anyFailed, false)
    assert.equal(h.users.get(90)?.address, ALICE)

    // OZ v5 0x7e273289 -> skipped cleanly, anyFailed=false
    const resOz5 = await processTransferEventsBatch([{ args: [ALICE, BOB, 91n] }], depsWithRevert)
    assert.equal(resOz5.anyFailed, false)
    assert.equal(h.users.get(91)?.address, ALICE)

    // Unknown CALL_EXCEPTION -> anyFailed=true (checkpoint held)
    const resUnknown = await processTransferEventsBatch([{ args: [ALICE, BOB, 92n] }], depsWithRevert)
    assert.equal(resUnknown.anyFailed, true)
    assert.equal(h.users.get(92)?.address, ALICE)

    // Transient RPC error -> anyFailed=true (checkpoint held)
    const resTransient = await processTransferEventsBatch([{ args: [ALICE, BOB, 93n] }], depsWithRevert)
    assert.equal(resTransient.anyFailed, true)
    assert.equal(h.users.get(93)?.address, ALICE)
  })

  it('10. historical rescan window before a later settled transfer (Alice -> Bob) uses latest ownerOf and protects Bob User.address and tentative DmIdentity', async () => {
    const h = createHarness({
      initialUsers: { 100: BOB },
      initialDmIdentities: {
        100: { relayedWalletAddress: BOB, revoked: false },
      },
      // Latest on-chain ownerOf(100) is Bob (a later block already settled Alice -> Bob)
      onChainOwners: { 100: BOB },
    })

    // Historical rescan window only sees the earlier transfer to Alice
    const res = await processTransferEventsBatch([{ args: [ZERO, ALICE, 100n] }], h.deps)

    assert.equal(res.anyFailed, false)
    assert.deepEqual(h.ownerOfCalls, [100])
    assert.equal(h.users.get(100)?.address, BOB)
    assert.equal(h.updatedAddresses.length, 0)
    assert.equal(h.dmIdentities.get(100)?.revoked, false)
  })

  it('11. retries reconcileDmIdentity on multi-transfer batch when User.address was already updated to canonical owner', async () => {
    const h = createHarness({
      initialUsers: { 110: ALICE },
      initialDmIdentities: {
        110: { relayedWalletAddress: ALICE, revoked: false },
      },
      onChainOwners: { 110: CHARLIE },
      failDmUpdateOnce: true,
    })

    const events: TransferEventLike[] = [
      { args: [ALICE, BOB, 110n] },
      { args: [BOB, CHARLIE, 110n] },
    ]

    // Tick 1: User.address updates to Charlie, then dmIdentity.update throws -> anyFailed=true
    const res1 = await processTransferEventsBatch(events, h.deps)
    assert.equal(res1.anyFailed, true)
    assert.equal(h.users.get(110)?.address, CHARLIE)
    assert.deepEqual(h.updatedAddresses, [{ tokenId: 110, address: CHARLIE }])
    assert.equal(h.dmIdentities.get(110)?.revoked, false)

    // Tick 2 (retry): User.address is already Charlie so updateUserAddress is skipped,
    // but reconcileDmIdentity still runs and revokes Alice's tentative row.
    const res2 = await processTransferEventsBatch(events, h.deps)
    assert.equal(res2.anyFailed, false)
    assert.equal(h.users.get(110)?.address, CHARLIE)
    assert.deepEqual(h.updatedAddresses, [{ tokenId: 110, address: CHARLIE }])
    assert.equal(h.dmIdentities.get(110)?.revoked, true)
  })
})
