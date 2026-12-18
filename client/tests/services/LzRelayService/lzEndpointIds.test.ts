import { expect } from 'chai'
import { LZ_EID_BY_CHAIN_ID, resolveRelayEids } from '../../../src/services/LzRelayService/lzEndpointIds'
import { lzEids } from '../../../src/abi/deployments'

describe('LzRelayService endpoint IDs', () => {
  it('keeps the testnet defaults (Sepolia -> Base Sepolia)', () => {
    expect(resolveRelayEids({ l1ChainId: 11155111, l2ChainId: 84532 })).to.deep.equal({ srcEid: 40161, dstEid: 40245 })
  })

  it('follows a mainnet config instead of staying on the testnet EIDs', () => {
    // Before: SRC_EID/DST_EID were constants, so this config still filtered on 40161/40245.
    expect(resolveRelayEids({ l1ChainId: 1, l2ChainId: 8453 })).to.deep.equal({ srcEid: 30101, dstEid: 30184 })
  })

  it('lets an explicit srcEid/dstEid override the table', () => {
    expect(resolveRelayEids({ l1ChainId: 31337, l2ChainId: 31338, srcEid: 1, dstEid: 2 })).to.deep.equal({ srcEid: 1, dstEid: 2 })
  })

  it('refuses a chain it does not know rather than guessing', () => {
    expect(() => resolveRelayEids({ l1ChainId: 31337, l2ChainId: 84532 })).to.throw(/l1ChainId 31337/)
    expect(() => resolveRelayEids({ l1ChainId: 1, l2ChainId: 31338 })).to.throw(/l2ChainId 31338/)
  })

  it('agrees with abi/deployments.ts lzEids for testnet and mainnet', () => {
    expect(LZ_EID_BY_CHAIN_ID[11155111]).to.equal(lzEids.testnet.L1)
    expect(LZ_EID_BY_CHAIN_ID[84532]).to.equal(lzEids.testnet.L2)
    expect(LZ_EID_BY_CHAIN_ID[421614]).to.equal(lzEids.testnet.L2b)
    expect(LZ_EID_BY_CHAIN_ID[1]).to.equal(lzEids.mainnet.L1)
    expect(LZ_EID_BY_CHAIN_ID[8453]).to.equal(lzEids.mainnet.L2)
    expect(LZ_EID_BY_CHAIN_ID[42161]).to.equal(lzEids.mainnet.L2b)
  })
})
