export const OG_IMAGE_FETCH_BYTES_CAP = 10_000_000 // 10 MB

/**
 * Stream-read a fetch Response body up to `capBytes`, aborting cleanly if the
 * body exceeds the cap or if `signal` aborts mid-stream.
 */
export async function readBoundedResponseBody(
  res: Response,
  capBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (!Number.isFinite(capBytes) || capBytes <= 0) return null

  const clHeader = res.headers.get('content-length')
  if (clHeader !== null) {
    const cl = Number(clHeader)
    if (Number.isFinite(cl) && cl > capBytes) {
      res.body?.cancel().catch(() => {})
      return null
    }
  }

  const reader = res.body?.getReader()
  if (!reader) return null

  if (signal?.aborted) {
    reader.cancel().catch(() => {})
    return null
  }

  const onAbort = () => {
    reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > capBytes) {
        reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
  } catch {
    reader.cancel().catch(() => {})
    return null
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
