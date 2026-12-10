import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import express from 'express'
import {
  MAX_ERC1271_SIG_BYTES,
  createSessionPostRateLimiter,
  isValidErc1271SigBlob,
} from '../../src/api/util/sessionGuards'

describe('sessionGuards and POST /api/sessions rate-limit / ERC-1271 pre-validation', () => {
  it('accepts valid non-empty even-length hex blobs up to MAX_ERC1271_SIG_BYTES', () => {
    const webauthnLike = '0x' + 'ab'.repeat(500)
    assert.equal(isValidErc1271SigBlob(webauthnLike), true)

    const exactMax = '0x' + 'cd'.repeat(MAX_ERC1271_SIG_BYTES)
    assert.equal(isValidErc1271SigBlob(exactMax), true)
  })

  it('rejects empty, non-string, non-hex, odd-length, and oversized blobs', () => {
    assert.equal(isValidErc1271SigBlob(''), false)
    assert.equal(isValidErc1271SigBlob('0x'), false)
    assert.equal(isValidErc1271SigBlob(null), false)
    assert.equal(isValidErc1271SigBlob(undefined), false)
    assert.equal(isValidErc1271SigBlob(12345), false)
    assert.equal(isValidErc1271SigBlob({}), false)
    assert.equal(isValidErc1271SigBlob('0x123'), false) // odd length
    assert.equal(isValidErc1271SigBlob('0xzzzz'), false) // non-hex
    assert.equal(isValidErc1271SigBlob('abcd'), false) // missing 0x
    assert.equal(isValidErc1271SigBlob('0x' + 'ef'.repeat(MAX_ERC1271_SIG_BYTES + 1)), false)
  })

  it('rate-limits repeated POST requests from the same IP and blocks handler execution on 429', async () => {
    const app = express()
    let handlerHits = 0
    app.post('/sessions', createSessionPostRateLimiter(2, 60_000), (_req, res) => {
      handlerHits++
      res.status(200).json({ ok: true })
    })

    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')

    const postOnce = () =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: addr.port,
            path: '/sessions',
            method: 'POST',
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              })
            })
            res.on('error', reject)
          }
        )
        req.on('error', reject)
        req.end()
      })

    try {
      const r1 = await postOnce()
      const r2 = await postOnce()
      const r3 = await postOnce()

      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(r3.status, 429)
      assert.deepEqual(r3.body, {
        error: 'Too many session registration attempts. Try again shortly.',
      })
      assert.equal(handlerHits, 2)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('wires sessionCreateLimit and isValidErc1271SigBlob before verifyErc1271OnL1 in sessions.ts', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../src/api/routes/sessions.ts'),
      'utf8'
    )
    assert.ok(src.includes("router.post('/', sessionCreateLimit,"))
    const guardIdx = src.indexOf('if (!isValidErc1271SigBlob(signature))')
    const rpcIdx = src.indexOf('await verifyErc1271OnL1(')
    assert.ok(guardIdx > 0, 'isValidErc1271SigBlob guard should exist in sessions.ts')
    assert.ok(rpcIdx > guardIdx, 'isValidErc1271SigBlob guard must precede verifyErc1271OnL1 call')
  })
})
