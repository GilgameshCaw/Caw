import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import express from 'express'
import Redis from 'ioredis'
import { PayloadTooLargeError, readBoundedStream } from '../../src/api/util/boundedStream'

describe('readBoundedStream and POST /api/upload/encrypted cap', () => {
  it('concatenates multiple chunks under and exactly at maxBytes', async () => {
    async function* underStream() {
      yield Buffer.from('hello ')
      yield new Uint8Array(Buffer.from('world'))
    }
    const under = await readBoundedStream(underStream(), 16)
    assert.equal(under.toString('utf8'), 'hello world')

    async function* exactStream() {
      yield Buffer.from('abc')
      yield Buffer.from('de')
    }
    const exact = await readBoundedStream(exactStream(), 5)
    assert.equal(exact.toString('utf8'), 'abcde')
    assert.equal(exact.length, 5)
  })

  it('returns an empty Buffer for an empty stream', async () => {
    async function* emptyStream(): AsyncGenerator<Buffer> {
      // yields nothing
    }
    const buf = await readBoundedStream(emptyStream(), 1024)
    assert.equal(buf.length, 0)
  })

  it('throws PayloadTooLargeError and stops consuming chunks as soon as maxBytes is exceeded', async () => {
    let chunksYielded = 0
    async function* bigStream() {
      for (let i = 0; i < 100; i++) {
        chunksYielded++
        yield Buffer.alloc(4, i)
      }
    }

    await assert.rejects(
      () => readBoundedStream(bigStream(), 10),
      (err: unknown) => {
        assert.ok(err instanceof PayloadTooLargeError)
        assert.equal(err.maxBytes, 10)
        return true
      }
    )
    // Chunk 1 = 4B, Chunk 2 = 8B, Chunk 3 = 12B (> 10B) -> must stop at chunk 3, not 100
    assert.equal(chunksYielded, 3)
  })

  it('immediately rejects a single chunk larger than maxBytes', async () => {
    async function* singleHugeChunk() {
      yield Buffer.alloc(1025)
    }

    await assert.rejects(
      () => readBoundedStream(singleHugeChunk(), 1024),
      (err: unknown) => err instanceof PayloadTooLargeError && err.maxBytes === 1024
    )
  })

  describe('POST /api/upload/encrypted route wiring', () => {
    let origRedisConnect: typeof Redis.prototype.connect
    let encryptedHandler: (req: any, res: any) => Promise<any>

    before(async () => {
      origRedisConnect = Redis.prototype.connect
      ;(Redis.prototype as any).connect = async function () {
        return undefined
      }
      const mod = await import('../../src/api/routes/upload')
      const router: any = mod.default
      const layer = router.stack.find(
        (l: any) => l.route?.path === '/encrypted' && l.route?.methods?.post
      )
      assert.ok(layer, 'POST /encrypted route should exist on uploadRouter')
      // Last handler in route.stack is the async route handler after requireAuth
      encryptedHandler = layer.route.stack[layer.route.stack.length - 1].handle
    })

    after(() => {
      Redis.prototype.connect = origRedisConnect
    })

    function makeMockRes() {
      const headers: Record<string, string> = {}
      let statusCode = 200
      let body: unknown = undefined
      const res: any = {
        set(k: string, v: string) {
          headers[k.toLowerCase()] = v
          return res
        },
        status(code: number) {
          statusCode = code
          return res
        },
        json(payload: unknown) {
          body = payload
          return res
        },
      }
      return {
        res,
        getStatus: () => statusCode,
        getBody: () => body,
        getHeader: (k: string) => headers[k.toLowerCase()],
      }
    }

    it('returns 413 with Connection: close on Content-Length > 5MB without reading stream', async () => {
      let streamRead = false
      const req: any = {
        headers: { 'content-length': String(5 * 1024 * 1024 + 1) },
        query: { tokenId: '1' },
        [Symbol.asyncIterator]: async function* () {
          streamRead = true
          yield Buffer.alloc(16)
        },
      }
      const mock = makeMockRes()
      await encryptedHandler(req, mock.res)

      assert.equal(mock.getStatus(), 413)
      assert.deepEqual(mock.getBody(), { error: 'File too large (max 5MB)' })
      assert.equal(mock.getHeader('connection'), 'close')
      assert.equal(streamRead, false)
    })

    it('returns 413 with Connection: close and aborts early on chunked stream > 5MB', async () => {
      let chunksYielded = 0
      const req: any = {
        headers: {},
        query: { tokenId: '1' },
        [Symbol.asyncIterator]: async function* () {
          for (let i = 0; i < 20; i++) {
            chunksYielded++
            yield Buffer.alloc(1024 * 1024) // 1 MiB per chunk
          }
        },
      }
      const mock = makeMockRes()
      await encryptedHandler(req, mock.res)

      assert.equal(mock.getStatus(), 413)
      assert.deepEqual(mock.getBody(), { error: 'File too large (max 5MB)' })
      assert.equal(mock.getHeader('connection'), 'close')
      // 5 chunks = 5 MiB (ok), 6th chunk = 6 MiB (> 5 MiB) -> aborts at chunk 6, not 20
      assert.equal(chunksYielded, 6)
    })

    it('uses readBoundedStream and no longer buffers via unbounded for-await loop', () => {
      const uploadSrc = fs.readFileSync(
        path.resolve(__dirname, '../../src/api/routes/upload.ts'),
        'utf8'
      )
      assert.ok(uploadSrc.includes('readBoundedStream(req, MAX_ENCRYPTED_UPLOAD_BYTES)'))
      assert.equal(uploadSrc.includes('for await (const chunk of req)'), false)
    })

    describe('real http.createServer loopback integration', () => {
      let server: http.Server
      let port: number

      before(async () => {
        const app = express()
        app.post('/encrypted', (req, res) => {
          if (req.headers['x-test-invalid-content-length']) {
            req.headers['content-length'] = String(req.headers['x-test-invalid-content-length'])
          }
          void encryptedHandler(req, res)
        })
        server = http.createServer(app)
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        const addr = server.address()
        assert.ok(addr && typeof addr !== 'string')
        port = addr.port
      })

      after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })

      it('returns 413 JSON without ECONNRESET on real HTTP request with Content-Length > 5MB', async () => {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/encrypted?tokenId=1',
              method: 'POST',
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': String(5 * 1024 * 1024 + 1),
              },
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString('utf8'),
                })
              })
              res.on('error', reject)
            }
          )
          req.on('error', (err: NodeJS.ErrnoException) => {
            // Only fail if no response was received
            reject(err)
          })
          // Flush headers with a small initial write; server should immediately answer 413
          req.write(Buffer.alloc(1024))
        })

        assert.equal(result.status, 413)
        assert.deepEqual(JSON.parse(result.body), { error: 'File too large (max 5MB)' })
      })

      it('returns 413 JSON without ECONNRESET on real chunked HTTP stream > 5MB', async () => {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          let settled = false
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/encrypted?tokenId=1',
              method: 'POST',
              headers: {
                'content-type': 'application/octet-stream',
                'transfer-encoding': 'chunked',
              },
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () => {
                if (!settled) {
                  settled = true
                  resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString('utf8'),
                  })
                }
              })
              res.on('error', (err) => {
                if (!settled) {
                  settled = true
                  reject(err)
                }
              })
            }
          )
          req.on('error', (err) => {
            if (!settled) {
              settled = true
              reject(err)
            }
          })

          // Stream 6 x 1 MiB chunks asynchronously (total 6 MiB > 5 MiB)
          const oneMb = Buffer.alloc(1024 * 1024, 0x61)
          let sent = 0
          const sendNext = () => {
            if (settled || req.destroyed) return
            if (sent >= 6) {
              req.end()
              return
            }
            sent++
            const ok = req.write(oneMb)
            if (ok) {
              setImmediate(sendNext)
            } else {
              req.once('drain', sendNext)
            }
          }
          sendNext()
        })

        assert.equal(result.status, 413)
        assert.deepEqual(JSON.parse(result.body), { error: 'File too large (max 5MB)' })
      })

      it('falls through to stream cap and returns 413 when Content-Length is non-numeric (NaN)', async () => {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          let settled = false
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/encrypted?tokenId=1',
              method: 'POST',
              headers: {
                'content-type': 'application/octet-stream',
                'transfer-encoding': 'chunked',
                'x-test-invalid-content-length': 'not-a-number',
              },
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () => {
                if (!settled) {
                  settled = true
                  resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString('utf8'),
                  })
                }
              })
              res.on('error', (err) => {
                if (!settled) {
                  settled = true
                  reject(err)
                }
              })
            }
          )
          req.on('error', (err) => {
            if (!settled) {
              settled = true
              reject(err)
            }
          })

          const oneMb = Buffer.alloc(1024 * 1024, 0x62)
          let sent = 0
          const sendNext = () => {
            if (settled || req.destroyed) return
            if (sent >= 6) {
              req.end()
              return
            }
            sent++
            const ok = req.write(oneMb)
            if (ok) {
              setImmediate(sendNext)
            } else {
              req.once('drain', sendNext)
            }
          }
          sendNext()
        })

        assert.equal(result.status, 413)
        assert.deepEqual(JSON.parse(result.body), { error: 'File too large (max 5MB)' })
      })
    })
  })
})
