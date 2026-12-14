/**
 * safeMediaMime.ts
 *
 * Strict allowlist for non-active media MIME types rendered via same-origin
 * blob: URLs, plus an inert MIME type for attachment downloads.
 *
 * Prevents same-origin XSS from attacker-controlled MIME types such as
 * image/svg+xml, text/html, application/xhtml+xml, or application/javascript.
 */

const ALLOWED_DISPLAY_MEDIA_MIME_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
])

export const SAFE_DOWNLOAD_MIME_TYPE = 'application/octet-stream'

/**
 * Create a Blob forced to the inert application/octet-stream MIME type for
 * safe attachment downloads (never inheriting active content types).
 */
export function createSafeDownloadBlob(data: BlobPart): Blob {
  return new Blob([data], { type: SAFE_DOWNLOAD_MIME_TYPE })
}

/**
 * Normalize and validate a display media MIME type against the non-active
 * allowlist. Returns the normalized lowercase MIME type (without parameters)
 * if allowed, or `null` if empty, malformed, unknown, or active content.
 */
export function sanitizeDisplayMediaMimeType(
  mimeType: string | null | undefined,
): string | null {
  if (typeof mimeType !== 'string') return null
  const normalized = mimeType.split(';')[0].trim().toLowerCase()
  if (!normalized) return null
  return ALLOWED_DISPLAY_MEDIA_MIME_TYPES.has(normalized) ? normalized : null
}
