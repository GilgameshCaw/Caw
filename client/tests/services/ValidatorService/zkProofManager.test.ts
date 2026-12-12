import { expect } from 'chai'
import { keccak256 } from 'ethers'
import {
  createZkPreflightRefresher,
  createZkProofManager,
  parseZkBreakevenThreshold,
  zkCacheKey,
  type StagedZkProof,
} from '../../../src/services/ValidatorService/zkProofManager'

const DOMAIN_LOWER = '0x' + 'ab'.repeat(32)
const DOMAIN_MIXED = '0x' + 'Ab'.repeat(32)
const DOMAIN_OTHER = '0x' + 'cd'.repeat(32)

const VKEY_LOWER = '0x' + '12'.repeat(32)
const VKEY_UPPER = '0x' + '12'.repeat(32).toUpperCase()
const VKEY_OTHER = '0x' + '34'.repeat(32)

const SIGNERS = '0x' + '11'.repeat(20)
const SIGNERS_HASH = keccak256(SIGNERS)

function makeProof(overrides: Partial<StagedZkProof & { vkey: string }> = {}): StagedZkProof & { vkey: string } {
  return {
    packedActions: '0x0001aabb',
    packedSigs: '0x0001ccdd',
    signers: SIGNERS,
    proof: '0xdeadbeef',
    domainSeparator: DOMAIN_LOWER,
    vkey: VKEY_LOWER,
    ...overrides,
  }
}

function silentLogger() {
  const errors: string[] = []
  const warns: string[] = []
  return {
    errors,
    warns,
    logger: {
      error: (...args: any[]) => { errors.push(args.map(String).join(' ')) },
      warn: (...args: any[]) => { warns.push(args.map(String).join(' ')) },
    },
  }
}

