// Local generated fixtures only. This does not invoke the CAW network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Lab, makeKeys, pq, replay, signBytes, spki, wireSignature } from '../humbabacaw-pq-batch.mjs';
import { readLabEnvelope } from './humbabacaw-pq-stream-budget.mjs';

test('one signed two-post record replays identically under every single split', async () => {
  const { publicKey, privateKey } = makeKeys(pq);
  const genesis = { domain: 'chunk-fixture', account: 'local-profile', initialKey: spki(publicKey) };
  const lab = new Lab(genesis.domain, genesis.account, publicKey);
  const acceptedAt = 1_800_000_000_000;
  const expires = acceptedAt + 30_000;
  const posts = ['日本語 🐦', 'ไทย — line\n"two"'];
  const entries = posts.map((text, nonce) => ({ nonce, text }));
  const signature = wireSignature(signBytes(privateKey, lab.batchBytes(entries, expires)));
  const record = { kind: 'post-batch', entries, acceptedAt, expires, signature };
  const bytes = Buffer.from(JSON.stringify(record), 'utf8');
  const original = await readLabEnvelope('twoPostBatch', [bytes]);
  assert.deepEqual(replay({ genesis, records: [original] }).posts, posts);
  for (let cut = 0; cut <= bytes.length; cut++) {
    async function* fragments() {
      yield bytes.subarray(0, cut);
      yield new Uint8Array();
      yield bytes.subarray(cut);
    }
    assert.deepEqual(await readLabEnvelope('twoPostBatch', fragments()), original,
      'decoded record differs at byte split ' + cut);
  }
  async function* bytewise() {
    for (const byte of bytes) yield Uint8Array.of(byte);
  }
  const fragmented = await readLabEnvelope('twoPostBatch', bytewise());
  assert.deepEqual(replay({ genesis, records: [fragmented] }), replay({ genesis, records: [original] }));
  console.log('SYNTHETIC_CHUNK_SPLITS', bytes.length + 1);
});
