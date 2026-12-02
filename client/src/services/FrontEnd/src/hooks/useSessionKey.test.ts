import { describe, it, expect } from 'vitest'
import { classifySessionMessageCapability } from './useSessionKey'

const BINDING = {
  chainId: 84532,
  ledger: '0x0000000000000000000000000000000000001234',
}

const DOMAIN_OK = {
  status: 'success' as const,
  result: ('0x' + 'ab'.repeat(32)) as `0x${string}`,
}

function makeWalkableError(innerName: string): Error {
  const inner = Object.assign(new Error(innerName), { name: innerName })
  const outer = new Error(`wrapped ${innerName}`) as Error & {
    walk?: (fn: (e: unknown) => boolean) => unknown
  }
  outer.walk = (fn) => (fn(inner) ? inner : null)
  return outer
}

describe('classifySessionMessageCapability', () => {
  it('returns bound when SESSION_MESSAGE_VERSION is 2n and eip712DomainHash succeeds', () => {
    const res = classifySessionMessageCapability(
      { status: 'success', result: 2n },
      DOMAIN_OK,
      BINDING,
    )
    expect(res).toEqual({ kind: 'bound', binding: BINDING })
  })

  it('returns legacy when SESSION_MESSAGE_VERSION is 1n and eip712DomainHash succeeds', () => {
    const res = classifySessionMessageCapability(
      { status: 'success', result: 1n },
      DOMAIN_OK,
      BINDING,
    )
    expect(res).toEqual({ kind: 'legacy' })
  })

  it('returns legacy when version call fails with ContractFunctionZeroDataError and domainHash succeeds', () => {
    const res = classifySessionMessageCapability(
      { status: 'failure', error: makeWalkableError('ContractFunctionZeroDataError') },
      DOMAIN_OK,
      BINDING,
    )
    expect(res).toEqual({ kind: 'legacy' })
  })

  it('returns legacy when version call fails with ContractFunctionRevertedError and domainHash succeeds', () => {
    const res = classifySessionMessageCapability(
      { status: 'failure', error: makeWalkableError('ContractFunctionRevertedError') },
      DOMAIN_OK,
      BINDING,
    )
    expect(res).toEqual({ kind: 'legacy' })
  })

  it('throws on unsupported version 0n instead of falling back to legacy', () => {
    expect(() =>
      classifySessionMessageCapability({ status: 'success', result: 0n }, DOMAIN_OK, BINDING),
    ).toThrow(/Unsupported ledger SESSION_MESSAGE_VERSION: 0/)
  })

  it('throws on unsupported future version 3n instead of falling back to legacy', () => {
    expect(() =>
      classifySessionMessageCapability({ status: 'success', result: 3n }, DOMAIN_OK, BINDING),
    ).toThrow(/Unsupported ledger SESSION_MESSAGE_VERSION: 3/)
  })

  it('throws when eip712DomainHash fails even if version call succeeded', () => {
    const domainErr = new Error('domain hash failed')
    expect(() =>
      classifySessionMessageCapability(
        { status: 'success', result: 2n },
        { status: 'failure', error: domainErr },
        BINDING,
      ),
    ).toThrow('domain hash failed')
  })

  it('throws when both version and eip712DomainHash fail', () => {
    const domainErr = new Error('both failed')
    expect(() =>
      classifySessionMessageCapability(
        { status: 'failure', error: makeWalkableError('ContractFunctionZeroDataError') },
        { status: 'failure', error: domainErr },
        BINDING,
      ),
    ).toThrow('both failed')
  })

  it('throws when version call fails with a non-missing-getter error', () => {
    const rpcErr = new Error('RPC internal error')
    expect(() =>
      classifySessionMessageCapability(
        { status: 'failure', error: rpcErr },
        DOMAIN_OK,
        BINDING,
      ),
    ).toThrow('RPC internal error')
  })
})
