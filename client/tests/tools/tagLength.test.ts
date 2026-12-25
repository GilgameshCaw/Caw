import { strict as assert } from 'node:assert';
import { extractHashtagBodies, extractHashtagBodiesWithDisplay } from '../../src/tools/hashtagRegex';
import { isOverlongTag } from '../../src/services/FrontEnd/src/utils/tagLength';

describe('tag length after lowercase conversion', () => {
  for (const [prefix, char] of ['#A', '#猫', '＃Ａ', '$A', '＄Ａ', '#𠮷', '#İ', '$İ']) {
    const limit = char === '𠮷' || char === 'İ' ? 50 : 100;
    for (const count of limit === 50 ? [49, 50, 51, 100, 101] : [99, 100, 101]) {
      it(prefix + char + ' x ' + count, () => {
        const body = char.repeat(count);
        const token = prefix + body;
        const text = token + ' #OK';
        const keys = count > limit ? ['ok'] : [body.toLowerCase(), 'ok'];
        assert.equal(isOverlongTag(token), count > limit);
        assert.deepEqual(extractHashtagBodies(text), keys);
        assert.deepEqual(extractHashtagBodiesWithDisplay(text).map(t => t.name), keys);
      });
    }
  }
  it('exempts mentions and URLs', () => {
    for (const start of ['@', '＠', 'https://example.org/#']) {
      assert.equal(isOverlongTag(start + 'A'.repeat(101)), false);
    }
  });
});
