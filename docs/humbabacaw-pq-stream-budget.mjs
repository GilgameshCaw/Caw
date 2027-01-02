// Offline follow-up to the envelope-budget experiment in GilgameshCaw/Caw #570.
// Reproduce with Node 24: node --test docs/humbabacaw-pq-stream-budget.mjs
// Synthetic chunks only. This is not wired into the CAW server or deployed.
// The bound covers this reader's own accumulation, not upstream chunk allocation,
// timeouts, compression, concurrency, decoded JSON memory or action authorization.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {LAB_MAX_BYTES, decodeLabEnvelope} from './humbabacaw-pq-envelope-budget.mjs';

export async function readLabEnvelope(route, source) {
  if (!Object.hasOwn(LAB_MAX_BYTES, route)) throw new RangeError('unknown offline route');
  const buffer = new Uint8Array(LAB_MAX_BYTES[route]);
  let used = 0;
  // Copy bounded chunks as they arrive; never accumulate an unbounded list
  // or request another chunk after an over-budget one.
  for await (const chunk of source) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError('expected raw bytes');
    if (chunk.byteLength > buffer.byteLength - used) {
      throw new RangeError('offline envelope too large');
    }
    buffer.set(chunk, used);
    used += chunk.byteLength;
  }
  return decodeLabEnvelope(route, buffer.subarray(0, used));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sample = n => Buffer.from('{"note":"' + 'x'.repeat(n - 11) + '"}');
  for (const [route, cap] of Object.entries(LAB_MAX_BYTES)) {
    test(route + ': exact streamed budget accepts, next byte refuses', async () => {
      const bytes = sample(cap);
      assert.equal(bytes.length, cap);
      const parts = [bytes.subarray(0, 16), bytes.subarray(16)];
      assert.equal((await readLabEnvelope(route, parts)).note.length, cap - 11);
      await assert.rejects(readLabEnvelope(route, [...parts, Uint8Array.of(32)]), /too large/);
    });
  }

  test('overflow closes the source without pulling the next chunk', async () => {
    let closed = false;
    let readBeyond = false;
    async function* chunks() {
      try {
        yield sample(512);
        yield Uint8Array.of(32);
        readBeyond = true;
      } finally {
        closed = true;
      }
    }
    await assert.rejects(readLabEnvelope('legacyPost', chunks()), /too large/);
    assert.equal(readBeyond, false);
    assert.equal(closed, true);
  });

  test('fragmented UTF-8 matches the buffered decoder; empty chunks are harmless', async () => {
    const bytes = Buffer.from('{"note":"鳥"}');
    const split = bytes.indexOf(0xe9) + 1;
    assert.ok(split > 0);
    const parts = [bytes.subarray(0, split), new Uint8Array(), bytes.subarray(split)];
    assert.deepEqual(await readLabEnvelope('legacyPost', parts), decodeLabEnvelope('legacyPost', bytes));
  });

  test('invalid chunks and invalid JSON fail without applying actions', async () => {
    await assert.rejects(readLabEnvelope('legacyPost', ['{}']), /raw bytes/);
    await assert.rejects(readLabEnvelope('legacyPost', [Uint8Array.of(255)]), TypeError);
    await assert.rejects(readLabEnvelope('legacyPost', [Buffer.from('{')]), SyntaxError);
    await assert.rejects(readLabEnvelope('legacyPost', [Buffer.from('[]')]), /JSON object/);
  });

  test('unknown route is rejected before reading or trusting the source', async () => {
    let read = false;
    async function* chunks() {
      read = true;
      yield sample(512);
    }
    await assert.rejects(readLabEnvelope('unknown', chunks()), /unknown offline route/);
    assert.equal(read, false);
  });

  test('a truncated source fails rather than returning a partial envelope', async () => {
    async function* chunks() {
      yield Buffer.from('{"note":');
      throw new Error('fixture stream interrupted');
    }
    await assert.rejects(readLabEnvelope('rotation', chunks()), /fixture stream interrupted/);
  });
}
