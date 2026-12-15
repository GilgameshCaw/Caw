import { expect } from 'chai'
import { ethers } from 'ethers'
import {
  MAX_SAFE_UNIX_SECONDS,
  toSafeTimestampDate,
  marketplaceIndexerService,
} from '../../../src/services/MarketplaceIndexerService'
import { prisma } from '../../../src/prismaClient'

const MARKETPLACE_IFACE = new ethers.Interface([
  'event Listed(uint256 indexed listingId, uint32 indexed tokenId, address seller, uint8 listingType, address paymentToken, uint256 startPrice)',
  'event OfferCreated(uint256 indexed offerId, uint32 indexed tokenId, address offerer, address paymentToken, uint256 amount, uint64 expiry)',
  'event PayoutWithdrawn(address indexed seller, address indexed recipient, uint256 amount)',
  'function listings(uint256) view returns (uint32 tokenId, address seller, address paymentToken, uint8 listingType, uint256 startPrice, uint256 endPrice, uint64 startTime, uint64 endTime, uint256 highestBid, address highestBidder, bool active)',
])

describe('MarketplaceIndexerService uint64 timestamp bounds & poll heartbeat gate', () => {
  describe('toSafeTimestampDate', () => {
    let origWarn: typeof console.warn
    let warnings: string[]

    beforeEach(() => {
      origWarn = console.warn
      warnings = []
      console.warn = (...args: any[]) => {
        warnings.push(args.map(String).join(' '))
      }
    })

    afterEach(() => {
      console.warn = origWarn
    })

    it('converts normal Unix seconds accurately without warnings', () => {
      const dBig = toSafeTimestampDate(1_700_000_000n, 'normalBig')
      expect(Number.isNaN(dBig.getTime())).to.equal(false)
      expect(dBig.toISOString()).to.equal('2023-11-14T22:13:20.000Z')

      const dNum = toSafeTimestampDate(1_700_000_000, 'normalNum')
      expect(dNum.toISOString()).to.equal('2023-11-14T22:13:20.000Z')
      expect(warnings).to.have.length(0)
    })

    it('clamps 0, negative, and non-finite inputs safely to epoch 0', () => {
      const inputs: Array<bigint | number> = [0n, -10n, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
      for (const val of inputs) {
        const d = toSafeTimestampDate(val, 'edge')
        expect(Number.isNaN(d.getTime())).to.equal(false)
        expect(d.getTime()).to.equal(0)
        expect(d.toISOString()).to.equal('1970-01-01T00:00:00.000Z')
      }
      // NaN, +Infinity, -Infinity should emit warnings
      expect(warnings).to.have.length(3)
    })

    it('accepts MAX_SAFE_UNIX_SECONDS (253_402_300_799n) exactly without warning', () => {
      expect(MAX_SAFE_UNIX_SECONDS).to.equal(253_402_300_799n)
      const d = toSafeTimestampDate(MAX_SAFE_UNIX_SECONDS, 'exactMax')
      expect(Number.isNaN(d.getTime())).to.equal(false)
      expect(d.toISOString()).to.equal('9999-12-31T23:59:59.000Z')
      expect(warnings).to.have.length(0)
    })

    it('clamps out-of-range uint64 timestamps (1-wei DoS & uint64.max) to 9999-12-31T23:59:59.000Z with warning', () => {
      const oversized = [
        253_402_300_800n,
        10_000_000_000_000n,          // 1-wei OfferCreated DoS value (> JS Date max)
        18_446_744_073_709_551_615n,  // uint64.max
      ]
      for (const val of oversized) {
        const d = toSafeTimestampDate(val, `ctx-${val}`)
        expect(Number.isNaN(d.getTime())).to.equal(false)
        expect(d.toISOString()).to.equal('9999-12-31T23:59:59.000Z')
      }
      expect(warnings).to.have.length(3)
      expect(warnings[1]).to.include('10000000000000')
      expect(warnings[2]).to.include('18446744073709551615')
    })
  })

  describe('poll() integration with mocked JSON-RPC and prisma', function () {
    this.timeout(10_000)
    const MARKETPLACE_ADDR = '0x0000000000000000000000000000000000001111'
    const PROFILE_ADDR = '0x0000000000000000000000000000000000002222'
    const MOCK_RPC_URL = 'http://mock-marketplace-indexer.local'

    let origWarn: typeof console.warn
    let origError: typeof console.error
    let origLog: typeof console.log
    let origSend: any
    let origEnvL1Url: string | undefined
    let origEnvL1Fallback: string | undefined
    let origConnect: any
    let origChainDataFindUnique: any
    let origChainDataUpsert: any
    let origListingFindMany: any
    let origListingUpsert: any
    let origListingUpdateMany: any
    let origOfferUpsert: any
    let origOfferUpdateMany: any
    let origPayoutFindMany: any
    let origPayoutUpdateMany: any
    let origUserFindUnique: any

    let rpcHandler: (method: string, params: any[]) => any

    beforeEach(() => {
      origWarn = console.warn
      origError = console.error
      origLog = console.log
      console.warn = () => {}
      console.error = () => {}
      console.log = () => {}

      origEnvL1Url = process.env.L1_RPC_URL
      origEnvL1Fallback = process.env.L1_RPC_URL_HTTP_FALLBACK
      process.env.L1_RPC_URL = MOCK_RPC_URL
      process.env.L1_RPC_URL_HTTP_FALLBACK = ''

      origConnect = prisma.$connect
      origChainDataFindUnique = prisma.chainData.findUnique
      origChainDataUpsert = prisma.chainData.upsert
      origListingFindMany = prisma.marketplaceListing.findMany
      origListingUpsert = prisma.marketplaceListing.upsert
      origListingUpdateMany = prisma.marketplaceListing.updateMany
      origOfferUpsert = prisma.marketplaceOffer.upsert
      origOfferUpdateMany = prisma.marketplaceOffer.updateMany
      origPayoutFindMany = prisma.marketplacePayout.findMany
      origPayoutUpdateMany = prisma.marketplacePayout.updateMany
      origUserFindUnique = prisma.user.findUnique

      ;(prisma as any).$connect = async () => {}
      ;(prisma.marketplaceListing as any).findMany = async () => []
      ;(prisma.marketplaceListing as any).updateMany = async () => ({ count: 0 })
      ;(prisma.marketplaceOffer as any).updateMany = async () => ({ count: 0 })
      ;(prisma.user as any).findUnique = async () => ({ username: 'alice' })

      origSend = ethers.JsonRpcProvider.prototype._send
      ;(ethers.JsonRpcProvider.prototype as any)._send = async function (payload: any) {
        const items = Array.isArray(payload) ? payload : [payload]
        return items.map((item: any) => {
          try {
            const result = rpcHandler(item.method, item.params ?? [])
            return { id: item.id, result }
          } catch (err: any) {
            return {
              id: item.id,
              error: { code: -32000, message: err?.message ?? 'mock rpc error' },
            }
          }
        })
      }
    })

    afterEach(() => {
      console.warn = origWarn
      console.error = origError
      console.log = origLog

      if (origEnvL1Url === undefined) delete process.env.L1_RPC_URL
      else process.env.L1_RPC_URL = origEnvL1Url
      if (origEnvL1Fallback === undefined) delete process.env.L1_RPC_URL_HTTP_FALLBACK
      else process.env.L1_RPC_URL_HTTP_FALLBACK = origEnvL1Fallback

      ;(prisma as any).$connect = origConnect
      ;(prisma.chainData as any).findUnique = origChainDataFindUnique
      ;(prisma.chainData as any).upsert = origChainDataUpsert
      ;(prisma.marketplaceListing as any).findMany = origListingFindMany
      ;(prisma.marketplaceListing as any).upsert = origListingUpsert
      ;(prisma.marketplaceListing as any).updateMany = origListingUpdateMany
      ;(prisma.marketplaceOffer as any).upsert = origOfferUpsert
      ;(prisma.marketplaceOffer as any).updateMany = origOfferUpdateMany
      ;(prisma.marketplacePayout as any).findMany = origPayoutFindMany
      ;(prisma.marketplacePayout as any).updateMany = origPayoutUpdateMany
      ;(prisma.user as any).findUnique = origUserFindUnique

      ethers.JsonRpcProvider.prototype._send = origSend
    })

    it('indexes OfferCreated(expiry=1e13) and Listed(endTime=uint64.max) with clamped valid Dates and advances checkpoint + heartbeat', async () => {
      const offerLog = MARKETPLACE_IFACE.encodeEventLog(
        MARKETPLACE_IFACE.getEvent('OfferCreated')!,
        [
          7n,
          42,
          '0x000000000000000000000000000000000000aaaa',
          ethers.ZeroAddress,
          1n,
          10_000_000_000_000n,
        ],
      )
      const listedLog = MARKETPLACE_IFACE.encodeEventLog(
        MARKETPLACE_IFACE.getEvent('Listed')!,
        [
          9n,
          42,
          '0x000000000000000000000000000000000000bbbb',
          0,
          ethers.ZeroAddress,
          1000n,
        ],
      )
      const listingsReturn = MARKETPLACE_IFACE.encodeFunctionResult('listings', [
        42,
        '0x000000000000000000000000000000000000bbbb',
        ethers.ZeroAddress,
        0,
        1000n,
        0n,
        1_700_000_000n,
        18_446_744_073_709_551_615n, // uint64.max
        0n,
        ethers.ZeroAddress,
        true,
      ])

      let savedBlock: number | undefined
      let capturedListingCreate: any
      let capturedOfferCreate: any

      ;(prisma.chainData as any).findUnique = async () => ({ key: 'marketplace_last_block', value: { block: 100 } })
      ;(prisma.chainData as any).upsert = async (args: any) => {
        savedBlock = args.update.value.block
        return args.create
      }
      ;(prisma.marketplaceListing as any).upsert = async (args: any) => {
        capturedListingCreate = args.create
        return args.create
      }
      ;(prisma.marketplaceOffer as any).upsert = async (args: any) => {
        capturedOfferCreate = args.create
        return args.create
      }

      rpcHandler = (method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7' // 11155111
        if (method === 'eth_blockNumber') return '0x69' // 105
        if (method === 'eth_getLogs') {
          const filter = params[0] ?? {}
          if (String(filter.address).toLowerCase() === MARKETPLACE_ADDR.toLowerCase()) {
            return [
              {
                address: MARKETPLACE_ADDR,
                topics: listedLog.topics,
                data: listedLog.data,
                blockNumber: '0x66',
                transactionHash: '0x' + '11'.repeat(32),
                transactionIndex: '0x0',
                blockHash: '0x' + 'aa'.repeat(32),
                logIndex: '0x0',
                removed: false,
              },
              {
                address: MARKETPLACE_ADDR,
                topics: offerLog.topics,
                data: offerLog.data,
                blockNumber: '0x67',
                transactionHash: '0x' + '22'.repeat(32),
                transactionIndex: '0x0',
                blockHash: '0x' + 'bb'.repeat(32),
                logIndex: '0x1',
                removed: false,
              },
            ]
          }
          return []
        }
        if (method === 'eth_call') return listingsReturn
        throw new Error(`Unexpected RPC method: ${method}`)
      }

      let heartbeats = 0
      let resolveDone!: () => void
      const donePromise = new Promise<void>(r => { resolveDone = r })

      const handle = marketplaceIndexerService.start(
        {
          l1RpcUrl: MOCK_RPC_URL,
          marketplaceAddress: MARKETPLACE_ADDR,
          cawProfileAddress: PROFILE_ADDR,
          pollIntervalMs: 60_000,
        },
        {
          declareLoop: () => {},
          heartbeat: (loop) => {
            if (loop === 'poll') {
              heartbeats++
              resolveDone()
            }
          },
          heartbeatDegraded: () => {},
        },
      )

      try {
        await handle.started
        await donePromise
      } finally {
        await handle.stop()
      }

      expect(capturedListingCreate).to.not.equal(undefined)
      expect(Number.isNaN(capturedListingCreate.startTime.getTime())).to.equal(false)
      expect(capturedListingCreate.startTime.toISOString()).to.equal('2023-11-14T22:13:20.000Z')
      expect(Number.isNaN(capturedListingCreate.endTime.getTime())).to.equal(false)
      expect(capturedListingCreate.endTime.toISOString()).to.equal('9999-12-31T23:59:59.000Z')

      expect(capturedOfferCreate).to.not.equal(undefined)
      expect(Number.isNaN(capturedOfferCreate.expiry.getTime())).to.equal(false)
      expect(capturedOfferCreate.expiry.toISOString()).to.equal('9999-12-31T23:59:59.000Z')

      expect(savedBlock).to.equal(105)
      expect(heartbeats).to.equal(1)
    })

    it('reports heartbeatDegraded on poll() exception, and emits normal heartbeat on success and idle ticks', async () => {
      let pollAttempts = 0
      let heartbeats = 0
      const degradedCalls: Array<{ loop: string; reason: string }> = []

      let resolveDegraded!: () => void
      const degradedPromise = new Promise<void>(r => { resolveDegraded = r })
      let resolveSecondHeartbeat!: () => void
      const secondHeartbeatPromise = new Promise<void>(r => { resolveSecondHeartbeat = r })

      ;(prisma.chainData as any).findUnique = async () => ({ key: 'marketplace_last_block', value: { block: 100 } })
      ;(prisma.chainData as any).upsert = async (args: any) => args.create
      ;(prisma.marketplaceOffer as any).updateMany = async () => {
        pollAttempts++
        if (pollAttempts === 1) {
          throw new Error('simulated DB failure mid-poll')
        }
        return { count: 0 }
      }

      rpcHandler = (method) => {
        if (method === 'eth_chainId') return '0xaa36a7' // 11155111
        if (method === 'eth_blockNumber') return '0x65' // 101
        if (method === 'eth_getLogs') return []
        throw new Error(`Unexpected RPC method: ${method}`)
      }

      const handle = marketplaceIndexerService.start(
        {
          l1RpcUrl: MOCK_RPC_URL,
          marketplaceAddress: MARKETPLACE_ADDR,
          cawProfileAddress: PROFILE_ADDR,
          pollIntervalMs: 50,
        },
        {
          declareLoop: () => {},
          heartbeat: (loop) => {
            if (loop === 'poll') {
              heartbeats++
              if (heartbeats >= 2) resolveSecondHeartbeat()
            }
          },
          heartbeatDegraded: (loop, reason) => {
            degradedCalls.push({ loop, reason })
            if (degradedCalls.length === 1) resolveDegraded()
          },
        },
      )

      try {
        await handle.started
        // Tick 1: throws -> must call heartbeatDegraded with reason and NOT heartbeat
        await degradedPromise
        await new Promise(r => setTimeout(r, 15))
        expect(heartbeats).to.equal(0)
        expect(degradedCalls).to.have.length(1)
        expect(degradedCalls[0].loop).to.equal('poll')
        expect(degradedCalls[0].reason).to.include('simulated DB failure mid-poll')

        // Tick 2: succeeds (block 101 -> heartbeat #1), Tick 3: idle (101 <= 101 -> heartbeat #2)
        await secondHeartbeatPromise
      } finally {
        await handle.stop()
      }

      expect(pollAttempts).to.equal(2)
      expect(heartbeats).to.be.at.least(2)
      expect(degradedCalls).to.have.length(1)
    })

    it('holds checkpoint and emits heartbeatDegraded when PayoutWithdrawn DB update fails', async () => {
      const payoutLog = MARKETPLACE_IFACE.encodeEventLog(
        MARKETPLACE_IFACE.getEvent('PayoutWithdrawn')!,
        [
          '0x000000000000000000000000000000000000cccc',
          '0x000000000000000000000000000000000000cccc',
          1000n,
        ],
      )

      let saveCheckpointCalls = 0
      let heartbeats = 0
      const degradedCalls: Array<{ loop: string; reason: string }> = []
      let resolveDegraded!: () => void
      const degradedPromise = new Promise<void>(r => { resolveDegraded = r })

      ;(prisma.chainData as any).findUnique = async () => ({ key: 'marketplace_last_block', value: { block: 100 } })
      ;(prisma.chainData as any).upsert = async (args: any) => {
        saveCheckpointCalls++
        return args.create
      }
      ;(prisma.marketplacePayout as any).findMany = async () => [{ id: 1, amount: 1000n }]
      ;(prisma.marketplacePayout as any).updateMany = async () => {
        throw new Error('simulated payout updateMany failure')
      }

      rpcHandler = (method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7' // 11155111
        if (method === 'eth_blockNumber') return '0x65' // 101
        if (method === 'eth_getLogs') {
          const filter = params[0] ?? {}
          if (String(filter.address).toLowerCase() === MARKETPLACE_ADDR.toLowerCase()) {
            return [{
              address: MARKETPLACE_ADDR,
              topics: payoutLog.topics,
              data: payoutLog.data,
              blockNumber: '0x65',
              transactionHash: '0x' + '33'.repeat(32),
              transactionIndex: '0x0',
              blockHash: '0x' + 'cc'.repeat(32),
              logIndex: '0x0',
              removed: false,
            }]
          }
          return []
        }
        throw new Error(`Unexpected RPC method: ${method}`)
      }

      const handle = marketplaceIndexerService.start(
        {
          l1RpcUrl: MOCK_RPC_URL,
          marketplaceAddress: MARKETPLACE_ADDR,
          cawProfileAddress: PROFILE_ADDR,
          pollIntervalMs: 60_000,
        },
        {
          declareLoop: () => {},
          heartbeat: (loop) => {
            if (loop === 'poll') heartbeats++
          },
          heartbeatDegraded: (loop, reason) => {
            degradedCalls.push({ loop, reason })
            resolveDegraded()
          },
        },
      )

      try {
        await handle.started
        await degradedPromise
      } finally {
        await handle.stop()
      }

      expect(saveCheckpointCalls).to.equal(0)
      expect(heartbeats).to.equal(0)
      expect(degradedCalls).to.have.length(1)
      expect(degradedCalls[0]).to.deep.equal({
        loop: 'poll',
        reason: 'PayoutWithdrawn failed; checkpoint held',
      })
    })
  })
})
