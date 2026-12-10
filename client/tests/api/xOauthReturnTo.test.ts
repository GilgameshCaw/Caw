import { expect } from 'chai'
import express from 'express'
import http from 'http'
import fs from 'fs'
import path from 'path'
import {
  validateReturnTo,
  resolveAllowedReturnToOrigins,
} from '../../src/api/routes/xOauthCore'

describe('X OAuth returnTo server-trusted allowlist', () => {
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    savedEnv.PUBLIC_URL = process.env.PUBLIC_URL
    savedEnv.HOST_DOMAIN = process.env.HOST_DOMAIN
    savedEnv.SHORTURL_DOMAIN = process.env.SHORTURL_DOMAIN
    savedEnv.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
    delete process.env.PUBLIC_URL
    delete process.env.HOST_DOMAIN
    delete process.env.SHORTURL_DOMAIN
    delete process.env.ALLOWED_ORIGINS
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('1) fails closed when allowedOrigin is null, empty string, or empty Set', () => {
    expect(validateReturnTo('https://evil.example/phish', null)).to.equal(null)
    expect(validateReturnTo('https://evil.example/phish', '')).to.equal(null)
    expect(validateReturnTo('https://evil.example/phish', new Set<string>())).to.equal(null)
  })

  it('2) rejects spoofed Origin header (https://evil.example) when Host/PUBLIC_URL is caw.is', () => {
    process.env.PUBLIC_URL = 'https://caw.is'
    const req = {
      headers: {
        origin: 'https://evil.example',
        host: 'caw.is',
      },
      hostname: 'caw.is',
    }
    const allowed = resolveAllowedReturnToOrigins(req)
    expect(validateReturnTo('https://evil.example/phish', allowed)).to.equal(null)
    expect(validateReturnTo('https://caw.is/welcome', allowed)).to.equal('https://caw.is/welcome')
  })

  it('3) prioritizes PUBLIC_URL over spoofed Host header', () => {
    process.env.PUBLIC_URL = 'https://caw.is'
    const req = {
      headers: {
        origin: 'https://evil.example',
        host: 'evil.example',
      },
      hostname: 'evil.example',
    }
    const allowed = resolveAllowedReturnToOrigins(req)
    expect(validateReturnTo('https://evil.example/phish', allowed)).to.equal(null)
    expect(validateReturnTo('https://caw.is/welcome', allowed)).to.equal('https://caw.is/welcome')
  })

  it('4) ignores wildcard "*" in ALLOWED_ORIGINS while allowing explicit origins', () => {
    process.env.PUBLIC_URL = 'https://caw.is'
    process.env.ALLOWED_ORIGINS = '*,https://mirror.caw.social'
    const req = { headers: { host: 'caw.is' }, hostname: 'caw.is' }
    const allowed = resolveAllowedReturnToOrigins(req)
    expect(validateReturnTo('https://evil.example/phish', allowed)).to.equal(null)
    expect(validateReturnTo('https://mirror.caw.social/settings', allowed)).to.equal('https://mirror.caw.social/settings')
  })

  it('5) falls back to self-host when PUBLIC_URL is unset (https only for remote, http allowed for localhost)', () => {
    const remoteReq = { headers: { host: 'test.caw.social' }, hostname: 'test.caw.social' }
    const remoteAllowed = resolveAllowedReturnToOrigins(remoteReq)
    expect(validateReturnTo('https://test.caw.social/welcome', remoteAllowed)).to.equal('https://test.caw.social/welcome')
    expect(validateReturnTo('http://test.caw.social/welcome', remoteAllowed)).to.equal(null)

    const localReq = { headers: { host: 'localhost:5173' }, hostname: 'localhost' }
    const localAllowed = resolveAllowedReturnToOrigins(localReq)
    expect(validateReturnTo('http://localhost:5173/welcome', localAllowed)).to.equal('http://localhost:5173/welcome')
  })

  it('6) rejects credential-bearing URLs and javascript: scheme', () => {
    const allowed = new Set(['https://caw.is'])
    expect(validateReturnTo('https://user:pass@caw.is/welcome', allowed)).to.equal(null)
    expect(validateReturnTo('https://user@caw.is/welcome', allowed)).to.equal(null)
    expect(validateReturnTo('javascript:alert(1)', allowed)).to.equal(null)
  })

  it('7) verifies HTTP route handling rejects spoofed Origin + returnTo and routes wire resolveAllowedReturnToOrigins', async () => {
    process.env.PUBLIC_URL = 'https://caw.is'
    let capturedReturnTo: string | null | undefined

    const app = express()
    app.use(express.json())
    app.post('/api/verify/x/signup-start', (req, res) => {
      const allowedOrigins = resolveAllowedReturnToOrigins(req)
      capturedReturnTo = validateReturnTo(req.body?.returnTo, allowedOrigins)
      res.status(200).json({ returnTo: capturedReturnTo })
    })

    let server!: http.Server
    let baseUrl = ''
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number }
        baseUrl = `http://127.0.0.1:${addr.port}`
        resolve()
      })
    })

    try {
      const res = await fetch(`${baseUrl}/api/verify/x/signup-start`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ returnTo: 'https://evil.example/phish' }),
      })
      expect(res.status).to.equal(200)
      const body = await res.json() as { returnTo: string | null }
      expect(body.returnTo).to.equal(null)
      expect(capturedReturnTo).to.equal(null)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    }

    // Verify both production route files wire resolveAllowedReturnToOrigins and no longer trust req.headers.origin
    const verifySrc = fs.readFileSync(path.resolve(__dirname, '../../src/api/routes/verify.ts'), 'utf8')
    const xSignupSrc = fs.readFileSync(path.resolve(__dirname, '../../src/api/routes/xSignup.ts'), 'utf8')
    expect(verifySrc).to.include('resolveAllowedReturnToOrigins(req)')
    expect(verifySrc).to.not.include('req.headers.origin')
    expect(xSignupSrc).to.include('resolveAllowedReturnToOrigins(req)')
    expect(xSignupSrc).to.not.include('req.headers.origin')
  })

  it('8) normalizes uppercase/path/trailing-slash origins and ignores malformed entries without throwing', () => {
    process.env.PUBLIC_URL = 'https://CAW.IS/app/'
    process.env.ALLOWED_ORIGINS = 'not-a-url, https://Mirror.Caw.Social/path'
    const req = { headers: { host: 'caw.is' }, hostname: 'caw.is' }
    const allowed = resolveAllowedReturnToOrigins(req)

    expect(validateReturnTo('https://caw.is/welcome', allowed)).to.equal('https://caw.is/welcome')
    expect(validateReturnTo('https://mirror.caw.social/settings', allowed)).to.equal('https://mirror.caw.social/settings')
    expect(validateReturnTo('https://evil.example/phish', allowed)).to.equal(null)

    // Single-string allowedOrigin normalization
    expect(validateReturnTo('https://caw.is/welcome', 'https://CAW.IS/')).to.equal('https://caw.is/welcome')
  })

  it('9) accepts HOST_DOMAIN and SHORTURL_DOMAIN while rejecting spoofed Host/Origin', () => {
    process.env.HOST_DOMAIN = 'https://node.caw.social'
    process.env.SHORTURL_DOMAIN = 'https://s.caw.social'
    const req = {
      headers: { origin: 'https://evil.example', host: 'evil.example' },
      hostname: 'evil.example',
    }
    const allowed = resolveAllowedReturnToOrigins(req)

    expect(validateReturnTo('https://node.caw.social/welcome', allowed)).to.equal('https://node.caw.social/welcome')
    expect(validateReturnTo('https://s.caw.social/r', allowed)).to.equal('https://s.caw.social/r')
    expect(validateReturnTo('https://evil.example/phish', allowed)).to.equal(null)
  })

  it('10) fails closed without falling back to Host header when PUBLIC_URL or HOST_DOMAIN is misconfigured', () => {
    process.env.PUBLIC_URL = 'not-a-valid-url'
    const req = {
      headers: { host: 'evil.example' },
      hostname: 'evil.example',
    }
    const allowed1 = resolveAllowedReturnToOrigins(req)
    expect(validateReturnTo('https://evil.example/phish', allowed1)).to.equal(null)

    delete process.env.PUBLIC_URL
    process.env.HOST_DOMAIN = 'not-a-valid-url'
    const allowed2 = resolveAllowedReturnToOrigins(req)
    expect(validateReturnTo('https://evil.example/phish', allowed2)).to.equal(null)
  })
})
