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
  ]
  for (const [input, expected] of cases) {
    it(JSON.stringify(input), () => {
      assert.deepEqual(extractSearchMentions(input), expected)
    })
  }
})
