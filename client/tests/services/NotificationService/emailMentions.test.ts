import { strict as assert } from 'node:assert'
import { NotificationService } from '../../../src/services/NotificationService'

describe('NotificationService.extractMentions around email addresses', () => {
  const cases: Array<[string, string[]]> = [
    ['support@example.com', []],
    ['a.b+tag@sub.example.co.jp', []],
    ['<a@b.org>', []],
    ['連絡はinfo@my-site.jpです', []],
    ['USER@EXAMPLE.COM.', []],
    ['user_2@host42.net', []],
    ['(one@a.org), two@b.com!', []],
    ['mailto:help@example.org', []],
    ['contact@example.com\n@alice', ['alice']],
    ['連絡先はsupport@example.com、@aliceさん', ['alice']],
    ['@bob a@host.net @carol', ['bob', 'carol']],
    ['a@example.com @alice @example', ['alice', 'example']],
    ['@example a@example.com @example', ['example']],
    ['@aliceさん', ['alice']],
    ['ありがとう@aliceさん', ['alice']],
    ['@alice.com', ['alice']],
    ['hi @alice.com', ['alice']],
    ['@7', ['7']],
    ['@user_1', ['user_1']],
    ['@Alice @alice @Alice', ['Alice', 'alice']],
    ['@a @a @b', ['a', 'b']],
    ['hello@alice', ['alice']],
    ['@alice. @bob!', ['alice', 'bob']],
    ['@alice@bob', ['alice', 'bob']],
    ['@', []],
    ['', []],
    ['support＠example.com', []],
    ['-@alice.com', ['alice']],
    ['+@bob.net', ['bob']],
    ['test_@example.net', []],
  ]

  for (const [input, expected] of cases) {
    it(JSON.stringify(input), () => {
      assert.deepEqual(NotificationService.extractMentions(input), expected)
    })
  }

  const names = Array.from({ length: NotificationService.MAX_MENTIONS_PER_CAW }, (_, i) => 'u' + (i + 1))
  const all = names.map(name => '@' + name).join(' ')

  it('keeps the last valid mention after an email address', () => {
    assert.deepEqual(NotificationService.extractMentions('support@example.com ' + all), names)
  })

  it('still caps distinct mentions in order', () => {
    assert.deepEqual(NotificationService.extractMentions('@u1 ' + all + ' @extra'), names)
  })
})
