import { describe, it } from 'mocha'
import { expect } from 'chai'
import {
  AbiCoder,
  Transaction,
  Wallet,
  encodeRlp,
  id as ethersId,
  keccak256,
  toBeHex,
  toQuantity,
} from 'ethers'

import {
  LZ_BUNDLE_SELECTOR,
  SponsorService,
  isSponsorError,
  quoteBootstrapLzFee,
  type BootstrapLzQuoteReader,
  type BootstrapParams,
} from '../../../src/services/SponsorService'

const RECIPIENT = '0x1111111111111111111111111111111111111111'
const MAINNET_EID = 40161
const L2_EID = 40245
const MAX_LZ_FEE = 50_000_000_000_000_000n // 0.05 ETH

function decodeBundlePayload(payloadWithSelector: string) {
  expect(payloadWithSelector.slice(0, 10)).to.equal(LZ_BUNDLE_SELECTOR)
  return AbiCoder.defaultAbiCoder().decode(
    ['uint32', 'uint32', 'uint256', 'string', 'address', 'uint64', 'uint256', 'uint64', 'uint32[]', 'address[]', 'uint64[]'],
    '0x' + payloadWithSelector.slice(10),
  )
}

describe('SponsorService quoteBootstrapLzFee', () => {
  it('returns paddedFee=0n without calling lzQuote when lzDestId === mainnetLzId (bypassLZ)', async () => {
    let pendingCalled = false
    let lzQuoteCalled = false
    const reader: BootstrapLzQuoteReader = {
      mainnetLzId: async () => BigInt(MAINNET_EID),
      pendingTransferUpdates: async () => {
        pendingCalled = true
        return [[], [], []]
      },
      lzQuote: async () => {
        lzQuoteCalled = true
        throw new Error('NoPeer')
      },
    }

    const res = await quoteBootstrapLzFee(
      reader,
      {
        networkId: 1,
        lzDestId: MAINNET_EID,
        recipient: RECIPIENT,
        username: 'alice',
        depositAmountCAW: 1000n,
      },
      MAX_LZ_FEE,
    )

    expect(res).to.deep.equal({
      ok: true,
      paddedFee: 0n,
      nativeFee: 0n,
      bypassed: true,
      n: 0n,
    })
    expect(pendingCalled).to.equal(false)
    expect(lzQuoteCalled).to.equal(false)
  })

  it('does not bypass when lzDestId === 0 on a non-zero mainnetLzId deployment (returns LZ_QUOTE_FAILED on NoPeer)', async () => {
    let lzQuoteCalled = false
    const reader: BootstrapLzQuoteReader = {
      mainnetLzId: async () => BigInt(MAINNET_EID),
      pendingTransferUpdates: async () => [[0n], [RECIPIENT], [1n]],
      lzQuote: async () => {
        lzQuoteCalled = true
        throw new Error('NoPeer(0)')
      },
    }

    const res = await quoteBootstrapLzFee(
      reader,
      {
        networkId: 1,
        lzDestId: 0,
        recipient: RECIPIENT,
        username: 'alice',
        depositAmountCAW: 1000n,
      },
      MAX_LZ_FEE,
    )

    expect(lzQuoteCalled).to.equal(true)
    expect(res.ok).to.equal(false)
    if (!res.ok) {
      expect(res.error).to.equal('LZ_QUOTE_FAILED')
      expect(res.detail).to.include('NoPeer(0)')
    }
  })

  it('passes n=1n and real username in bundlePayload on empty-queue cross-chain mint and pads +20%', async () => {
    const longUsername = 'a'.repeat(255)
    let capturedArgs: {
      cawNetworkId: number
      selector: string
      n: bigint
      payload: string
      lzDestId: number
      payInLzToken: boolean
    } | null = null

    const reader: BootstrapLzQuoteReader = {
      mainnetLzId: async () => BigInt(MAINNET_EID),
      pendingTransferUpdates: async (destId, newOwner, newTokenId) => {
        expect(destId).to.equal(L2_EID)
        expect(newOwner).to.equal(RECIPIENT)
        expect(newTokenId).to.equal(0)
        return [[0n], [RECIPIENT], [12345n]]
      },
      lzQuote: async (cawNetworkId, selector, n, payload, lzDestId, payInLzToken) => {
        capturedArgs = { cawNetworkId, selector, n, payload, lzDestId, payInLzToken }
        return { nativeFee: 1_000_000_000_000_000n } // 0.001 ETH
      },
    }

    const res = await quoteBootstrapLzFee(
      reader,
      {
        networkId: 7,
        lzDestId: L2_EID,
        recipient: RECIPIENT,
        username: longUsername,
        depositAmountCAW: 5_000_000n,
      },
      MAX_LZ_FEE,
    )

    expect(res).to.deep.equal({
      ok: true,
      nativeFee: 1_000_000_000_000_000n,
      paddedFee: 1_200_000_000_000_000n,
      bypassed: false,
      n: 1n,
    })
    expect(capturedArgs).to.not.equal(null)
    expect(capturedArgs!.cawNetworkId).to.equal(7)
    expect(capturedArgs!.selector).to.equal(LZ_BUNDLE_SELECTOR)
    expect(capturedArgs!.n).to.equal(1n)
    expect(capturedArgs!.lzDestId).to.equal(L2_EID)
    expect(capturedArgs!.payInLzToken).to.equal(false)

    const decoded = decodeBundlePayload(capturedArgs!.payload)
    expect(Number(decoded[0])).to.equal(7)
    expect(decoded[2]).to.equal(5_000_000n)
    expect(decoded[3]).to.equal(longUsername)
    expect(decoded[8].map(Number)).to.deep.equal([0])
    expect(decoded[9]).to.deep.equal([RECIPIENT])
    expect(decoded[10].map(Number)).to.deep.equal([12345])
  })

  it('forwards full pending transfer queue arrays (10 pending -> n=11, 50 pending -> n=51) to lzQuote', async () => {
    for (const pendingCount of [10, 50]) {
      const totalCount = pendingCount + 1
      const tids = Array.from({ length: totalCount }, (_, i) => BigInt(i < pendingCount ? 100 + i : 0))
      const owners = Array.from({ length: totalCount }, (_, i) =>
        i < pendingCount
          ? `0x${(i + 1).toString(16).padStart(40, '0')}`
          : RECIPIENT,
      )
      const stamps = Array.from({ length: totalCount }, (_, i) => BigInt(500 + i))

      let capturedN = 0n
      let capturedPayload = ''
      const reader: BootstrapLzQuoteReader = {
        mainnetLzId: async () => BigInt(MAINNET_EID),
        pendingTransferUpdates: async () => [tids, owners, stamps],
        lzQuote: async (_nid, _sel, n, payload) => {
          capturedN = n
          capturedPayload = payload
          return { nativeFee: 2_000_000_000_000_000n }
        },
      }

      const longUsername = 'a'.repeat(255)
      const res = await quoteBootstrapLzFee(
        reader,
        {
          networkId: 1,
          lzDestId: L2_EID,
          recipient: RECIPIENT,
          username: longUsername,
          depositAmountCAW: 100n,
        },
        MAX_LZ_FEE,
      )

      expect(res.ok).to.equal(true)
      if (res.ok) {
        expect(res.n).to.equal(BigInt(totalCount))
        expect(res.paddedFee).to.equal(2_400_000_000_000_000n)
      }
      expect(capturedN).to.equal(BigInt(totalCount))

      const decoded = decodeBundlePayload(capturedPayload)
      expect(decoded[3]).to.equal(longUsername)
      expect(decoded[8].length).to.equal(totalCount)
      expect(decoded[9].length).to.equal(totalCount)
      expect(decoded[10].length).to.equal(totalCount)
      expect(decoded[9][totalCount - 1]).to.equal(RECIPIENT)
    }
  })

  it('returns LZ_FEE_TOO_LARGE when paddedFee exceeds maxLzFeeWei', async () => {
    const reader: BootstrapLzQuoteReader = {
      mainnetLzId: async () => BigInt(MAINNET_EID),
      pendingTransferUpdates: async () => [[0n], [RECIPIENT], [1n]],
      lzQuote: async () => ({ nativeFee: MAX_LZ_FEE }), // padded = 1.2x > MAX_LZ_FEE
    }

    const res = await quoteBootstrapLzFee(
      reader,
      {
        networkId: 1,
        lzDestId: L2_EID,
        recipient: RECIPIENT,
        username: 'alice',
        depositAmountCAW: 100n,
      },
      MAX_LZ_FEE,
    )

    expect(res.ok).to.equal(false)
    if (!res.ok) {
      expect(res.error).to.equal('LZ_FEE_TOO_LARGE')
    }
  })

  it('returns LZ_QUOTE_FAILED when RPC call throws', async () => {
    const reader: BootstrapLzQuoteReader = {
      mainnetLzId: async () => BigInt(MAINNET_EID),
      pendingTransferUpdates: async () => [[0n], [RECIPIENT], [1n]],
      lzQuote: async () => {
        throw new Error('RPC timeout')
      },
    }

    const res = await quoteBootstrapLzFee(
      reader,
      {
        networkId: 1,
        lzDestId: L2_EID,
        recipient: RECIPIENT,
        username: 'alice',
        depositAmountCAW: 100n,
      },
      MAX_LZ_FEE,
    )

    expect(res.ok).to.equal(false)
    if (!res.ok) {
      expect(res.error).to.equal('LZ_QUOTE_FAILED')
      expect(res.detail).to.include('RPC timeout')
    }
  })

  it('sponsorBootstrap integration: forwards pending queue (n=3) + real username to lzQuote and sets tx.value = paddedFee + networkFees (and networkFees only on bypassLZ)', async () => {
    const CHAIN_ID = 11155111
    const sponsorPrivKey = '0x' + '11'.repeat(32)
    const userWallet = new Wallet('0x' + '22'.repeat(32))
    const smartEoaAddr = '0x3333333333333333333333333333333333333333'
    const minterAddr = '0x4444444444444444444444444444444444444444'
    const profileAddr = '0x5555555555555555555555555555555555555555'
    const nmAddr = '0x6666666666666666666666666666666666666666'
    const feeAddr = '0x7777777777777777777777777777777777777777'

    // Build valid EIP-7702 authorization signature for userWallet
    const rlpAuth = encodeRlp([toQuantity(CHAIN_ID), smartEoaAddr, '0x'])
    const authDigest = keccak256('0x05' + rlpAuth.slice(2))
    const authSig = userWallet.signingKey.sign(authDigest)

    const coder = AbiCoder.defaultAbiCoder()
    const sel = (sig: string) => ethersId(sig).slice(0, 10)
    const SEL_ID_BY_USERNAME = sel('idByUsername(string)')
    const SEL_MAINNET_LZ_ID = sel('mainnetLzId()')
    const SEL_PENDING_UPDATES = sel('pendingTransferUpdates(uint32,address,uint32)')
    const SEL_LZ_QUOTE = sel('lzQuote(uint32,bytes4,uint256,bytes,uint32,bool)')
    const SEL_NETWORK_MANAGER = sel('networkManager()')
    const SEL_MINT_FEE = sel('getMintFeeAndAddress(uint32)')
    const SEL_DEPOSIT_FEE = sel('getDepositFeeAndAddress(uint32)')
    const SEL_AUTH_FEE = sel('getAuthFeeAndAddress(uint32)')

    const NATIVE_FEE = 1_000_000_000_000_000n // 0.001 ETH -> paddedFee = 0.0012 ETH
    const PADDED_FEE = (NATIVE_FEE * 120n) / 100n
    const MINT_FEE = 100_000_000_000_000n
    const DEPOSIT_FEE = 200_000_000_000_000n
    const AUTH_FEE = 300_000_000_000_000n
    const NETWORK_FEES = (MINT_FEE + DEPOSIT_FEE + AUTH_FEE) * 2n // payFee doubles each fee

    let lzQuoteCalls = 0
    let capturedLzQuote: { n: bigint; payload: string; lzDestId: number } | null = null
    const broadcastedValues: bigint[] = []

    const mockProvider: any = {
      async getBalance() { return 1_000_000_000_000_000_000n }, // 1 ETH
      async getNetwork() { return { chainId: BigInt(CHAIN_ID), name: 'sepolia' } },
      async _detectNetwork() { return { chainId: BigInt(CHAIN_ID), name: 'sepolia' } },
      async getTransactionCount() { return 0 },
      async getFeeData() {
        return {
          gasPrice: 10_000_000_000n,
          maxFeePerGas: 20_000_000_000n,
          maxPriorityFeePerGas: 1_500_000_000n,
        }
      },
      async estimateGas() { return 300_000n },
      async call(tx: { data?: string }) {
        const data = tx?.data ?? ''
        const fnSel = data.slice(0, 10)
        if (fnSel === SEL_ID_BY_USERNAME) return coder.encode(['uint32'], [0])
        if (fnSel === SEL_MAINNET_LZ_ID) return coder.encode(['uint32'], [MAINNET_EID])
        if (fnSel === SEL_PENDING_UPDATES) {
          return coder.encode(
            ['uint32[]', 'address[]', 'uint64[]'],
            [
              [101, 102, 0],
              [
                '0x0000000000000000000000000000000000000101',
                '0x0000000000000000000000000000000000000102',
                userWallet.address,
              ],
              [10, 11, 12],
            ],
          )
        }
        if (fnSel === SEL_LZ_QUOTE) {
          lzQuoteCalls++
          const decoded = coder.decode(
            ['uint32', 'bytes4', 'uint256', 'bytes', 'uint32', 'bool'],
            '0x' + data.slice(10),
          )
          capturedLzQuote = {
            n: decoded[2],
            payload: decoded[3],
            lzDestId: Number(decoded[4]),
          }
          return coder.encode(['uint256', 'uint256'], [NATIVE_FEE, 0n])
        }
        if (fnSel === SEL_NETWORK_MANAGER) return coder.encode(['address'], [nmAddr])
        if (fnSel === SEL_MINT_FEE) return coder.encode(['uint256', 'address'], [MINT_FEE, feeAddr])
        if (fnSel === SEL_DEPOSIT_FEE) return coder.encode(['uint256', 'address'], [DEPOSIT_FEE, feeAddr])
        if (fnSel === SEL_AUTH_FEE) return coder.encode(['uint256', 'address'], [AUTH_FEE, feeAddr])
        return '0x' + '00'.repeat(32)
      },
      async broadcastTransaction(signedTx: string) {
        const parsed = Transaction.from(signedTx)
        broadcastedValues.push(parsed.value)
        const hash = '0x' + 'ab'.repeat(32)
        return { hash, wait: async () => ({ status: 1, hash }) }
      },
      async send(method: string) {
        if (method === 'eth_chainId') return toBeHex(CHAIN_ID)
        return '0x'
      },
      on: () => {},
      off: () => {},
      removeAllListeners: () => {},
      destroy: () => {},
    }

    const svc = new SponsorService({
      l1ProviderUrl: 'http://localhost:8545',
      l1ChainId: CHAIN_ID,
      sponsorPrivateKey: sponsorPrivKey,
      minterAddress: minterAddr,
      cawProfileAddress: profileAddr,
      smartEoaAddress: smartEoaAddr,
      minDepositCAW: 1_000_000n * 10n ** 18n,
      maxLzFeeWei: MAX_LZ_FEE,
    })
    ;(svc as any).provider = mockProvider
    ;(svc as any).wallet = new Wallet(sponsorPrivKey, mockProvider)
    ;(svc as any).resolvedChainId = CHAIN_ID

    const makeParams = (lzDestId: number): BootstrapParams => ({
      passkeyPubkeyX: ('0x' + 'aa'.repeat(32)) as `0x${string}`,
      passkeyPubkeyY: ('0x' + 'bb'.repeat(32)) as `0x${string}`,
      ecdsaFallbackAddr: userWallet.address as `0x${string}`,
      username: 'realbootstrapuser',
      depositAmountCAW: 2_000_000n * 10n ** 18n,
      networkId: 1,
      lzDestId,
      lzTokenAmount: 0n,
      authTupleSignature: {
        yParity: authSig.yParity as 0 | 1,
        r: authSig.r as `0x${string}`,
        s: authSig.s as `0x${string}`,
      },
      authTupleNonce: 0n,
      permitSig: ('0x' + 'ff'.repeat(65)) as `0x${string}`,
      permitNonce: 0n,
    })

    // 1) Cross-chain bootstrap: lzQuote receives n=3 + real username, tx.value = paddedFee + networkFees
    const crossRes = await svc.sponsorBootstrap(makeParams(L2_EID))
    expect(isSponsorError(crossRes)).to.equal(false)
    expect(lzQuoteCalls).to.equal(1)
    expect(capturedLzQuote).to.not.equal(null)
    expect(capturedLzQuote!.n).to.equal(3n)
    expect(capturedLzQuote!.lzDestId).to.equal(L2_EID)
    const decodedBundle = decodeBundlePayload(capturedLzQuote!.payload)
    expect(decodedBundle[3]).to.equal('realbootstrapuser')
    expect(decodedBundle[8].map(Number)).to.deep.equal([101, 102, 0])
    expect(broadcastedValues[0]).to.equal(PADDED_FEE + NETWORK_FEES)

    // 2) Bypass-LZ bootstrap (lzDestId === mainnetLzId): lzQuote not called, tx.value = networkFees
    const bypassRes = await svc.sponsorBootstrap(makeParams(MAINNET_EID))
    expect(isSponsorError(bypassRes)).to.equal(false)
    expect(lzQuoteCalls).to.equal(1) // unchanged
    expect(broadcastedValues[1]).to.equal(NETWORK_FEES)
  })
})
