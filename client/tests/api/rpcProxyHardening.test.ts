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
})
