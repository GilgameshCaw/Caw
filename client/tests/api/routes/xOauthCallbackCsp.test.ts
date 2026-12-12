import { expect } from 'chai'
import express from 'express'
import type http from 'http'
import Redis from 'ioredis'

const GLOBAL_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'sha256-xkVMad1A/6ozRonIOqWni0BBYrgJP5OHmcnrwTlUgGc='; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https: wss:"

// Track top-level ioredis clients instantiated by imported route modules so
// the test process exits naturally without --exit.
const trackedRedisClients = new Set<Redis>()
const originalRedisConnect = Redis.prototype.connect
Redis.prototype.connect = function (this: Redis, ...args: any[]) {
  if (!trackedRedisClients.has(this)) {
    trackedRedisClients.add(this)
    this.on('error', () => {})
  }
  return originalRedisConnect.apply(this, args as [])
}

type XOauthCoreModule = typeof import('../../../src/api/routes/xOauthCore')

describe('X OAuth callback CSP nonce & cache-control', () => {
  let xOauthCore: XOauthCoreModule
  let server: http.Server
  let baseUrl: string

  before(async () => {
    xOauthCore = await import('../../../src/api/routes/xOauthCore')
    const { default: verifyRouter } = await import('../../../src/api/routes/verify')
    const { default: xSignupRouter } = await import('../../../src/api/routes/xSignup')

    const app = express()
    // Replicate the global CSP middleware from client/src/api/server.ts
    app.use((_req, res, next) => {
      res.setHeader('Content-Security-Policy', GLOBAL_CSP)
      next()
    })

    app.use('/api/verify', verifyRouter)
    app.use('/api/verify', xSignupRouter)

    // Test route exercising sendOAuthRedirectPage directly
    app.get('/api/verify/x/test-redirect', (_req, res) => {
      return xOauthCore.sendOAuthRedirectPage(
        res,
        { ok: true, xHandle: 'alice' },
        'https://example.com/app',
        'caw:xverify:result',
      )
    })

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server')
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  after(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    }
    for (const client of trackedRedisClients) {
      client.disconnect()
    }
    trackedRedisClients.clear()
    Redis.prototype.connect = originalRedisConnect
  })

  describe('unit helpers', () => {
    it('generateCspNonce returns a 128-bit base64 nonce unique across calls', () => {
      const seen = new Set<string>()
      for (let i = 0; i < 32; i++) {
        const nonce = xOauthCore.generateCspNonce()
        expect(nonce).to.match(/^[A-Za-z0-9+/]{22}==$/)
        expect(Buffer.from(nonce, 'base64').length).to.equal(16)
        seen.add(nonce)
      }
      expect(seen.size).to.equal(32)
    })

    it('buildOAuthCallbackCsp produces strict nonce-scoped directives', () => {
      const nonce = 'testNonceValue12345678=='
      expect(xOauthCore.buildOAuthCallbackCsp(nonce)).to.equal(
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
      )
    })

    it('closePagePostMessage renders optional nonce and preserves < escaping', () => {
      const payload = { ok: false, note: '</script><img src=x>' }
      const withoutNonce = xOauthCore.closePagePostMessage(payload, 'key<1>')
      expect(withoutNonce).to.include('<script>\n')
      expect(withoutNonce).to.not.include('nonce="')
      expect(withoutNonce).to.not.include('</script><img')
      expect(withoutNonce).to.include('\\u003c/script>\\u003cimg')
      expect(withoutNonce).to.include('key\\u003c1>')

      const nonce = 'abc123XYZ=='
      const withNonce = xOauthCore.closePagePostMessage(payload, 'key<1>', nonce)
      expect(withNonce).to.include(`<script nonce="${nonce}">\n`)
      expect(withNonce).to.not.include('<script>\n')
      expect(withNonce).to.include('\\u003c/script>\\u003cimg')
    })

    it('redirectPageWithResult attaches nonce to both <style> and <script>', () => {
      const withoutNonce = xOauthCore.redirectPageWithResult(
        { ok: true },
        'https://example.com/return',
        'caw:xverify:result',
      )
      expect(withoutNonce).to.include('<style>body{')
      expect(withoutNonce).to.include('<script>\n')
      expect(withoutNonce).to.not.include('nonce="')

      const nonce = 'redirNonce123=='
      const withNonce = xOauthCore.redirectPageWithResult(
        { ok: true },
        'https://example.com/return',
        'caw:xverify:result',
        nonce,
      )
      expect(withNonce).to.include(`<style nonce="${nonce}">body{`)
      expect(withNonce).to.include(`<script nonce="${nonce}">\n`)
    })
  })

  describe('Express HTTP integration', () => {
    const closePagePaths = [
      '/api/verify/x/callback?error=access_denied',
      '/api/verify/x/callback',
      '/api/verify/x/signup-callback?error=access_denied',
      '/api/verify/x/signup-callback',
    ]

    for (const path of closePagePaths) {
      it(`GET ${path} overrides global CSP with matching per-response nonce and no-store headers`, async () => {
        const res = await fetch(`${baseUrl}${path}`)
        const html = await res.text()

        expect(res.status).to.equal(200)
        expect(res.headers.get('content-type')).to.equal('text/html; charset=utf-8')
        expect(res.headers.get('cache-control')).to.equal('no-store')
        expect(res.headers.get('pragma')).to.equal('no-cache')

        const csp = res.headers.get('content-security-policy')
        expect(csp).to.be.a('string')
        expect(csp).to.not.include('sha256-')

        const match = csp!.match(
          /^default-src 'none'; script-src 'nonce-([^']+)'; style-src 'nonce-([^']+)'; base-uri 'none'; frame-ancestors 'none'$/,
        )
        expect(match, `unexpected CSP header: ${csp}`).to.not.be.null
        const scriptNonce = match![1]
        const styleNonce = match![2]
        expect(scriptNonce).to.equal(styleNonce)
        expect(Buffer.from(scriptNonce, 'base64').length).to.equal(16)

        expect(html).to.include(`<script nonce="${scriptNonce}">`)
        expect(html).to.not.include('<script>')
      })
    }

    it('redirect page response attaches matching nonce to both <style> and <script> with no-store headers', async () => {
      const res = await fetch(`${baseUrl}/api/verify/x/test-redirect`)
      const html = await res.text()

      expect(res.status).to.equal(200)
      expect(res.headers.get('content-type')).to.equal('text/html; charset=utf-8')
      expect(res.headers.get('cache-control')).to.equal('no-store')
      expect(res.headers.get('pragma')).to.equal('no-cache')

      const csp = res.headers.get('content-security-policy')
      const match = csp?.match(
        /^default-src 'none'; script-src 'nonce-([^']+)'; style-src 'nonce-([^']+)'; base-uri 'none'; frame-ancestors 'none'$/,
      )
      expect(match, `unexpected CSP header: ${csp}`).to.not.be.null
      const nonce = match![1]
      expect(match![2]).to.equal(nonce)

      expect(html).to.include(`<style nonce="${nonce}">`)
      expect(html).to.include(`<script nonce="${nonce}">`)
      expect(html).to.not.include('<style>')
      expect(html).to.not.include('<script>')
    })

    it('generates distinct nonces across consecutive requests', async () => {
      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/verify/x/callback?error=access_denied`),
        fetch(`${baseUrl}/api/verify/x/callback?error=access_denied`),
      ])
      const csp1 = res1.headers.get('content-security-policy')
      const csp2 = res2.headers.get('content-security-policy')
      expect(csp1).to.be.a('string')
      expect(csp2).to.be.a('string')
      expect(csp1).to.not.equal(csp2)
    })
  })
})
