import { expect } from 'chai'
import { readResponseBytes, readResponseTextPrefix } from '../../src/api/util/boundedRead'
import { extractMetadata } from '../../src/api/routes/shorturl'

function makeChunkedResponse(
  chunks: Uint8Array[],
  opts: { headers?: Record<string, string>; onCancel?: () => void } = {},
): Response {
  let index = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
      } else {
        controller.close()
      }
    },
    cancel() {
      opts.onCancel?.()
    },
  })
  return new Response(stream, { status: 200, headers: opts.headers })
}

function makeStallingResponse(signal: AbortSignal, firstChunk?: Uint8Array): Response {
  let sentFirst = false
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (firstChunk && !sentFirst) {
        sentFirst = true
        controller.enqueue(firstChunk)
        return
      }
      return new Promise<void>((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason ?? new Error('Aborted'))
          return
        }
        signal.addEventListener(
          'abort',
          () => reject(signal.reason ?? new Error('Aborted')),
          { once: true },
        )
      })
    },
  })
  return new Response(stream, { status: 200 })
}

describe('boundedRead', () => {
  describe('readResponseBytes', () => {
    it('reads normal-sized response completely', async () => {
      const payload = Buffer.from('hello world')
      const res = makeChunkedResponse([payload.subarray(0, 5), payload.subarray(5)])
      const buf = await readResponseBytes(res, 1024)
      expect(buf?.toString('utf8')).to.equal('hello world')
    })

    it('returns null immediately and cancels body when Content-Length exceeds maxBytes', async () => {
      let cancelled = false
      const res = makeChunkedResponse([Buffer.from('abc')], {
        headers: { 'content-length': '5000' },
        onCancel: () => { cancelled = true },
      })
      const buf = await readResponseBytes(res, 100)
      expect(buf).to.equal(null)
      expect(cancelled).to.equal(true)
    })

    it('aborts and cancels stream when chunked body exceeds maxBytes', async () => {
      let cancelled = false
      const chunk = Buffer.alloc(60, 0x41)
      const res = makeChunkedResponse([chunk, chunk, chunk], {
        onCancel: () => { cancelled = true },
      })
      const buf = await readResponseBytes(res, 100)
      expect(buf).to.equal(null)
      expect(cancelled).to.equal(true)
    })

    it('rejects when AbortController aborts a stalling body stream', async () => {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(new Error('timeout')), 30)
      try {
        const res = makeStallingResponse(ctrl.signal, Buffer.from('partial'))
        let failed = false
        try {
          await readResponseBytes(res, 1024)
        } catch {
          failed = true
        }
        expect(failed).to.equal(true)
      } finally {
        clearTimeout(timer)
      }
    })
  })

  describe('readResponseTextPrefix', () => {
    it('reads normal HTML completely', async () => {
      const html = '<html><head><title>Normal</title></head><body>ok</body></html>'
      const res = makeChunkedResponse([Buffer.from(html)])
      const text = await readResponseTextPrefix(res, 1024)
      expect(text).to.equal(html)
    })

    it('truncates oversized HTML at maxBytes, preserves leading og:title, and cancels stream', async () => {
      let cancelled = false
      const head = '<html><head><meta property="og:title" content="Bounded Title"></head><body>'
      const filler = Buffer.alloc(1024, 0x78) // 'x' * 1024
      const res = makeChunkedResponse([Buffer.from(head), filler, filler, filler], {
        headers: { 'content-length': '50000' },
        onCancel: () => { cancelled = true },
      })
      const text = await readResponseTextPrefix(res, 200)
      expect(Buffer.byteLength(text, 'utf8')).to.be.at.most(200)
      expect(text).to.include('Bounded Title')
      expect(cancelled).to.equal(true)
    })

    it('preserves multi-byte UTF-8 characters split across chunk boundaries', async () => {
      const html = '<html><head><meta property="og:title" content="日本語タイトルテスト"></head></html>'
      const raw = Buffer.from(html, 'utf8')
      // Split right in the middle of a 3-byte Japanese UTF-8 character
      const splitIdx = raw.indexOf(Buffer.from('日本語', 'utf8')) + 1
      const res = makeChunkedResponse([raw.subarray(0, splitIdx), raw.subarray(splitIdx)])
      const text = await readResponseTextPrefix(res, 1024)
      expect(text).to.equal(html)
    })

    it('rejects when AbortController aborts a stalling HTML stream', async () => {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(new Error('timeout')), 30)
      try {
        const res = makeStallingResponse(ctrl.signal, Buffer.from('<html><head>'))
        let failed = false
        try {
          await readResponseTextPrefix(res, 1024)
        } catch {
          failed = true
        }
        expect(failed).to.equal(true)
      } finally {
        clearTimeout(timer)
      }
    })
  })

  describe('shorturl.extractMetadata', () => {
    const origFetch = globalThis.fetch

    afterEach(() => {
      globalThis.fetch = origFetch
    })

    it('caps oversized HTML stream at 1 MB while still extracting og:title', async () => {
      let cancelled = false
      let emittedBytes = 0
      const head = Buffer.from('<html><head><meta property="og:title" content="Huge Page OG"></head><body>')
      const chunk = Buffer.alloc(256 * 1024, 0x61) // 256 KB per chunk

      globalThis.fetch = (async () => {
        let sent = 0
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === 0) {
              sent++
              emittedBytes += head.byteLength
              controller.enqueue(head)
              return
            }
            if (sent <= 12) { // up to 3 MB if unbounded
              sent++
              emittedBytes += chunk.byteLength
              controller.enqueue(chunk)
              return
            }
            controller.close()
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }) as any

      const meta = await extractMetadata('https://93.184.216.34/huge')
      expect(meta.title).to.equal('Huge Page OG')
      expect(cancelled).to.equal(true)
      expect(emittedBytes).to.be.lessThan(2 * 1024 * 1024)
    })

    it('aborts a slow body stream that stalls after headers via the 5s timeout', async function () {
      this.timeout(10_000)
      let signalAborted = false

      globalThis.fetch = (async (_url: any, init?: RequestInit) => {
        const sig = init!.signal!
        sig.addEventListener('abort', () => { signalAborted = true }, { once: true })
        return makeStallingResponse(sig, Buffer.from('<html><head>'))
      }) as any

      const meta = await extractMetadata('https://93.184.216.34/stall')
      expect(meta).to.deep.equal({})
      expect(signalAborted).to.equal(true)
    })

    it('skips body read and cancels stream for non-text Content-Type responses', async () => {
      let pullCount = 0
      let cancelled = false

      globalThis.fetch = (async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pullCount++
            if (pullCount <= 5) {
              controller.enqueue(Buffer.alloc(1024, 0xff))
            } else {
              controller.close()
            }
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        })
      }) as any

      const meta = await extractMetadata('https://93.184.216.34/blob.bin')
      expect(meta).to.deep.equal({})
      expect(cancelled).to.equal(true)
      // ReadableStream may pre-pull 1 chunk due to default highWaterMark=1, but must not drain the stream
      expect(pullCount).to.be.at.most(1)
    })
  })
})
