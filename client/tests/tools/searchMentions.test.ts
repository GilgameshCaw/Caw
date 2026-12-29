import { strict as assert } from 'node:assert'
import { extractSearchMentions } from '../../src/tools/searchMentions'

describe('extractSearchMentions', () => {
  const cases: Array<[string, string[]]> = [
    ['', []],
    ['plain text @ ＠', []],
    ['@Alice @alice ＠BOB', ['alice', 'alice', 'bob']],
    ['@猫 ＠東京 @aliceさん', ['猫', '東京', 'aliceさん']],
    ['@abc_12 @123 @123abc', ['abc_12', '123abc']],
    ['@İ @𠮷', ['i\u0307', '𠮷']],
    ['#topic $coin ＃猫 ＄CAW @ok', ['ok']],
    ['https://youtube.com/@alice', []],
    ['http://example.org/?user=@bob', []],
    ['https://example.org/#@name', []],
    ['https://example.org/＠猫', []],
    ['https://example.org/@a/@b?next=@c#@d', []],
    ['@bob https://example.org/@alice ＠carol', ['bob', 'carol']],
    ['https://a.org/@x @y https://b.org/@z', ['y']],
    ['https://a.org/@x\n@next', ['next']],
    ['(https://example.org/@x), @bob', ['bob']],
    ['<https://example.org/@x>@bob', ['bob']],
    ['https://x.com/s/abc/@bob @next', ['next']],
    ['https://caw.social/s/abc12 and @bob', ['bob']],
    ['@https://x.com/a#b', ['https']],
    ['$x1https://medium.com/@bob/a.b', ['bob']],
    ['#https://example.org/@bob', ['bob']],
    ['@a https://example.org/@a @a', ['a', 'a']],
    ['@a '.repeat(20), Array(20).fill('a')],
    // Email addresses and compatibility with existing mention rules.
    ['support@example.com', []],
    ['info@my-site.jp', []],
    ['a.b+tag@sub.example.co.jp', []],
    ['USER@EXAMPLE.COM.', []],
    ['mailto:help@example.org', []],
    ['連絡先はinfo@my-site.jpです', []],
    ['😀 support@example.com ＠bob', ['bob']],
    ['@example support@example.com @example', ['example', 'example']],
    ['support@example.com\n@alice', ['alice']],
    ['a@b.co c@d.net', []],
    ['https://example.org/@bob support@example.com @alice', ['alice']],
    ['@alice.com', ['alice']],
    ['hello@alice', ['alice']],
    ['user＠example.com', ['example']],
    ['a@localhost', ['localhost']],
    ['café@example.com', ['example']],
    ['user.@example.com', ['example']],
    ['@猫 ＠東京 @123', ['猫', '東京']],
    // Additional examples from the review of #759.
    ['see https://x.com/@a. @b', ['b']],
    ['(https://x.com/@a) @b', ['b']],
    ['https://x.com/@a\n@b', ['b']],
    ['#https://x.com/@a @b', ['a', 'b']],
    ['HTTPS://X.COM/@a @b', ['a', 'b']],
    ['email bob@alice.com @c', ['c']],
  ]
  for (const [input, expected] of cases) {
    it(JSON.stringify(input), () => {
      assert.deepEqual(extractSearchMentions(input), expected)
    })
  }
})
