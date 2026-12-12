import { expect } from 'chai'
import {
  isSafeBugReportImageUrl,
  sanitizeBugReportImageUrls,
  MAX_BUG_REPORT_IMAGES,
  MAX_BUG_REPORT_IMAGE_URL_LEN,
} from '../../src/utils/bugReportImageUrls'

describe('bugReportImageUrls (backend ingest validation)', () => {
  it('accepts https, http, same-origin relative paths, and |||-joined multiple URLs', () => {
    expect(isSafeBugReportImageUrl('https://cdn.example.com/img/a.png')).to.equal(true)
    expect(isSafeBugReportImageUrl('http://localhost:3000/img/b.jpg')).to.equal(true)
    expect(isSafeBugReportImageUrl('/uploads/report-1.webp')).to.equal(true)

    const raw = ' https://cdn.example.com/1.png ||| http://example.com/2.jpg ||| /uploads/report-1.webp '
    expect(sanitizeBugReportImageUrls(raw)).to.equal(
      'https://cdn.example.com/1.png|||http://example.com/2.jpg|||/uploads/report-1.webp',
    )
  })

  it('rejects dangerous schemes, protocol-relative URLs, backslash tricks, control chars, and non-strings', () => {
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
      expect(isSafeBugReportImageUrl(bad.trim()), `expected unsafe: ${JSON.stringify(bad)}`).to.equal(false)
      expect(sanitizeBugReportImageUrls(bad), `expected null for: ${JSON.stringify(bad)}`).to.equal(null)
    }

    expect(sanitizeBugReportImageUrls(null)).to.equal(null)
    expect(sanitizeBugReportImageUrls(undefined)).to.equal(null)
    expect(sanitizeBugReportImageUrls(123)).to.equal(null)
    expect(sanitizeBugReportImageUrls(['https://example.com/a.png'])).to.equal(null)
  })

  it('keeps only safe URLs from mixed input, caps at 5 images, and drops URLs exceeding 1000 chars', () => {
    const mixed = [
      'javascript:alert(1)',
      'https://cdn.example.com/ok1.png',
      '//evil.example/x.png',
      '/uploads/ok2.webp',
      'data:image/png;base64,AAAA',
    ].join('|||')
    expect(sanitizeBugReportImageUrls(mixed)).to.equal('https://cdn.example.com/ok1.png|||/uploads/ok2.webp')

    const sevenUrls = Array.from({ length: 7 }, (_, i) => `https://cdn.example.com/${i}.png`).join('|||')
    const capped = sanitizeBugReportImageUrls(sevenUrls)
    expect(capped).to.not.equal(null)
    expect(capped!.split('|||')).to.have.lengthOf(MAX_BUG_REPORT_IMAGES)
    expect(capped!.split('|||')[4]).to.equal('https://cdn.example.com/4.png')

    const prefix = 'https://cdn.example.com/'
    const exactMax = prefix + 'a'.repeat(MAX_BUG_REPORT_IMAGE_URL_LEN - prefix.length)
    const overMax = exactMax + 'b'
    expect(isSafeBugReportImageUrl(exactMax)).to.equal(true)
    expect(isSafeBugReportImageUrl(overMax)).to.equal(false)
    expect(sanitizeBugReportImageUrls(`${overMax}|||${exactMax}`)).to.equal(exactMax)
  })

  it('restricts relative paths to /uploads/ without traversal and handles huge separator floods safely', () => {
    for (const validUrl of [
      'https://caw.social/uploads/images/abc.webp',
      'https://s.caw.social/uploads/images/abc.webp',
      'http://localhost:4000/uploads/images/abc.webp',
      '/uploads/images/abc.webp',
      '/uploads/images/report-1.webp',
    ]) {
      expect(isSafeBugReportImageUrl(validUrl), `expected safe: ${validUrl}`).to.equal(true)
      expect(sanitizeBugReportImageUrls(validUrl)).to.equal(validUrl)
    }

    for (const badRel of [
      '/api/bug-reports',
      '/uploads/../api/secret',
      '/uploads/..\\x',
      '/uploads/%2e%2e/api/secret',
      '/uploads/%2E%2E/api/secret',
      '/uploads/%ZZ/a.png',
    ]) {
      expect(isSafeBugReportImageUrl(badRel), `expected unsafe: ${badRel}`).to.equal(false)
      expect(sanitizeBugReportImageUrls(badRel)).to.equal(null)
    }

    expect(sanitizeBugReportImageUrls('|||'.repeat(50_000))).to.equal(null)
  })
})
