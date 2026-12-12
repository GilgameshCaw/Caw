import { describe, it, expect } from 'vitest'
import {
  isSafeBugReportImageUrl,
  parseSafeBugReportImageUrls,
  MAX_BUG_REPORT_IMAGES,
  MAX_BUG_REPORT_IMAGE_URL_LEN,
} from './bugReportImageUrls'

describe('bugReportImageUrls (frontend admin render validation)', () => {
  it('accepts https, http, same-origin relative paths, and |||-joined multiple URLs', () => {
    expect(isSafeBugReportImageUrl('https://cdn.example.com/img/a.png')).toBe(true)
    expect(isSafeBugReportImageUrl('http://media.example.com/img/b.jpg')).toBe(true)
    expect(isSafeBugReportImageUrl('/uploads/report-1.webp')).toBe(true)

    const raw = ' https://cdn.example.com/1.png ||| http://example.com/2.jpg ||| /uploads/report-1.webp '
    expect(parseSafeBugReportImageUrls(raw)).toEqual([
      'https://cdn.example.com/1.png',
      'http://example.com/2.jpg',
      '/uploads/report-1.webp',
    ])
  })

  it('rejects dangerous schemes, protocol-relative URLs, backslash tricks, control chars, and empty/nullish inputs', () => {
    const dangerous = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      '  javascript:alert(1)  ',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'vbscript:msgbox(1)',
      'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
      'file:///etc/passwd',
      '//evil.example/a.png',
      '/\\evil.example/a.png',
      'https://example.com/a.png\nEvil',
      'https://example.com/a\t.png',
      'https://example.com/a\x00.png',
      'https://example.com/a b.png',
      '',
      '   ',
    ]

    for (const bad of dangerous) {
      expect(isSafeBugReportImageUrl(bad.trim())).toBe(false)
      expect(parseSafeBugReportImageUrls(bad)).toEqual([])
    }

    expect(parseSafeBugReportImageUrls(null)).toEqual([])
    expect(parseSafeBugReportImageUrls(undefined)).toEqual([])
    expect(parseSafeBugReportImageUrls(123 as any)).toEqual([])
  })

  it('keeps only safe URLs from mixed input, caps at 5 images, and drops URLs exceeding 1000 chars', () => {
    const mixed = [
      'javascript:alert(1)',
      'https://cdn.example.com/ok1.png',
      '//evil.example/x.png',
      '/uploads/ok2.webp',
      'data:image/png;base64,AAAA',
    ].join('|||')
    expect(parseSafeBugReportImageUrls(mixed)).toEqual([
      'https://cdn.example.com/ok1.png',
      '/uploads/ok2.webp',
    ])

    const sevenUrls = Array.from({ length: 7 }, (_, i) => `https://cdn.example.com/${i}.png`).join('|||')
    const capped = parseSafeBugReportImageUrls(sevenUrls)
    expect(capped).toHaveLength(MAX_BUG_REPORT_IMAGES)
    expect(capped[4]).toBe('https://cdn.example.com/4.png')

    const prefix = 'https://cdn.example.com/'
    const exactMax = prefix + 'a'.repeat(MAX_BUG_REPORT_IMAGE_URL_LEN - prefix.length)
    const overMax = exactMax + 'b'
    expect(isSafeBugReportImageUrl(exactMax)).toBe(true)
    expect(isSafeBugReportImageUrl(overMax)).toBe(false)
    expect(parseSafeBugReportImageUrls(`${overMax}|||${exactMax}`)).toEqual([exactMax])
  })

  it('restricts relative paths and same-origin absolute URLs to /uploads/ without traversal and handles huge separator floods safely', () => {
    for (const validUrl of [
      'https://caw.social/uploads/images/abc.webp',
      'https://s.caw.social/uploads/images/abc.webp',
      'http://localhost:4000/uploads/images/abc.webp',
      '/uploads/images/abc.webp',
      '/uploads/images/report-1.webp',
    ]) {
      expect(isSafeBugReportImageUrl(validUrl, 'https://caw.social')).toBe(true)
      expect(parseSafeBugReportImageUrls(validUrl, 'https://caw.social')).toEqual([validUrl])
    }

    for (const badRel of [
      '/api/bug-reports',
      '/uploads/../api/secret',
      '/uploads/..\\x',
      '/uploads/%2e%2e/api/secret',
      '/uploads/%2E%2E/api/secret',
      '/uploads/%ZZ/a.png',
    ]) {
      expect(isSafeBugReportImageUrl(badRel, 'https://caw.social')).toBe(false)
      expect(parseSafeBugReportImageUrls(badRel, 'https://caw.social')).toEqual([])
    }

    // Same-origin absolute URLs outside /uploads/ must be rejected
    expect(isSafeBugReportImageUrl('https://caw.social/api/bug-reports', 'https://caw.social')).toBe(false)
    expect(isSafeBugReportImageUrl('https://caw.social/uploads/%2e%2e/api/bug-reports', 'https://caw.social')).toBe(false)
    expect(parseSafeBugReportImageUrls(
      'https://caw.social/api/bug-reports|||https://caw.social/uploads/%2e%2e/api/bug-reports|||https://caw.social/uploads/images/abc.webp',
      'https://caw.social',
    )).toEqual(['https://caw.social/uploads/images/abc.webp'])

    expect(parseSafeBugReportImageUrls('|||'.repeat(50_000))).toEqual([])
  })
})
