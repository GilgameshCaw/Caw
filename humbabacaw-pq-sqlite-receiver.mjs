// Offline CAW #570 research only. Node 24. Reproduce with node --test
// humbabacaw-pq-sqlite-receiver.mjs (at PR root). In the upstream DATA_FLOW.md,
// validation and job queuing are distinct. This local simulator also separates
// validation from durable acceptance; it is not the CAW API, a queue or consensus.
import { DatabaseSync } from 'node:sqlite';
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

if (process.argv[1] && resolve(process.argv[1]) === filename) {
  if (process.argv[2] === '--inspect-lab') {
    console.log('LAB_STATE ' + JSON.stringify(inspectReceiver(process.argv[3], JSON.parse(process.argv[4]))));
  } else {
    const clock = 1_800_000_000_000;
    const fixture = t => {
      const dir = mkdtempSync(join(tmpdir(), 'humbaba-receiver-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const path = join(dir, 'receiver.sqlite');
      const key = makeKeys(pq);
      const genesis = {domain:'sqlite-receiver-fixture', account:'sample', initialKey:spki(key.publicKey)};
      const lab = new Lab(genesis.domain, genesis.account, key.publicKey);
      const history = { genesis, records: [] }, pin = makeCheckpoint(history);
      initializeReceiver(path, history, pin);
      const encode = text => {
        const entries = [{nonce:0,text}, {nonce:1,text:'สวัสดี'}], expires = clock + 60_000;
        const signature = wireSignature(signBytes(key.privateKey, lab.batchBytes(entries, expires)));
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
    test('an older store is not accepted against a separately retained newer checkpoint', async t => {
      const { path, history, pin, encode } = fixture(t);
      const newer = await acceptStream(path, pin, encode('kept'), clock);
      const olderPath = join(path, '..', 'older.sqlite');
      initializeReceiver(olderPath, history, pin);
      assert.throws(() => inspectReceiver(olderPath, newer.checkpoint), /checkpoint|truncated/);
    });
  }
}
