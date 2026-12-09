/**
 * Bounded response body readers for outbound HTTP fetches.
 *
 * Prevents unbounded memory growth (OOM bombs) when fetching untrusted external
 * URLs, and ensures callers keep AbortController timeouts active until body
 * consumption completes.
 */

export async function readResponseBytes(res: Response, maxBytes: number): Promise<Buffer | null> {
  const clHeader = res.headers.get('content-length')
  if (clHeader !== null) {
    const cl = Number(clHeader)
    if (Number.isFinite(cl) && cl > 0 && cl > maxBytes) {
      res.body?.cancel().catch(() => {})
      return null
    }
  }

  if (!res.body) {
    const ab = await res.arrayBuffer()
    if (ab.byteLength > maxBytes) return null
    return Buffer.from(ab)
  }

  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        reader.cancel().catch(() => {})
        return null
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
    return Buffer.concat(chunks, total)
  } finally {
    reader.releaseLock()
  }
}

export async function readResponseTextPrefix(res: Response, maxBytes: number): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: false })

  if (!res.body) {
    const ab = await res.arrayBuffer()
    const slice = ab.byteLength > maxBytes ? new Uint8Array(ab, 0, maxBytes) : new Uint8Array(ab)
    return decoder.decode(slice)
  }

  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining))
          total += remaining
        }
        reader.cancel().catch(() => {})
        break
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      total += value.byteLength
      if (total >= maxBytes) {
        reader.cancel().catch(() => {})
        break
      }
    }
    return decoder.decode(Buffer.concat(chunks, total))
  } finally {
    reader.releaseLock()
  }
}
