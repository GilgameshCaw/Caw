// Standalone offline acceptance experiment for GilgameshCaw/Caw #570.
// Node 24: node --test docs/humbabacaw-pq-stream-verifier.mjs
// Synthetic keys and posts only. Not a CAW server, EIP-712 encoding, or deployment.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readLabEnvelope } from './humbabacaw-pq-stream-budget.mjs';

const SIG_BYTES = 3309;
const SIG_CHARS = SIG_BYTES / 3 * 4;
const exactKeys = (x, keys) => x !== null && typeof x === 'object' &&
  !Array.isArray(x) && Object.keys(x).length === keys.length &&
  keys.every(k => Object.hasOwn(x, k));
const canonical = (domain, account, epoch, entries) => Buffer.from(JSON.stringify([
  'HUMBABACAW-STREAM-VERIFIER-DEMO', 1, domain, account, epoch,
  entries.map(({ nonce, text }) => [nonce, text]),
]));

export function createOfflineBatchVerifier({ domain, account, epoch, firstNonce, publicKey }) {
  if (![domain, account].every(s => typeof s === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(s)) ||
      ![epoch, firstNonce].every(n => Number.isSafeInteger(n) && n >= 0) ||
      publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ml-dsa-65') {
    throw new TypeError('invalid trusted fixture configuration');
  }
  // Per-instance state is synthetic and volatile. The route and key come from
  // the caller, not the message. Check against current state after reading.
  let nextNonce = firstNonce;
  return Object.freeze({
    get nextNonce() { return nextNonce; },
    async accept(source) {
      const body = await readLabEnvelope('twoPostBatch', source);
      if (!exactKeys(body, ['entries', 'signature']) || !Array.isArray(body.entries) ||
          body.entries.length !== 2 || !Number.isSafeInteger(nextNonce + 2) ||
          !body.entries.every((e, i) => exactKeys(e, ['nonce', 'text']) &&
            e.nonce === nextNonce + i && typeof e.text === 'string' &&
            Buffer.byteLength(e.text) > 0 && Buffer.byteLength(e.text) <= 1024)) {
        throw new TypeError('invalid synthetic batch');
      }
      if (typeof body.signature !== 'string' || body.signature.length !== SIG_CHARS ||
          !/^[A-Za-z0-9_-]+$/.test(body.signature)) {
        throw new TypeError('invalid signature encoding');
      }
      const signature = Buffer.from(body.signature, 'base64url');
      if (signature.length !== SIG_BYTES || signature.toString('base64url') !== body.signature) {
        throw new TypeError('invalid signature encoding');
      }
      if (!verify(null, canonical(domain, account, epoch, body.entries), publicKey, signature)) {
        throw new Error('signature not accepted');
      }
      nextNonce += 2;
      return body.entries.map(({ text }) => text);
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65');
  const cfg = { domain: 'local-fixture', account: 'fixture-account', epoch: 4, firstNonce: 7, publicKey };
  const entries = [{ nonce: 7, text: '鳥' }, { nonce: 8, text: 'สวัสดี' }];
  const fixture = () => ({
    entries: entries.map(x => ({ ...x })),
    signature: sign(null, canonical(cfg.domain, cfg.account, cfg.epoch, entries), privateKey).toString('base64url'),
  });
  const encode = o => Buffer.from(JSON.stringify(o));
  test('signed UTF-8 batch survives byte-sized chunks and advances exactly twice', async () => {
    const v = createOfflineBatchVerifier(cfg);
    const source = Array.from(encode(fixture()), b => Uint8Array.of(b));
    assert.deepEqual(await v.accept(source), entries.map(x => x.text));
    assert.equal(v.nextNonce, 9);
  });
  test('over-budget transport leaves the verifier state unchanged', async () => {
    const v = createOfflineBatchVerifier(cfg);
    await assert.rejects(v.accept([Buffer.alloc(6145)]), /too large/);
    assert.equal(v.nextNonce, 7);
  });
  test('malformed signature encoding leaves the verifier state unchanged', async () => {
    const v = createOfflineBatchVerifier(cfg);
    await assert.rejects(v.accept([encode({ ...fixture(), signature: 'invalid' })]), /signature encoding/);
    assert.equal(v.nextNonce, 7);
  });
  test('locally edited post text does not validate; the original batch still works', async () => {
    const v = createOfflineBatchVerifier(cfg);
    const edited = fixture();
    edited.entries[0].text = 'different fixture text';
    await assert.rejects(v.accept([encode(edited)]), /signature not accepted/);
    assert.equal(v.nextNonce, 7);
    await v.accept([encode(fixture())]);
    assert.equal(v.nextNonce, 9);
  });
  test('a prior key epoch does not validate; nonce unchanged', async () => {
    const v = createOfflineBatchVerifier({ ...cfg, epoch: 5 });
    await assert.rejects(v.accept([encode(fixture())]), /signature not accepted/);
    assert.equal(v.nextNonce, 7);
  });
  test('an already accepted synthetic batch cannot advance the sequence again', async () => {
    const v = createOfflineBatchVerifier(cfg);
    const bytes = encode(fixture());
    await v.accept([bytes]);
    await assert.rejects(v.accept([bytes]), /invalid synthetic batch/);
    assert.equal(v.nextNonce, 9);
  });
}
