import { expect } from 'chai'
import express from 'express'
import http from 'http'

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11'
const UNISWAP_ROUTER = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d'
const UNKNOWN_CONTRACT = '0x1111111111111111111111111111111111111111'

async function postRpc(proxyBaseUrl: string, payload: unknown): Promise<any> {
  const res = await fetch(`${proxyBaseUrl}/api/rpc/l2`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://127.0.0.1',
    },
    body: JSON.stringify(payload),
  })
  expect(res.status).to.equal(200)
  return res.json()
}

describe('rpc-proxy strict target allowlist and bounded LRU cache', () => {
  let upstreamServer: http.Server
  let proxyServer: http.Server
  let proxyBaseUrl: string
  let upstreamCalls = 0
  let nextResultOverride: string | null = null

  const savedEnv: Record<string, string | undefined> = {}

  before(async () => {
    const upstreamApp = express()
    upstreamApp.use(express.json())
    upstreamApp.post('/', (req, res) => {
      upstreamCalls++
      const { id, method } = req.body ?? {}
      if (nextResultOverride !== null) {
        res.json({ jsonrpc: '2.0', id, result: nextResultOverride })
        return
      }
      if (method === 'eth_getLogs') {
        res.json({ jsonrpc: '2.0', id, result: [] })
        return
      }
      res.json({ jsonrpc: '2.0', id, result: '0x01' })
    })

    let upstreamUrl = ''
    await new Promise<void>((resolve) => {
      upstreamServer = upstreamApp.listen(0, '127.0.0.1', () => {
        const addr = upstreamServer.address() as { port: number }
        upstreamUrl = `http://127.0.0.1:${addr.port}`
        resolve()
      })
    })

    for (const k of ['L2_RPC_URL_HTTP', 'RPC_PROXY_STRICT', 'RPC_CACHE_MAX_ENTRIES', 'RPC_CACHE_MAX_ENTRY_BYTES', 'RPC_CACHE_MAX_TOTAL_BYTES']) {
      savedEnv[k] = process.env[k]
    }
    process.env.L2_RPC_URL_HTTP = upstreamUrl
    process.env.RPC_PROXY_STRICT = '1'
    process.env.RPC_CACHE_MAX_ENTRIES = '3'
    process.env.RPC_CACHE_MAX_ENTRY_BYTES = '512'
    process.env.RPC_CACHE_MAX_TOTAL_BYTES = '900'

    const { default: rpcProxyRouter } = await import('../../src/api/routes/rpc-proxy')

    const proxyApp = express()
    proxyApp.use(express.json())
    proxyApp.use('/api/rpc', rpcProxyRouter)

    await new Promise<void>((resolve) => {
      proxyServer = proxyApp.listen(0, '127.0.0.1', () => {
        const addr = proxyServer.address() as { port: number }
        proxyBaseUrl = `http://127.0.0.1:${addr.port}`
        resolve()
      })
    })
  })

  beforeEach(() => {
    upstreamCalls = 0
    nextResultOverride = null
  })

  after(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await new Promise<void>((resolve, reject) => {
      proxyServer.close((err) => (err ? reject(err) : resolve()))
    })
    await new Promise<void>((resolve, reject) => {
      upstreamServer.close((err) => (err ? reject(err) : resolve()))
    })
  })

  it('1) blocks eth_getLogs with mixed allowlisted + unknown address array under RPC_PROXY_STRICT=1', async () => {
    const body = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getLogs',
      params: [{ address: [MULTICALL3, UNKNOWN_CONTRACT], fromBlock: '0x1', toBlock: '0x2' }],
    })
    expect(body.error?.code).to.equal(-32601)
    expect(upstreamCalls).to.equal(0)
  })

  it('2) blocks eth_getLogs with omitted address or empty address array under RPC_PROXY_STRICT=1', async () => {
    const omitted = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x1', toBlock: '0x2' }],
    })
    expect(omitted.error?.code).to.equal(-32601)

    const empty = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'eth_getLogs',
      params: [{ address: [], fromBlock: '0x1', toBlock: '0x2' }],
    })
    expect(empty.error?.code).to.equal(-32601)
    expect(upstreamCalls).to.equal(0)
  })

  it('3) blocks eth_call with missing `to` field under RPC_PROXY_STRICT=1', async () => {
    const body = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'eth_call',
      params: [{}],
    })
    expect(body.error?.code).to.equal(-32601)
    expect(upstreamCalls).to.equal(0)
  })

  it('4) allows eth_getLogs when all addresses in the array are allowlisted', async () => {
    const body = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 5,
      method: 'eth_getLogs',
      params: [{ address: [MULTICALL3, UNISWAP_ROUTER], fromBlock: '0x1', toBlock: '0x2' }],
    })
    expect(body.error).to.equal(undefined)
    expect(body.result).to.deep.equal([])
    expect(upstreamCalls).to.equal(1)
  })

  it('5) enforces RPC_CACHE_MAX_ENTRIES=3 with LRU eviction', async () => {
    for (const blockHex of ['0x1', '0x2', '0x3', '0x4']) {
      const body = await postRpc(proxyBaseUrl, {
        jsonrpc: '2.0',
        id: 10,
        method: 'eth_call',
        params: [{ to: MULTICALL3, data: '0xdeadbeef' }, blockHex],
      })
      expect(body.result).to.equal('0x01')
    }
    expect(upstreamCalls).to.equal(4)

    // Most recent (0x4) must hit cache (upstreamCalls stays 4)
    const hitRes = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 11,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: '0xdeadbeef' }, '0x4'],
    })
    expect(hitRes.result).to.equal('0x01')
    expect(upstreamCalls).to.equal(4)

    // Oldest (0x1) was evicted when 0x4 was inserted -> must miss cache (upstreamCalls becomes 5)
    const missRes = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 12,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: '0xdeadbeef' }, '0x1'],
    })
    expect(missRes.result).to.equal('0x01')
    expect(upstreamCalls).to.equal(5)
  })

  it('6) skips caching oversized responses (> RPC_CACHE_MAX_ENTRY_BYTES=512) while still returning them', async () => {
    nextResultOverride = '0x' + 'ab'.repeat(600) // > 1200 bytes

    const first = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 20,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: '0xcafebabe' }, '0x99'],
    })
    expect(first.result).to.equal(nextResultOverride)
    expect(upstreamCalls).to.equal(1)

    const second = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 21,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: '0xcafebabe' }, '0x99'],
    })
    expect(second.result).to.equal(nextResultOverride)
    expect(upstreamCalls).to.equal(2)
  })

  it('7) skips caching entries whose key + value exceeds RPC_CACHE_MAX_ENTRY_BYTES even with tiny upstream response', async () => {
    nextResultOverride = '0x'
    const hugeCalldata = '0x' + 'cd'.repeat(320) // 642 chars > 512 bytes

    const first = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 30,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: hugeCalldata }, '0xaa'],
    })
    expect(first.result).to.equal('0x')
    expect(upstreamCalls).to.equal(1)

    const second = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 31,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: hugeCalldata }, '0xaa'],
    })
    expect(second.result).to.equal('0x')
    expect(upstreamCalls).to.equal(2)
  })

  it('8) evicts oldest entries when total cache bytes exceed RPC_CACHE_MAX_TOTAL_BYTES=900 before hitting entry count cap', async () => {
    // Each entry: ~90B key + ~280B body ≈ 370B (<= 512B per-entry cap).
    // 2 entries ≈ 740B <= 900B; inserting the 3rd (≈ 1110B > 900B) must evict the 1st even though maxEntries=3.
    nextResultOverride = '0x' + 'ef'.repeat(120) // 242 chars

    for (const blockHex of ['0xb1', '0xb2', '0xb3']) {
      const res = await postRpc(proxyBaseUrl, {
        jsonrpc: '2.0',
        id: 40,
        method: 'eth_call',
        params: [{ to: MULTICALL3, data: '0x12345678' }, blockHex],
      })
      expect(res.result).to.equal(nextResultOverride)
    }
    expect(upstreamCalls).to.equal(3)

    // 3rd entry (0xb3) must still be cached (upstreamCalls stays 3)
    const hit = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 41,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: '0x12345678' }, '0xb3'],
    })
    expect(hit.result).to.equal(nextResultOverride)
    expect(upstreamCalls).to.equal(3)

    // 1st entry (0xb1) must have been evicted by the total byte cap (upstreamCalls becomes 4)
    const miss = await postRpc(proxyBaseUrl, {
      jsonrpc: '2.0',
      id: 42,
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: '0x12345678' }, '0xb1'],
    })
    expect(miss.result).to.equal(nextResultOverride)
    expect(upstreamCalls).to.equal(4)
  })

  async function withIsolatedProxy(
    envOverrides: Record<string, string | undefined>,
    cacheBustTag: string,
    fn: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const prev: Record<string, string | undefined> = {}
    for (const [k, v] of Object.entries(envOverrides)) {
      prev[k] = process.env[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    let srv: http.Server | undefined
    try {
      const modPath = require.resolve('../../src/api/routes/rpc-proxy')
      delete require.cache[modPath]
      const mod = await import(`../../src/api/routes/rpc-proxy?${cacheBustTag}`)
      const app = express()
      app.use(express.json())
      app.use('/api/rpc', mod.default)
      let url = ''
      await new Promise<void>((resolve) => {
        srv = app.listen(0, '127.0.0.1', () => {
          const addr = srv!.address() as { port: number }
          url = `http://127.0.0.1:${addr.port}`
          resolve()
        })
      })
      await fn(url)
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      if (srv) {
        await new Promise<void>((resolve, reject) => {
          srv!.close((err) => (err ? reject(err) : resolve()))
        })
      }
    }
  }

  it('9) falls back safely to defaults on invalid cache env vars (0, negative, NaN)', async () => {
    await withIsolatedProxy(
      {
        RPC_CACHE_MAX_ENTRIES: '0',
        RPC_CACHE_MAX_ENTRY_BYTES: '-100',
        RPC_CACHE_MAX_TOTAL_BYTES: 'NaN',
      },
      'case9-invalid-env',
      async (url) => {
        const first = await postRpc(url, {
          jsonrpc: '2.0',
          id: 50,
          method: 'eth_call',
          params: [{ to: MULTICALL3, data: '0x11223344' }, '0xc1'],
        })
        expect(first.result).to.equal('0x01')
        expect(upstreamCalls).to.equal(1)

        const second = await postRpc(url, {
          jsonrpc: '2.0',
          id: 51,
          method: 'eth_call',
          params: [{ to: MULTICALL3, data: '0x11223344' }, '0xc1'],
        })
        expect(second.result).to.equal('0x01')
        expect(upstreamCalls).to.equal(1)
      },
    )
  })

  it('10) keeps cacheTotalBytes consistent across repeated TTL expirations and same-key overwrites', async () => {
    await withIsolatedProxy(
      {
        RPC_CACHE_MAX_ENTRIES: '10',
        RPC_CACHE_MAX_ENTRY_BYTES: '400',
        RPC_CACHE_MAX_TOTAL_BYTES: '450',
      },
      'case10-ttl-accounting',
      async (url) => {
        const origNow = Date.now
        let fakeNow = origNow()
        Date.now = () => fakeNow
        try {
          nextResultOverride = '0x' + 'aa'.repeat(80) // ~300B total per entry (> 450/2 so any leak breaks caching)
          for (let i = 0; i < 5; i++) {
            const res = await postRpc(url, {
              jsonrpc: '2.0',
              id: 60 + i,
              method: 'eth_call',
              params: [{ to: MULTICALL3, data: '0x55667788' }, 'latest'],
            })
            expect(res.result).to.equal(nextResultOverride)
            // Advance past 3s latest-block TTL to trigger expiry deletion + re-insertion
            fakeNow += 4_000
          }
          expect(upstreamCalls).to.equal(5)

          // One more call within TTL must hit cache (proving cacheTotalBytes did not leak)
          const fresh = await postRpc(url, {
            jsonrpc: '2.0',
            id: 70,
            method: 'eth_call',
            params: [{ to: MULTICALL3, data: '0x55667788' }, 'latest'],
          })
          expect(fresh.result).to.equal(nextResultOverride)
          expect(upstreamCalls).to.equal(6)

          const cachedHit = await postRpc(url, {
            jsonrpc: '2.0',
            id: 71,
            method: 'eth_call',
            params: [{ to: MULTICALL3, data: '0x55667788' }, 'latest'],
          })
          expect(cachedHit.result).to.equal(nextResultOverride)
          expect(upstreamCalls).to.equal(6)
        } finally {
          Date.now = origNow
        }
      },
    )
  })

  it('11) preserves non-strict mode compatibility (forwards unknown/omitted targets when RPC_PROXY_STRICT=0)', async () => {
    await withIsolatedProxy(
      {
        RPC_PROXY_STRICT: '0',
      },
      'case11-non-strict',
      async (url) => {
        const mixed = await postRpc(url, {
          jsonrpc: '2.0',
          id: 80,
          method: 'eth_getLogs',
          params: [{ address: [MULTICALL3, UNKNOWN_CONTRACT], fromBlock: '0x1', toBlock: '0x2' }],
        })
        expect(mixed.error).to.equal(undefined)
        expect(mixed.result).to.deep.equal([])

        const omitted = await postRpc(url, {
          jsonrpc: '2.0',
          id: 81,
          method: 'eth_getLogs',
          params: [{ fromBlock: '0x1', toBlock: '0x2' }],
        })
        expect(omitted.error).to.equal(undefined)
        expect(omitted.result).to.deep.equal([])

        const missingTo = await postRpc(url, {
          jsonrpc: '2.0',
          id: 82,
          method: 'eth_call',
          params: [{}],
        })
        expect(missingTo.error).to.equal(undefined)
        expect(missingTo.result).to.equal('0x01')

        expect(upstreamCalls).to.equal(3)
      },
    )
  })

  it('12) skips entries exceeding RPC_CACHE_MAX_TOTAL_BYTES even when RPC_CACHE_MAX_ENTRY_BYTES is larger, without evicting existing entries', async () => {
    await withIsolatedProxy(
      {
        RPC_CACHE_MAX_ENTRIES: '10',
        RPC_CACHE_MAX_ENTRY_BYTES: '4096',
        RPC_CACHE_MAX_TOTAL_BYTES: '256',
      },
      'case12-entry-gt-total',
      async (url) => {
        // Insert a small entry that fits within 256 bytes
        nextResultOverride = '0x01'
        const small1 = await postRpc(url, {
          jsonrpc: '2.0',
          id: 90,
          method: 'eth_call',
          params: [{ to: MULTICALL3, data: '0x01' }, '0xd1'],
        })
        expect(small1.result).to.equal('0x01')
        expect(upstreamCalls).to.equal(1)

        // Entry > 256B (but < 4096B) must be skipped without evicting the existing small entry
        nextResultOverride = '0x' + 'aa'.repeat(150) // 302 chars > 256B
        const big1 = await postRpc(url, {
          jsonrpc: '2.0',
          id: 91,
          method: 'eth_call',
          params: [{ to: MULTICALL3, data: '0x02' }, '0xd2'],
        })
        expect(big1.result).to.equal(nextResultOverride)
        expect(upstreamCalls).to.equal(2)

        const big2 = await postRpc(url, {
          jsonrpc: '2.0',
          id: 92,
          method: 'eth_call',
          params: [{ to: MULTICALL3, data: '0x02' }, '0xd2'],
        })
        expect(big2.result).to.equal(nextResultOverride)
        expect(upstreamCalls).to.equal(3)

        // Existing small entry must still be cached (not evicted by the skipped oversized entry)
        nextResultOverride = '0x01'
        const small2 = await postRpc(url, {
          jsonrpc: '2.0',
          id: 93,
          method: 'eth_call',
          params: [{ to: MULTICALL3, data: '0x01' }, '0xd1'],
        })
        expect(small2.result).to.equal('0x01')
        expect(upstreamCalls).to.equal(3)
      },
    )
  })
})
