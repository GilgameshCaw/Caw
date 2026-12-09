// Offline CAW #570 research only. Node 24. Reproduce with node --test
// humbabacaw-pq-sqlite-receiver.mjs (at PR root). In the upstream DATA_FLOW.md,
// validation and job queuing are distinct. This local simulator also separates
// validation from durable acceptance; it is not the CAW API, a queue or consensus.
import { DatabaseSync } from 'node:sqlite';
import { readLabEnvelope } from './docs/humbabacaw-pq-stream-budget.mjs';
import { makeCheckpoint, recover } from './humbabacaw-pq-batch.mjs';
import { proposeStreamedBatch } from './humbabacaw-pq-stream-restart.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Lab, makeKeys, pq, signBytes, spki, wireSignature } from './humbabacaw-pq-batch.mjs';

const filename = fileURLToPath(import.meta.url);
const read = db => {
  const row = db.prepare('SELECT revision, ledger FROM state WHERE id = 1').get();
  if (!row) throw new Error('missing local ledger');
  return { revision: row.revision, history: JSON.parse(row.ledger) };
};
function connect(path, readOnly = false) {
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!readOnly) db.exec('PRAGMA synchronous=FULL');
    return db;
  } catch (error) { db.close(); throw error; }
}
export function initializeReceiver(path, history, trustedPin) {
  recover(history, trustedPin);
  const db = connect(path);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, ledger TEXT NOT NULL)');
      db.prepare('INSERT INTO state VALUES(1, 0, ?)').run(JSON.stringify(history));
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}
export function inspectReceiver(path, trustedPin) {
  const db = connect(path, true);
  try {
    const { history } = read(db);
    return { state: recover(history, trustedPin), checkpoint: makeCheckpoint(history) };
  } finally { db.close(); }
}
export async function acceptStream(path, trustedPin, source, acceptedAt) {
  const db = connect(path);
  try {
    const { revision, history } = read(db);
    // No write lock while consuming the stream. A single atomic conditional
    // UPDATE commits the entire candidate or nothing. Do not return success
    // before SQLite commits. Caller must retain the new pin separately.
    const { candidate, state, checkpoint } = await proposeStreamedBatch(history, trustedPin, source, acceptedAt);
    const changes = db.prepare('UPDATE state SET ledger=?, revision=revision+1 WHERE id=1 AND revision=?')
      .run(JSON.stringify(candidate), revision).changes;
    if (changes !== 1) throw new Error('local ledger advanced during validation; reread before retry');
    return { state, checkpoint };
  } finally { db.close(); }
}