describe('ValidatorService zkProofManager (ZK-4)', () => {
  it('(1) zkCacheKey avoids concatenation boundary collisions', () => {
    const k1 = zkCacheKey('0xaa', '0xbbcc')
    const k2 = zkCacheKey('0xaabb', '0xcc')
    expect(k1).to.not.equal(k2)
    expect(k1).to.equal(`${keccak256('0xaa')}:${keccak256('0xbbcc')}`)
  })

  it('(2) parseZkBreakevenThreshold falls back to 70 on invalid values and accepts positive integers', () => {
    expect(parseZkBreakevenThreshold(undefined)).to.equal(70)
    expect(parseZkBreakevenThreshold('')).to.equal(70)
    expect(parseZkBreakevenThreshold('   ')).to.equal(70)
    expect(parseZkBreakevenThreshold('abc')).to.equal(70)
    expect(parseZkBreakevenThreshold('NaN')).to.equal(70)
    expect(parseZkBreakevenThreshold('Infinity')).to.equal(70)
    expect(parseZkBreakevenThreshold('0')).to.equal(70)
    expect(parseZkBreakevenThreshold('-5')).to.equal(70)
    expect(parseZkBreakevenThreshold('1.5')).to.equal(70)
    expect(parseZkBreakevenThreshold('50')).to.equal(50)
    expect(parseZkBreakevenThreshold(' 120 ')).to.equal(120)
  })

  it('(3) fail-closed when expectedZkVkey or expectedDomainHash is null', () => {
    const { errors, logger } = silentLogger()
    const mgr = createZkProofManager({ logger })

    // Both null
    expect(mgr.stageZkProof(makeProof())).to.equal(false)
    expect(mgr.size()).to.equal(0)
    expect(errors.some(e => e.includes('CRITICAL'))).to.equal(true)

    // Only domain set -> still fail-closed
    mgr.setPreflightConstants({ expectedDomainHash: DOMAIN_LOWER })
    expect(mgr.stageZkProof(makeProof())).to.equal(false)

    // Only vkey set -> still fail-closed
    const mgr2 = createZkProofManager({ logger })
    mgr2.setPreflightConstants({ expectedZkVkey: VKEY_LOWER })
    expect(mgr2.stageZkProof(makeProof())).to.equal(false)

    // selectProcessActionsCalldata also falls back to sig path when constants are null
    const sel = mgr.selectProcessActionsCalldata({
      isZkEnabled: true,
      actionsCount: 100,
      breakevenThreshold: 70,
      packedActions: '0x0001aabb',
      packedSigs: '0x0001ccdd',
      consume: true,
      encodeZk: () => '0xzk',
      encodeSig: () => '0xsig',
    })
    expect(sel).to.deep.equal({ calldata: '0xsig', isZk: false })
  })

  it('(4) accepts case-insensitive hex vkey/domainSeparator and rejects mismatched vkey, domainSeparator, or signersHash', () => {
    const { logger } = silentLogger()
    const mgr = createZkProofManager({ logger })
    mgr.setPreflightConstants({
      expectedDomainHash: DOMAIN_LOWER,
      expectedZkVkey: VKEY_LOWER,
    })

    // Mixed/upper case accepted + valid signersHash
    expect(
      mgr.stageZkProof(
        makeProof({
          vkey: VKEY_UPPER,
          domainSeparator: DOMAIN_MIXED,
          signersHash: SIGNERS_HASH.toUpperCase(),
        }),
      ),
    ).to.equal(true)
    expect(mgr.size()).to.equal(1)

    // Mismatched vkey rejected
    expect(mgr.stageZkProof(makeProof({ packedActions: '0x0002', vkey: VKEY_OTHER }))).to.equal(false)

    // Mismatched domainSeparator rejected
    expect(mgr.stageZkProof(makeProof({ packedActions: '0x0003', domainSeparator: DOMAIN_OTHER }))).to.equal(false)

    // Mismatched signersHash rejected
    expect(
      mgr.stageZkProof(
        makeProof({
          packedActions: '0x0004',
          signersHash: '0x' + 'ff'.repeat(32),
        }),
      ),
    ).to.equal(false)
    expect(mgr.size()).to.equal(1)
  })

  it('(5) auto-evicts expired proofs on TTL and falls back to sig path', () => {
    let clock = 1_000_000
    const { logger } = silentLogger()
    const mgr = createZkProofManager({ ttlMs: 5_000, now: () => clock, logger })
    mgr.setPreflightConstants({ expectedDomainHash: DOMAIN_LOWER, expectedZkVkey: VKEY_LOWER })

    const p = makeProof()
    expect(mgr.stageZkProof(p)).to.equal(true)
    expect(mgr.peekZkProof(p.packedActions, p.packedSigs)).to.not.equal(null)

    // Advance clock past TTL
    clock += 5_001
    expect(mgr.peekZkProof(p.packedActions, p.packedSigs)).to.equal(null)

    const sel = mgr.selectProcessActionsCalldata({
      isZkEnabled: true,
      actionsCount: 100,
      breakevenThreshold: 70,
      packedActions: p.packedActions,
      packedSigs: p.packedSigs,
      consume: true,
      encodeZk: () => '0xzk',
      encodeSig: () => '0xsig',
    })
    expect(sel).to.deep.equal({ calldata: '0xsig', isZk: false })
  })

  it('(6) evicts oldest entry (FIFO) when maxEntries is exceeded', () => {
    const { logger } = silentLogger()
    const mgr = createZkProofManager({ maxEntries: 2, logger })
    mgr.setPreflightConstants({ expectedDomainHash: DOMAIN_LOWER, expectedZkVkey: VKEY_LOWER })

    const p1 = makeProof({ packedActions: '0x01' })
    const p2 = makeProof({ packedActions: '0x02' })
    const p3 = makeProof({ packedActions: '0x03' })

    expect(mgr.stageZkProof(p1)).to.equal(true)
    expect(mgr.stageZkProof(p2)).to.equal(true)
    expect(mgr.size()).to.equal(2)

    // Adding p3 evicts p1
    expect(mgr.stageZkProof(p3)).to.equal(true)
    expect(mgr.size()).to.equal(2)
    expect(mgr.peekZkProof(p1.packedActions, p1.packedSigs)).to.equal(null)
    expect(mgr.peekZkProof(p2.packedActions, p2.packedSigs)).to.not.equal(null)
    expect(mgr.peekZkProof(p3.packedActions, p3.packedSigs)).to.not.equal(null)
  })

  it('(7) falls back safely to sig path on unstaged batch (e.g. prover failure) and uses ZK path for subsequent valid batch', () => {
    const { logger } = silentLogger()
    const mgr = createZkProofManager({ logger })
    mgr.setPreflightConstants({ expectedDomainHash: DOMAIN_LOWER, expectedZkVkey: VKEY_LOWER })

    // Unstaged batch (prover failed on high-s signature) -> sig fallback without throwing
    const selFailed = mgr.selectProcessActionsCalldata({
      isZkEnabled: true,
      actionsCount: 80,
      breakevenThreshold: 70,
      packedActions: '0xdead01',
      packedSigs: '0xdead02',
      consume: true,
      encodeZk: () => '0xzk',
      encodeSig: () => '0xsig-fallback',
    })
    expect(selFailed).to.deep.equal({ calldata: '0xsig-fallback', isZk: false })

    // Subsequent valid batch staged -> ZK path succeeds
    const valid = makeProof({ packedActions: '0xbeef01', packedSigs: '0xbeef02' })
    expect(mgr.stageZkProof(valid)).to.equal(true)

    const selOk = mgr.selectProcessActionsCalldata({
      isZkEnabled: true,
      actionsCount: 80,
      breakevenThreshold: 70,
      packedActions: valid.packedActions,
      packedSigs: valid.packedSigs,
      consume: true,
      encodeZk: (s) => `0xzk:${s.proof}`,
      encodeSig: () => '0xsig-fallback',
    })
    expect(selOk).to.deep.equal({ calldata: '0xzk:0xdeadbeef', isZk: true })
    // Consumed -> cache now empty
    expect(mgr.size()).to.equal(0)
  })

  it('(e) preflight refresher skips during cooldown, retries after cooldown, and restores ZK path on RPC recovery', async () => {
    let clock = 1_000_000
    let rpcUp = false
    let refreshCalls = 0
    const { logger } = silentLogger()
    const mgr = createZkProofManager({ now: () => clock, logger })

    const refresher = createZkPreflightRefresher<{ id: string }>({
      isReady: () => mgr.hasPreflightConstants(),
      cooldownMs: 60_000,
      now: () => clock,
      refresh: async () => {
        refreshCalls++
        if (!rpcUp) {
          throw new Error('RPC unavailable')
        }
        mgr.setPreflightConstants({
          expectedDomainHash: DOMAIN_LOWER,
          expectedZkVkey: VKEY_LOWER,
        })
      },
    })

    // Initial startup RPC failure -> fail-closed
    try {
      await refresher.maybeRefresh({ id: 'p1' })
    } catch {
      // expected
    }
    expect(refreshCalls).to.equal(1)
    expect(mgr.hasPreflightConstants()).to.equal(false)
    expect(mgr.stageZkProof(makeProof())).to.equal(false)

    // Within cooldown -> skipped even if RPC comes back
    rpcUp = true
    clock += 30_000
    await refresher.maybeRefresh({ id: 'p1' })
    expect(refreshCalls).to.equal(1)
    expect(mgr.hasPreflightConstants()).to.equal(false)

    // After cooldown -> retries and succeeds
    clock += 30_000
    await refresher.maybeRefresh({ id: 'p1' })
    expect(refreshCalls).to.equal(2)
    expect(mgr.hasPreflightConstants()).to.equal(true)
    expect(mgr.getPreflightConstants()).to.deep.equal({
      expectedDomainHash: DOMAIN_LOWER,
      expectedZkVkey: VKEY_LOWER,
    })

    // Once ready -> further maybeRefresh calls are no-ops
    clock += 120_000
    await refresher.maybeRefresh({ id: 'p1' })
    expect(refreshCalls).to.equal(2)

    // ZK path now works end-to-end
    const p = makeProof()
    expect(mgr.stageZkProof(p)).to.equal(true)
    const sel = mgr.selectProcessActionsCalldata({
      isZkEnabled: true,
      actionsCount: 80,
      breakevenThreshold: 70,
      packedActions: p.packedActions,
      packedSigs: p.packedSigs,
      consume: true,
      encodeZk: (s) => `0xzk:${s.proof}`,
      encodeSig: () => '0xsig',
    })
    expect(sel).to.deep.equal({ calldata: '0xzk:0xdeadbeef', isZk: true })
  })

  it('(f) re-staging the same cache key refreshes its TTL', () => {
    let clock = 1_000_000
    const { logger } = silentLogger()
    const mgr = createZkProofManager({ ttlMs: 10_000, now: () => clock, logger })
    mgr.setPreflightConstants({ expectedDomainHash: DOMAIN_LOWER, expectedZkVkey: VKEY_LOWER })

    const p = makeProof()
    expect(mgr.stageZkProof(p)).to.equal(true)

    // Advance 7s and re-stage same key -> new expiry at t=17s
    clock += 7_000
    expect(mgr.stageZkProof(makeProof({ proof: '0xfeedface' }))).to.equal(true)

    // Advance 5s (total 12s > original 10s TTL, but < refreshed 17s TTL)
    clock += 5_000
    const peeked = mgr.peekZkProof(p.packedActions, p.packedSigs)
    expect(peeked).to.not.equal(null)
    expect(peeked!.proof).to.equal('0xfeedface')

    // Advance 6s (total 18s > refreshed 17s TTL) -> expired
    clock += 6_000
    expect(mgr.peekZkProof(p.packedActions, p.packedSigs)).to.equal(null)
  })

  it('(g) malformed signers or non-string signersHash fails closed (returns false, never throws)', () => {
    const { logger, warns } = silentLogger()
    const mgr = createZkProofManager({ logger })
    mgr.setPreflightConstants({ expectedDomainHash: DOMAIN_LOWER, expectedZkVkey: VKEY_LOWER })

    const invalidArraySigners = makeProof({
      signers: ['not-an-address'] as any,
      signersHash: '0x' + '11'.repeat(32),
    })
    expect(() => mgr.stageZkProof(invalidArraySigners)).to.not.throw()
    expect(mgr.stageZkProof(invalidArraySigners)).to.equal(false)

    const invalidHexSigners = makeProof({
      signers: 'not-valid-hex',
      signersHash: '0x' + '11'.repeat(32),
    })
    expect(mgr.stageZkProof(invalidHexSigners)).to.equal(false)

    const invalidSignersHashType = makeProof({
      signersHash: 12345 as any,
    })
    expect(mgr.stageZkProof(invalidSignersHashType)).to.equal(false)

    expect(mgr.size()).to.equal(0)
    expect(warns.length).to.be.greaterThan(0)
  })

  it('(h) maxEntries: 0 acts as a zero-capacity cache and never stores entries', () => {
    const { logger } = silentLogger()
    const mgr = createZkProofManager({ maxEntries: 0, logger })
    mgr.setPreflightConstants({ expectedDomainHash: DOMAIN_LOWER, expectedZkVkey: VKEY_LOWER })

    const p = makeProof()
    expect(mgr.stageZkProof(p)).to.equal(false)
    expect(mgr.size()).to.equal(0)
    expect(mgr.peekZkProof(p.packedActions, p.packedSigs)).to.equal(null)
    expect(mgr.consumeZkProof(p.packedActions, p.packedSigs)).to.equal(null)
  })
})
