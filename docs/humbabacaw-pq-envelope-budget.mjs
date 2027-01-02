// Offline transport reference for GilgameshCaw/Caw PR #570.
// Reproduce: node --test docs/humbabacaw-pq-envelope-budget.mjs
// These proposed lab envelopes are NOT CAW limits, calldata sizes or gas figures.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

export const LAB_MAX_BYTES = Object.freeze({
  legacyPost: 512,
  rotation: 8192,
  twoPostBatch: 6144,
});

const utf8 = new TextDecoder('utf-8', {fatal: true});

// The caller selects the route independently of the untrusted body. This is
// an already-buffered check; a real transport must also cap reads while streaming.
export function decodeLabEnvelope(route, bytes) {
  if (!Object.hasOwn(LAB_MAX_BYTES, route)) throw new RangeError('unknown offline route');
  if (!(bytes instanceof Uint8Array)) throw new TypeError('expected raw bytes');
  if (bytes.byteLength > LAB_MAX_BYTES[route]) throw new RangeError('offline envelope too large');
  const value = JSON.parse(utf8.decode(bytes));
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new TypeError('expected a JSON object');
  }
  // This does not authenticate records, check the schema, or dispatch actions.
  return value;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sample = n => Buffer.from('{"note":"' + 'x'.repeat(n - 11) + '"}');
  test('exact rotation budget is accepted; one more byte is refused', () => {
    assert.equal(sample(8192).byteLength, 8192);
    assert.ok(decodeLabEnvelope('rotation', sample(8192)).note);
    assert.throws(() => decodeLabEnvelope('rotation', sample(8193)), /too large/);
  });
  test('counts UTF-8 bytes, not JavaScript string length', () => {
    const allowed = Buffer.from(JSON.stringify({note: '鳥'.repeat(167)}));
    const refused = Buffer.from(JSON.stringify({note: '鳥'.repeat(168)}));
    assert.equal(allowed.length, 512);
    assert.equal(refused.length, 515);
    assert.equal(decodeLabEnvelope('legacyPost', allowed).note.length, 167);
    assert.throws(() => decodeLabEnvelope('legacyPost', refused), /too large/);
  });
  test('oversize is rejected before decoding or parsing', () => {
    assert.throws(() => decodeLabEnvelope('twoPostBatch', Buffer.alloc(6145, 255)), /too large/);
  });
  test('within budget, invalid UTF-8, invalid JSON and non-objects are rejected', () => {
    assert.throws(() => decodeLabEnvelope('rotation', Uint8Array.of(255)), TypeError);
    assert.throws(() => decodeLabEnvelope('rotation', Buffer.from('{')), SyntaxError);
    assert.throws(() => decodeLabEnvelope('rotation', Buffer.from('[]')), /JSON object/);
  });
  test('route comes from the caller, never from the body', () => {
    const body = Buffer.from(JSON.stringify({route: 'rotation', note: 'x'.repeat(600)}));
    assert.throws(() => decodeLabEnvelope('legacyPost', body), /too large/);
    assert.throws(() => decodeLabEnvelope('unknown', body), /unknown offline route/);
    assert.throws(() => decodeLabEnvelope('rotation', '{}'), /raw bytes/);
  });
}
