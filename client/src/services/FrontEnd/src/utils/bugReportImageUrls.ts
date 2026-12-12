// Defense-in-depth URL validation for BugReportsAdmin image rendering.
// Mirrors client/src/utils/bugReportImageUrls.ts so legacy rows already
// stored in the DB cannot inject javascript:/data:/protocol-relative URLs,
// and restricts same-origin absolute URLs to /uploads/.

export const MAX_BUG_REPORT_IMAGES = 5
export const MAX_BUG_REPORT_IMAGE_URL_LEN = 1000
const MAX_RAW_SEGMENTS = 20

const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f\s]/
const PLACEHOLDER_ORIGIN = 'https://placeholder.invalid'

function defaultCurrentOrigin(): string | undefined {
  return typeof window !== 'undefined' ? window.location.origin : undefined
}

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

export function isSafeBugReportImageUrl(
  url: string,
  currentOrigin: string | undefined = defaultCurrentOrigin(),
): boolean {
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
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    if (currentOrigin && parsed.origin === currentOrigin) {
      return isSafeUploadsPath(parsed.pathname)
    }
    return true
  } catch {
    return false
  }
}

export function parseSafeBugReportImageUrls(
  raw: string | null | undefined,
  currentOrigin: string | undefined = defaultCurrentOrigin(),
): string[] {
  if (typeof raw !== 'string') return []

  const safe: string[] = []
  for (const part of raw.split('|||', MAX_RAW_SEGMENTS)) {
    const trimmed = part.trim()
    if (!isSafeBugReportImageUrl(trimmed, currentOrigin)) continue
    safe.push(trimmed)
    if (safe.length >= MAX_BUG_REPORT_IMAGES) break
  }

  return safe
}
