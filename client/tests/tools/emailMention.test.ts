import { strict as assert } from 'node:assert'
import { isEmailMention } from '../../src/services/FrontEnd/src/utils/emailMention'

describe('email addresses in rendered mentions', () => {
  const cases: Array<[string, boolean]> = [
    ['support@example.com', true],
    ['a.b+tag@sub.example.co.jp', true],
    ['USER@EXAMPLE.COM.', true],
    ['info@my-site.jp', true],
    ['user_2@host42.net', true],
    ['<a@b.org>', true],
    ['(support@example.com)', true],
    ['mailto:help@example.org', true],
    ['連絡はinfo@my-site.jpです', true],
    ['test_@example.net', true],
    ['name+@example.net', true],
    ['name-@example.net', true],
    ['name%@example.net', true],
    ['😀 contact a@b.co!', true],
    ['#team user@domain.dev', true],
    ['first line\nhelp@example.org', true],
    ['123@host.io', true],
    ['@alice', false],
    ['@alice.com', false],
    ['hi @alice.com', false],
    ['hello@alice', false],
    ['ありがとう@aliceさん', false],
    ['@7', false],
    ['-@alice.com', false],
    ['+@bob.net', false],
    ['user.@example.com', false],
    ['café@example.com', false],
    ['a@localhost', false],
    ['user＠example.com', false],
    ['https://example.com/@alice', false],
    ['user@example.c', false],
    ['user@-bad.com', false],
    ['user@bad-.com', false],
    ['user@a..net', false],
    ['user@example.co_uk', false],
    ['user@example.com2', false],
    ['hi@alice. how are you', false],
    ['@', false],
  ]
  for (const [text, expected] of cases) {
    it(JSON.stringify(text), () => {
      assert.equal(isEmailMention(text, text.search(/[@＠]/)), expected)
    })
  }

  it('checks each occurrence even when the name is repeated', () => {
    const text = '@example support@example.com @example'
    assert.deepEqual([0, 16, 29].map(i => isEmailMention(text, i)), [false, true, false])
  })

  it('resets the domain matcher on every call', () => {
    const text = 'a@b.org c@d.net'
    assert.deepEqual([9, 1, 1, 9].map(i => isEmailMention(text, i)), [true, true, true, true])
  })
})
