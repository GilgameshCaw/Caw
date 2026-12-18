import { expect } from 'chai'
import { Interface, hexlify, concat } from 'ethers'
import {
  resolveRejectedActions,
  parseSigGroupSizes,
  isAuthStageReason,
  isCawonceUsedReason,
  type Rejection,
} from '../../../src/services/RawEventsGatherer/rejectedActions'

const errs = new Interface([
  'error CawonceUsed()',
  'error InvalidSig()',
  'error BatchSigInvalid()',
  'error InsufficientBalance()',
])
const CAWONCE_USED = errs.getError('CawonceUsed')!.selector
const INVALID_SIG = errs.getError('InvalidSig')!.selector
const OTHER = errs.getError('InsufficientBalance')!.selector

const act = (senderId: number, cawonce: number) => ({ senderId, cawonce })
const rej = (senderId: number, cawonce: number, reason: string): Rejection => ({ senderId, cawonce, reason })
const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b)

async function resolve(
  actions: { senderId: number; cawonce: number }[],
  groupSizes: number[] | null,
  rejections: Rejection[],
  auth: Record<number, boolean> = {},
) {
  const asked: number[] = []
  const res = await resolveRejectedActions({
    actions, groupSizes, rejections,
    passesAuth: async g => { asked.push(g); if (!(g in auth)) throw new Error(`unexpected auth check for group ${g}`); return auth[g] },
  })
  return { res, asked }
}

describe('resolveRejectedActions', () => {
  it('matches by pair when every pair in the batch is unique', async () => {
    const { res, asked } = await resolve(
      [act(1, 0), act(2, 0), act(3, 0)], [1, 1, 1], [rej(2, 0, OTHER)],
    )
    expect(res.kind).to.equal('ok')
    expect(sorted((res as any).rejected)).to.deep.equal([1])
    expect(asked).to.deep.equal([])
  })

  it('keeps the applied copy when an earlier copy of the same pair failed authentication', async () => {
    const { res } = await resolve(
      [act(7, 10), act(7, 10)], [1, 1], [rej(7, 10, INVALID_SIG)], { 0: false },
    )
    expect(sorted((res as any).rejected)).to.deep.equal([0])
  })

  it('keeps the applied copy when a later copy of the same pair failed authentication', async () => {
    const { res } = await resolve(
      [act(7, 10), act(7, 10)], [1, 1], [rej(7, 10, INVALID_SIG)], { 0: true, 1: false },
    )
    expect(sorted((res as any).rejected)).to.deep.equal([1])
  })

  it('a copy that failed after authentication (not CawonceUsed) is the rejected one', async () => {
    const { res } = await resolve(
      [act(7, 10), act(7, 10)], [1, 1], [rej(7, 10, OTHER)], { 0: true, 1: true },
    )
    expect(sorted((res as any).rejected)).to.deep.equal([0])
  })

  it('a later copy rejected with CawonceUsed follows the applied one', async () => {
    const { res } = await resolve(
      [act(7, 10), act(7, 10)], [1, 1], [rej(7, 10, CAWONCE_USED)], { 0: true },
    )
    expect(sorted((res as any).rejected)).to.deep.equal([1])
  })

  it('every copy is rejected when the pair was used before this tx', async () => {
    const { res } = await resolve(
      [act(7, 10), act(7, 10)], [1, 1],
      [rej(7, 10, CAWONCE_USED), rej(7, 10, CAWONCE_USED)], { 0: true, 1: true },
    )
    expect(sorted((res as any).rejected)).to.deep.equal([0, 1])
  })

  it('places a failed multi-action group by position, not by pair', async () => {
    // Group 0 = [5:10, 5:11] fails; group 1 = [9:0]; group 2 = [5:10] applies.
    const { res } = await resolve(
      [act(5, 10), act(5, 11), act(9, 0), act(5, 10)], [2, 1, 1],
      [rej(5, 10, OTHER), rej(5, 11, OTHER)], { 0: true, 2: true },
    )
    expect(sorted((res as any).rejected)).to.deep.equal([0, 1])
  })

  it('reports unresolved when the logs cannot come from this batch', async () => {
    const { res } = await resolve(
      [act(7, 10), act(7, 10)], [1, 1], [rej(8, 1, OTHER)],
    )
    expect(res.kind).to.equal('unresolved')
  })

  it('propagates an auth-check failure so the caller can retry', async () => {
    let threw = false
    try {
      await resolveRejectedActions({
        actions: [act(7, 10), act(7, 10)], groupSizes: [1, 1],
        rejections: [rej(7, 10, INVALID_SIG)],
        passesAuth: async () => { throw new Error('rpc down') },
      })
    } catch { threw = true }
    expect(threw).to.equal(true)
  })
})

describe('parseSigGroupSizes / reason helpers', () => {
  it('reads group sizes from packed sigs', () => {
    const entry = (n: number) => concat([new Uint8Array([n >> 8, n & 0xff]), new Uint8Array(65)])
    const sigs = hexlify(concat([new Uint8Array([0, 2]), entry(3), entry(1)]))
    expect(parseSigGroupSizes(sigs)).to.deep.equal([3, 1])
    expect(parseSigGroupSizes('0x0002')).to.equal(null)
  })

  it('classifies revert reasons', () => {
    expect(isAuthStageReason(INVALID_SIG)).to.equal(true)
    expect(isAuthStageReason(errs.getError('BatchSigInvalid')!.selector)).to.equal(true)
    expect(isAuthStageReason(OTHER)).to.equal(false)
    expect(isCawonceUsedReason(CAWONCE_USED)).to.equal(true)
    const sessionExpired = new Interface(['function Error(string)']).encodeFunctionData('Error', ['Session expired'])
    expect(isAuthStageReason(sessionExpired)).to.equal(true)
  })
})
