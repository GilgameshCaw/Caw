// src/utils/bugReportImageUrls.ts
// Pure URL validation/sanitization helpers for bug report imageUrls.
// Kept free of prisma / ioredis imports for fast offline unit testing.

export const MAX_BUG_REPORT_IMAGES = 5
export const MAX_BUG_REPORT_IMAGE_URL_LEN = 1000
const MAX_RAW_SEGMENTS = 20

const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f\s]/
const PLACEHOLDER_ORIGIN = 'https://placeholder.invalid'

function isSafeUploadsPath(pathname: string): boolean {
  if (!pathname.startsWith('/uploads/')) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return false
  }
  if (!decoded.startsWith('/uploads/') || decoded.includes('..') || decoded.includes('\\')) {
    return false
  }
  return true
}

export function isSafeBugReportImageUrl(url: string): boolean {
  if (!url || url.length > MAX_BUG_REPORT_IMAGE_URL_LEN) return false
  if (UNSAFE_CHARS_RE.test(url)) return false

  if (url.startsWith('/')) {
    if (url.startsWith('//') || url.includes('\\')) return false
    try {
      const parsed = new URL(url, PLACEHOLDER_ORIGIN)
      if (parsed.origin !== PLACEHOLDER_ORIGIN) return false
      return isSafeUploadsPath(parsed.pathname)
    } catch {
      return false
    }
  }

  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function sanitizeBugReportImageUrls(raw: unknown): string | null {
  if (typeof raw !== 'string') return null

  const safe: string[] = []
  for (const part of raw.split('|||', MAX_RAW_SEGMENTS)) {
    const trimmed = part.trim()
    if (!isSafeBugReportImageUrl(trimmed)) continue
    safe.push(trimmed)
    if (safe.length >= MAX_BUG_REPORT_IMAGES) break
  }

  return safe.length > 0 ? safe.join('|||') : null
}
