/**
 * Bounded async stream reader for raw binary uploads (e.g. POST /api/upload/encrypted).
 *
 * Checks cumulative byte length BEFORE buffering each chunk and immediately
 * aborts iteration on overflow so an attacker cannot OOM the process with an
 * unbounded application/octet-stream body.
 */

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number

  constructor(maxBytes: number) {
    super(`Payload exceeds maximum allowed size of ${maxBytes} bytes`)
    this.name = 'PayloadTooLargeError'
    this.maxBytes = maxBytes
  }
}

export async function readBoundedStream(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let totalBytes = 0

  for await (const rawChunk of stream) {
    const buf = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : typeof rawChunk === 'string'
        ? Buffer.from(rawChunk)
        : Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)

    if (totalBytes + buf.length > maxBytes) {
      chunks.length = 0
      throw new PayloadTooLargeError(maxBytes)
    }

    if (buf.length > 0) {
      chunks.push(buf)
      totalBytes += buf.length
    }
  }

  return totalBytes === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes)
}
