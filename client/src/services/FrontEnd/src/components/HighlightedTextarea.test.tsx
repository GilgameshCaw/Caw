// @vitest-environment jsdom
import React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import HighlightedTextarea from './HighlightedTextarea'

vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))

afterEach(cleanup)

describe('HighlightedTextarea email highlighting', () => {
  const cases: Array<[string, string[], number[]?]> = [
    ['support@example.com', []],
    ['info@my-site.jp', []],
    ['@bob support@example.com', ['@bob']],
    ['@example support@example.com @example', ['@example', '@example']],
    ['連絡はinfo@my-site.jpです @猫', ['@猫']],
    ['https://x.com/@a #猫 $CAW ＠東京', ['https://x.com/@a', '#猫', '$CAW', '＠東京']],
    ['support@example.com', [], [7]],
    ['support@example.com', [], [15]],
    ['😀 a@b.co\n@bob', ['@bob']],
    ['a@localhost', ['@localhost']],
    ['@alice.com', ['@alice']],
    ['user＠example.com', ['＠example']],
    ['a@b.co x@y.jp', [], [1, 6, 8]],
    ['support@ex', ['@ex']],
    ['support@example.c', ['@example']],
    ['a.b+tag@sub.example.co.jp @ok', ['@ok']],
  ]

  for (const [value, expected, breaks = []] of cases) {
    it(`highlights ${JSON.stringify(value)} with breaks [${breaks}]`, () => {
      const { container, getByRole } = render(
        <HighlightedTextarea value={value} onChange={() => {}} chunkBoundaries={breaks} />
      )
      const highlighted = container.querySelectorAll('span.text-amber-800')
      expect(Array.from(highlighted, node => node.textContent)).toEqual(expected)
      expect((getByRole('textbox') as HTMLTextAreaElement).value).toBe(value)
      expect(container.querySelectorAll('[data-chunk-break]')).toHaveLength(breaks.length)
    })
  }
})
