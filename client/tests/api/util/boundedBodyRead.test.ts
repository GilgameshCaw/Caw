import { expect } from 'chai'
import http from 'http'
import { readBoundedResponseBody } from '../../../src/api/util/boundedBodyRead'

describe('readBoundedResponseBody (HTTP streaming cap & body timeout)', () => {
  let server: http.Server
  let baseUrl: string
  const openSockets = new Set<http.ServerResponse>()

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        const body = Buffer.from('hello-bounded-world')
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(body.length) })
        res.end(body)
        return
      }

      if (req.url === '/oversized-cl') {
        const payload = Buffer.alloc(4096, 0x61)
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(payload.length) })
        res.end(payload)
        return
      }

      if (req.url === '/oversized-chunked') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Transfer-Encoding': 'chunked' })
        // Send several 512-byte chunks exceeding a 1024-byte cap
        for (let i = 0; i < 6; i++) {
          res.write(Buffer.alloc(512, 0x62))
        }
        res.end()
        return
      }

      if (req.url === '/slowloris') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        res.flushHeaders()
        openSockets.add(res)
        res.on('close', () => openSockets.delete(res))
        return
      }

      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  after(async () => {
    for (const res of openSockets) {
      res.destroy()
    }
    openSockets.clear()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  })

  it('reads a body within capBytes accurately as a Buffer', async () => {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 2000)
    try {
      const res = await fetch(`${baseUrl}/ok`, { signal: ctrl.signal })
      const buf = await readBoundedResponseBody(res, 1024, ctrl.signal)
      expect(buf).to.not.be.null
      expect(buf!.toString('utf8')).to.equal('hello-bounded-world')
    } finally {
      clearTimeout(t)
    }
  })

  it('rejects responses whose Content-Length exceeds capBytes without buffering full body', async () => {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 2000)
    try {
      const res = await fetch(`${baseUrl}/oversized-cl`, { signal: ctrl.signal })
      const buf = await readBoundedResponseBody(res, 1024, ctrl.signal)
      expect(buf).to.equal(null)
    } finally {
      clearTimeout(t)
    }
  })

  it('aborts chunked responses without Content-Length as soon as capBytes is exceeded', async () => {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 2000)
    try {
      const res = await fetch(`${baseUrl}/oversized-chunked`, { signal: ctrl.signal })
      const buf = await readBoundedResponseBody(res, 1024, ctrl.signal)
      expect(buf).to.equal(null)
    } finally {
      clearTimeout(t)
    }
  })

  it('aborts a slowloris response when the body timeout fires instead of hanging', async () => {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 150)
    const start = Date.now()
    try {
      const res = await fetch(`${baseUrl}/slowloris`, { signal: ctrl.signal })
      expect(res.status).to.equal(200)
      const buf = await readBoundedResponseBody(res, 1024, ctrl.signal)
      expect(buf).to.equal(null)
      expect(Date.now() - start).to.be.lessThan(1500)
    } finally {
      clearTimeout(t)
    }
  })
})
