import { expect } from 'chai'
import express from 'express'
import http from 'http'
import fs from 'fs'
import path from 'path'
import { mountJsonBodyParsers } from '../../src/api/util/jsonBodyLimits'

function makeJsonPayload(approxBytes: number): string {
  const overhead = '{"data":""}'.length
  const fillLen = Math.max(0, approxBytes - overhead)
  return JSON.stringify({ data: 'a'.repeat(fillLen) })
}

async function postJson(baseUrl: string, route: string, body: string): Promise<number> {
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  res.body?.cancel().catch(() => {})
  return res.status
}

describe('mountJsonBodyParsers', () => {
  let server: http.Server
  let baseUrl: string

  before(async () => {
    const app = express()
    mountJsonBodyParsers(app)

    app.post('/api/auth/verify', (req, res) => {
      res.status(200).json({ ok: true, len: (req.body?.data as string | undefined)?.length ?? 0 })
    })
    app.post('/api/upload/image', (req, res) => {
      res.status(200).json({ ok: true, len: (req.body?.data as string | undefined)?.length ?? 0 })
    })
    app.post('/api/translate', (req, res) => {
      res.status(200).json({ ok: true, len: (req.body?.data as string | undefined)?.length ?? 0 })
    })

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number }
        baseUrl = `http://127.0.0.1:${addr.port}`
        resolve()
      })
    })
  })

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  })

  it('1) rejects 1.5 MB JSON on general route (/api/auth/verify) with 413', async () => {
    const status = await postJson(baseUrl, '/api/auth/verify', makeJsonPayload(1.5 * 1024 * 1024))
    expect(status).to.equal(413)
  })

  it('2) accepts 500 KB JSON on general route (/api/auth/verify) with 200', async () => {
    const status = await postJson(baseUrl, '/api/auth/verify', makeJsonPayload(500 * 1024))
    expect(status).to.equal(200)
  })

  it('3) accepts 2 MB JSON on /api/upload/image with 200 (50 MB upload parser takes precedence)', async () => {
    const status = await postJson(baseUrl, '/api/upload/image', makeJsonPayload(2 * 1024 * 1024))
    expect(status).to.equal(200)
  })

  it('4) rejects 20 KB JSON on /api/translate with 413 (preserves 16 KB cap)', async () => {
    const status = await postJson(baseUrl, '/api/translate', makeJsonPayload(20 * 1024))
    expect(status).to.equal(413)
  })

  it('5) accepts 4 KB JSON on /api/translate with 200', async () => {
    const status = await postJson(baseUrl, '/api/translate', makeJsonPayload(4 * 1024))
    expect(status).to.equal(200)
  })

  it('6) verifies server.ts wires mountJsonBodyParsers(app) and removes global 50mb parser', () => {
    const serverSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/api/server.ts'),
      'utf8',
    )
    expect(serverSrc).to.include('mountJsonBodyParsers(app)')
    expect(serverSrc).to.not.match(/app\.use\(\s*express\.json\(\s*\{\s*limit:\s*['"]50mb['"]\s*\}\s*\)\s*\)/)
  })
})
