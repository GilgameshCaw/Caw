import { describe, it, expect } from 'vitest'
import {
  sanitizeDisplayMediaMimeType,
  SAFE_DOWNLOAD_MIME_TYPE,
  createSafeDownloadBlob,
} from './safeMediaMime'

describe('safeMediaMime', () => {
  it('accepts and normalizes allowed non-active display media MIME types', () => {
    expect(sanitizeDisplayMediaMimeType('image/png')).toBe('image/png')
    expect(sanitizeDisplayMediaMimeType('IMAGE/PNG; charset=utf-8')).toBe('image/png')
    expect(sanitizeDisplayMediaMimeType(' image/jpeg ')).toBe('image/jpeg')
    expect(sanitizeDisplayMediaMimeType('image/gif')).toBe('image/gif')
    expect(sanitizeDisplayMediaMimeType('image/webp')).toBe('image/webp')
    expect(sanitizeDisplayMediaMimeType('image/avif')).toBe('image/avif')
    expect(sanitizeDisplayMediaMimeType('image/bmp')).toBe('image/bmp')
    expect(sanitizeDisplayMediaMimeType('video/mp4; codecs="avc1"')).toBe('video/mp4')
    expect(sanitizeDisplayMediaMimeType('video/webm;codecs=vp9,opus')).toBe('video/webm')
    expect(sanitizeDisplayMediaMimeType('video/quicktime')).toBe('video/quicktime')
    expect(sanitizeDisplayMediaMimeType('video/ogg')).toBe('video/ogg')
  })

  it('rejects active content, unknown, and empty MIME types with null', () => {
    expect(sanitizeDisplayMediaMimeType('image/svg+xml')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('image/svg+xml;charset=utf-8')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('text/html')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('application/xhtml+xml')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('text/javascript')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('application/javascript')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('   ')).toBeNull()
    expect(sanitizeDisplayMediaMimeType('application/pdf')).toBeNull()
    expect(sanitizeDisplayMediaMimeType(null)).toBeNull()
    expect(sanitizeDisplayMediaMimeType(undefined)).toBeNull()
  })

  it('exports application/octet-stream and createSafeDownloadBlob forces octet-stream type', () => {
    expect(SAFE_DOWNLOAD_MIME_TYPE).toBe('application/octet-stream')
    const blob = createSafeDownloadBlob(new Uint8Array([1, 2, 3]))
    expect(blob).toBeInstanceOf(Blob)
    expect(blob.type).toBe('application/octet-stream')
  })
})