// Readback never grants a new authorization, even after the old expiry.
// A result is unsigned local evidence, not a network receipt or finality.
// The receipt checkpoint is historical. Retain the previously trusted pin
// or advance it to verifiedHeadCheckpoint, not to the receipt checkpoint.
// Both checkpoints come from the same read-only snapshot, not a second read.
export async function readAcceptedStream(path, trustedPin, source) {
  const body = await readLabEnvelope('twoPostBatch', source);
  const fields = (value, names) => value !== null && typeof value === 'object' &&
    !Array.isArray(value) && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value, name));
  if (!fields(body, ['entries', 'expires', 'signature']) ||
      !Number.isSafeInteger(body.expires) || body.expires < 0 ||
      typeof body.signature !== 'string' || !Array.isArray(body.entries) ||
      body.entries.length !== 2 || !body.entries.every(e =>
        fields(e, ['nonce', 'text']) && Number.isSafeInteger(e.nonce) &&
        e.nonce >= 0 && typeof e.text === 'string')) {
    throw new TypeError('invalid synthetic receipt request');
  }
  const db = connect(path, true);
  try {
    const { history } = read(db);
    recover(history, trustedPin);
    const index = history.records.findIndex(r =>
      r.kind === 'post-batch' && r.expires === body.expires &&
      r.signature === body.signature && r.entries.length === body.entries.length &&
      r.entries.every((e, i) => e.nonce === body.entries[i].nonce && e.text === body.entries[i].text));
    if (index < 0) return null;
    const sequence = index + 1;
    const verifiedHeadCheckpoint = makeCheckpoint(history);
    const checkpoint = sequence === verifiedHeadCheckpoint.count ? verifiedHeadCheckpoint :
      makeCheckpoint({ genesis: history.genesis, records: history.records.slice(0, sequence) });
    return { sequence, acceptedAt: history.records[index].acceptedAt,
      checkpoint, verifiedHeadCheckpoint };
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === filename) {
  if (process.argv[2] === '--inspect-lab') {
    console.log('LAB_STATE ' + JSON.stringify(inspectReceiver(process.argv[3], JSON.parse(process.argv[4]))));
  } else if (process.argv[2] === '--receipt-lab') {
    console.log('LAB_RECEIPT ' + JSON.stringify(await readAcceptedStream(process.argv[3], JSON.parse(process.argv[4]), process.stdin)));
  } else {
    const clock = 1_800_000_000_000;
    const fixture = t => {
      const dir = mkdtempSync(join(tmpdir(), 'humbaba-receiver-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const path = join(dir, 'receiver.sqlite');
      const key = makeKeys(pq);
      const genesis = {domain:'sqlite-receiver-fixture', account:'sample', initialKey:spki(key.publicKey)};
      const history = { genesis, records: [] }, pin = makeCheckpoint(history);
      initializeReceiver(path, history, pin);
      const encode = (text, previousWire) => {
        const signer = new Lab(genesis.domain, genesis.account, key.publicKey);
        if (previousWire) {
          const previous = JSON.parse(previousWire[0]);
          signer.postBatch({ ...previous, signature:Buffer.from(previous.signature, 'base64url') }, clock);
        }
        const { nonce } = signer.snapshot();
        const entries = [{nonce,text}, {nonce:nonce+1,text:'สวัสดี'}], expires = clock + 60_000;
        const signature = wireSignature(signBytes(key.privateKey, signer.batchBytes(entries, expires)));
        return [Buffer.from(JSON.stringify({entries, expires, signature}))];
      };
      return { path, history, pin, encode };
    };
    test('a fresh process recovers only committed posts and restart rejects duplicate acceptance', async t => {
      const { path, pin, encode } = fixture(t);
      const wire = encode('鳥');
      const result = await acceptStream(path, pin, wire, clock);
      const child = spawnSync(process.execPath, [filename, '--inspect-lab', path, JSON.stringify(result.checkpoint)], {encoding:'utf8',timeout:10000});
      assert.equal(child.status, 0, child.stderr);
      assert.deepEqual(JSON.parse(child.stdout.split('\n').find(line => line.startsWith('LAB_STATE ')).slice(10)), result);
      assert.deepEqual(result.state.posts, ['鳥', 'สวัสดี']);
      await assert.rejects(acceptStream(path, result.checkpoint, wire, clock + 1), /noncontiguous/);
      assert.deepEqual(inspectReceiver(path, result.checkpoint), result);
    });
    test('aborted or invalid stream leaves the committed checkpoint unchanged', async t => {
      const { path, pin, encode } = fixture(t);
      async function* interrupted() { yield encode('bird')[0].subarray(0, 32); throw new Error('transport interrupted'); }
      await assert.rejects(acceptStream(path, pin, interrupted(), clock), /transport interrupted/);
      await assert.rejects(acceptStream(path, pin, encode('expired'), clock + 60_001), /expiry/);
      assert.deepEqual(inspectReceiver(path, pin).checkpoint, pin);
    });
    test('overlapping validations cannot replace the first committed batch', async t => {
      const { path, pin, encode } = fixture(t);
      let release, entered;
      const held = new Promise(r => { release = r; });
      const started = new Promise(r => { entered = r; });
      async function* behind() { entered(); await held; yield* encode('behind'); }
      const lagged = assert.rejects(acceptStream(path, pin, behind(), clock), /ledger advanced/);
      await started;
      let first;
      try { first = await acceptStream(path, pin, encode('first'), clock); }
      finally { release(); }
      await lagged;
      assert.deepEqual(inspectReceiver(path, first.checkpoint).state.posts, ['first', 'สวัสดี']);
    });
    test('a read-only retry after process restart returns original acceptance without appending', async t => {
      const { path, pin, encode } = fixture(t);
      const wire = encode('committed');
      const { checkpoint } = await acceptStream(path, pin, wire, clock);
      const child = spawnSync(process.execPath,
        [filename, '--receipt-lab', path, JSON.stringify(pin)],
        { input:wire[0], encoding:'utf8',timeout:10000 });
      assert.equal(child.status, 0, child.stderr);
      const line = child.stdout.split('\n').find(value => value.includes('LAB_RECEIPT '));
      assert.ok(line, 'child must report the receipt');
      assert.deepEqual(JSON.parse(line.slice(line.indexOf('LAB_RECEIPT ') + 12)), { sequence:1, acceptedAt:clock, checkpoint, verifiedHeadCheckpoint:checkpoint });
      await assert.rejects(acceptStream(path, checkpoint, wire, clock + 60_001));
      assert.deepEqual(await readAcceptedStream(path, checkpoint, wire), { sequence:1, acceptedAt:clock, checkpoint, verifiedHeadCheckpoint:checkpoint });
      assert.deepEqual(inspectReceiver(path, checkpoint).state.posts, ['committed', 'สวัสดี']);
    });
    test('historical receipts keep their original checkpoint without obscuring the newer verified head', async t => {
      const { path, pin, encode } = fixture(t);
      const firstWire = encode('first');
      const first = await acceptStream(path, pin, firstWire, clock);
      const secondWire = encode('second', firstWire);
      const second = await acceptStream(path, first.checkpoint, secondWire, clock + 1);
      assert.equal(second.checkpoint.count, first.checkpoint.count + 1);

      const expected = { sequence:1, acceptedAt:clock, checkpoint:first.checkpoint,
        verifiedHeadCheckpoint:second.checkpoint };
      // The original receipt survives restart, even when the caller's pin
      // already covers the second commit.
      const child = spawnSync(process.execPath,
        [filename, '--receipt-lab', path, JSON.stringify(second.checkpoint)],
        { input:firstWire[0], encoding:'utf8', timeout:10000 });
      assert.equal(child.status, 0, child.stderr);
      const line = child.stdout.split('\n').find(value => value.includes('LAB_RECEIPT '));
      assert.ok(line, 'child must report the receipt');
      assert.deepEqual(JSON.parse(line.slice(line.indexOf('LAB_RECEIPT ') + 12)), expected);
      assert.deepEqual(await readAcceptedStream(path, first.checkpoint, firstWire), expected);
      assert.deepEqual(await readAcceptedStream(path, expected.verifiedHeadCheckpoint, secondWire), {
        sequence:2, acceptedAt:clock + 1, checkpoint:second.checkpoint,
        verifiedHeadCheckpoint:second.checkpoint
      });
      assert.deepEqual(inspectReceiver(path, expected.verifiedHeadCheckpoint), second);
      assert.deepEqual(second.state.posts, ['first','สวัสดี','second','สวัสดี']);
    });
    test('a different valid signature or altered request cannot retrieve the receipt', async t => {
      const { path, pin, encode } = fixture(t);
      const wire = encode('kept');
      assert.equal(await readAcceptedStream(path, pin, wire), null);
      const { checkpoint } = await acceptStream(path, pin, wire, clock);
      const altered = JSON.parse(wire[0].toString());
      altered.entries[0].text = 'changed';
      assert.equal(await readAcceptedStream(path, pin, [Buffer.from(JSON.stringify(altered))]), null);
      assert.equal(await readAcceptedStream(path, pin, encode('other valid batch')), null);
      assert.deepEqual(inspectReceiver(path, checkpoint).checkpoint, checkpoint);
    });
    test('receipt readback rejects an independently pinned newer state and incomplete input', async t => {
      const { path, history, pin, encode } = fixture(t);
      const wire = encode('kept');
      const { checkpoint } = await acceptStream(path, pin, wire, clock);
      const olderPath = join(path, '..', 'older-readback.sqlite');
      initializeReceiver(olderPath, history, pin);
      await assert.rejects(readAcceptedStream(olderPath, checkpoint, wire), /truncated|checkpoint/);
      async function* interrupted() { yield wire[0].subarray(0, 32); throw new Error('receipt input interrupted'); }
      await assert.rejects(readAcceptedStream(path, checkpoint, interrupted()), /receipt input interrupted/);
      assert.deepEqual(inspectReceiver(path, checkpoint).checkpoint, checkpoint);
    });
    test('an older store is not accepted against a separately retained newer checkpoint', async t => {
      const { path, history, pin, encode } = fixture(t);
      const newer = await acceptStream(path, pin, encode('kept'), clock);
      const olderPath = join(path, '..', 'older.sqlite');
      initializeReceiver(olderPath, history, pin);
      assert.throws(() => inspectReceiver(olderPath, newer.checkpoint), /checkpoint|truncated/);
    });
  }
}
