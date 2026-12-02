import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'node:test'
import { waitForApi } from '../src/steps/update.js'

const cases = [
  ['transient 404', [404, 503, 200], false, '/api/ready', 0],
  ['persistent unknown 404', [404], false, null, 0],
  ['known legacy API', [404], true, '/api/health', 1],
  ['readiness 503 despite opt-in', [503], true, null, 0],
  ['404 after a readiness 503', [503, 404], true, null, 0],
]

test('readiness fallback', { concurrency: true }, async t => {
  await Promise.all(cases.map(([name, statuses, legacy, expected, expectedHealthCalls]) => t.test(name, async () => {
    let readyCalls = 0
    let healthCalls = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/api/ready') {
        const status = statuses[Math.min(readyCalls++, statuses.length - 1)]
        res.writeHead(status).end()
      } else {
        healthCalls++
        res.writeHead(200).end()
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const probe = waitForApi(server.address().port, legacy)
      if (expected) {
        assert.equal(await probe, expected)
      } else {
        await assert.rejects(probe, /\/api\/ready did not return HTTP 200 within 30 seconds/)
        assert.ok(readyCalls > 1)
      }
      assert.equal(healthCalls, expectedHealthCalls)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })))
})
