// Offline CAW PR #570 research. Run: node --test humbabacaw-pq-caller-pin.mjs
// A local caller owns its pin separately from the receiver's SQLite file. Use
// only the verified head returned by the in-process receiver, not a historical
// receipt checkpoint or an untrusted remote response. CAS prevents overlapping
// readbacks from overwriting the caller's newer view. Retry from the saved pin.
// This does not protect a compromised/rolled-back caller file itself, implement
// a network protocol, or attest to chain finality.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { acceptStream, initializeReceiver, readAcceptedStream } from './humbabacaw-pq-sqlite-receiver.mjs';
import { Lab, makeCheckpoint, makeKeys, pq, signBytes, spki, wireSignature } from './humbabacaw-pq-batch.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync, linkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const filename = fileURLToPath(import.meta.url);
const snap = value => {
  if (!value || !Number.isSafeInteger(value.count) || value.count < 0 ||
      typeof value.digest !== 'string' || !/^[0-9a-f]{64}$/.test(value.digest)) {
    throw new TypeError('invalid local checkpoint');
  }
  return { count: value.count, digest: value.digest };
};
function withDb(path, readOnly, operation, create = false) {
  if (!create) statSync(path); // A missing pin is not an invitation to recreate it.
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!readOnly) db.exec('PRAGMA synchronous=FULL');
    return operation(db);
  } finally { db.close(); }
}
function verifySeparate(a, b) {
  const x = statSync(a), y = statSync(b);
  if (x.dev === y.dev && x.ino === y.ino) throw new Error('caller pin must be stored separately');
}
export function initializeCallerPin(path, trustedAnchor) {
  const pin = snap(trustedAnchor);
  return withDb(path, false, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('CREATE TABLE IF NOT EXISTS caller_pin(id INTEGER PRIMARY KEY CHECK(id=1), count INTEGER NOT NULL, digest TEXT NOT NULL) STRICT');
      db.prepare('INSERT INTO caller_pin VALUES(1, ?, ?)').run(pin.count, pin.digest);
      db.exec('COMMIT');
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
  }, true);
}
function currentPin(db) {
  return snap(db.prepare('SELECT count, digest FROM caller_pin WHERE id=1').get());
}
export function readCallerPin(path) { return withDb(path, true, currentPin); }
function advance(path, expected, verified) {
  const next = snap(verified);
  if (next.count < expected.count ||
      (next.count === expected.count && next.digest !== expected.digest)) {
    throw new Error('verified head does not extend caller pin');
  }
  return withDb(path, false, db => {
    const changed = db.prepare('UPDATE caller_pin SET count=?, digest=? WHERE id=1 AND count=? AND digest=?')
      .run(next.count, next.digest, expected.count, expected.digest).changes;
    if (changed !== 1) throw new Error('caller pin advanced during readback; retry with saved pin');
    return next;
  });
}
export async function readReceiptWithCallerPin(receiverPath, callerPath, source) {
  verifySeparate(receiverPath, callerPath);
  const expected = readCallerPin(callerPath);
  const receipt = await readAcceptedStream(receiverPath, expected, source);
  if (!receipt) return null;
  return { receipt, callerPin: advance(callerPath, expected, receipt.verifiedHeadCheckpoint) };
}

if (process.argv[1] && resolve(process.argv[1]) === filename) {
  if (process.argv[2] === '--read-caller-pin') {
    console.log('CALLER_PIN ' + JSON.stringify(readCallerPin(process.argv[3])));
  } else if (process.argv[2] === '--test-concurrent-pin-reader') {
    const [, , , receiver, caller, encoded] = process.argv;
    async function* delayed() {
      const release = once(process, 'message');
      process.send('PIN_READ_READY');
      const [command] = await release;
      if (command !== 'continue') throw new Error('invalid fixture release command');
      yield Buffer.from(encoded, 'base64');
    }
    try {
      const verified = await readReceiptWithCallerPin(receiver, caller, delayed());
      if (!verified) throw new Error('fixture receipt unexpectedly absent');
      process.send({callerPin:verified.callerPin});
    } catch (error) {
      if (!/^caller pin advanced during readback/.test(error.message)) throw error;
      process.send('PIN_STALE');
    } finally { process.disconnect(); }
  } else {
    const clock = 1_800_000_000_000;
    const fakeFixture = (t, domain = 'caller-pin-fixture', key = makeKeys(pq)) => {
      const dir = mkdtempSync(join(tmpdir(), 'humbaba-caller-pin-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const receiver = join(dir, 'receiver.sqlite'), caller = join(dir, 'caller.sqlite');
      const genesis = {domain, account:'synthetic', initialKey:spki(key.publicKey)};
      const history = {genesis, records: []}, start = makeCheckpoint(history);
      initializeReceiver(receiver, history, start);
      initializeCallerPin(caller, start);
      const signer = new Lab(genesis.domain, genesis.account, key.publicKey);
      const wire = text => {
        const {nonce} = signer.snapshot();
        const entries = [{nonce,text}, {nonce:nonce+1,text:'鳥'}], expires = clock + 60_000;
        const signature = signBytes(key.privateKey, signer.batchBytes(entries, expires));
        signer.postBatch({entries, expires, signature}, clock);
        return [Buffer.from(JSON.stringify({entries, expires, signature:wireSignature(signature)}))];
      };
      return {receiver, caller, start, wire, dir, history};
    };
    test('retains verified head across process restart without replacing the historical receipt', async t => {
      const {receiver, caller, start, wire} = fakeFixture(t);
      const a = wire('first'), b = wire('second');
      const one = await acceptStream(receiver, start, a, clock);
      const two = await acceptStream(receiver, one.checkpoint, b, clock + 1);
      const {receipt, callerPin} = await readReceiptWithCallerPin(receiver, caller, a);
      assert.deepEqual(receipt.checkpoint, one.checkpoint);
      assert.deepEqual(callerPin, two.checkpoint);
      const child = spawnSync(process.execPath, [filename, '--read-caller-pin', caller],
        {encoding:'utf8', timeout:10000, env:{...process.env, NODE_TEST_CONTEXT:''}});
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.split('\n').find(line => line.startsWith('CALLER_PIN ')), 'CALLER_PIN ' + JSON.stringify(two.checkpoint));
    });
    test('independent caller handles do not overwrite a pin using an older verified view', async t => {
      const {receiver, caller, start, wire} = fakeFixture(t);
      const a = wire('first'), b = wire('second');
      const one = await acceptStream(receiver, start, a, clock);
      const stale = await readAcceptedStream(receiver, readCallerPin(caller), a);
      const two = await acceptStream(receiver, one.checkpoint, b, clock + 1);
      await readReceiptWithCallerPin(receiver, caller, b);
      assert.throws(() => advance(caller, start, stale.verifiedHeadCheckpoint), /advanced/);
      assert.deepEqual(readCallerPin(caller), two.checkpoint);
    });
    test('overlapping readbacks serialize updates and a retry sees the saved pin', async t => {
      const {receiver, caller, start, wire} = fakeFixture(t);
      const a = wire('first');
      const one = await acceptStream(receiver, start, a, clock);
      let enter, release;
      const entered = new Promise(r => {enter = r;}), held = new Promise(r => {release = r;});
      async function* delayed() { enter(); await held; yield* a; }
      const wait = assert.rejects(readReceiptWithCallerPin(receiver, caller, delayed()), /caller pin advanced/);
      await entered;
      try { assert.deepEqual((await readReceiptWithCallerPin(receiver, caller, a)).callerPin, one.checkpoint); }
      finally { release(); }
      await wait;
      assert.deepEqual((await readReceiptWithCallerPin(receiver, caller, a)).callerPin, one.checkpoint);
    });
    test('an older caller pin cannot commit after another process advances it', {timeout:15000}, async t => {
      const {receiver, caller, start, wire} = fakeFixture(t);
      const a = wire('first'), b = wire('second');
      const one = await acceptStream(receiver, start, a, clock);
      const two = await acceptStream(receiver, one.checkpoint, b, clock + 1);
      const children = [];
      t.after(() => { for (const child of children) child.kill(); });
      const launch = bytes => {
        const child = fork(filename, [
          '--test-concurrent-pin-reader', receiver, caller, bytes[0].toString('base64')
        ], {execArgv:[],stdio:['ignore','ignore','inherit','ipc'],env:{...process.env,NODE_TEST_CONTEXT:''}});
        children.push(child);
        const exited = new Promise(done => child.once('exit', (code,signal) => done({code,signal})));
        const message = () => Promise.race([
          once(child,'message').then(([data]) => data),
          exited.then(({code,signal}) => {throw new Error(`fixture exited before IPC message: ${code ?? signal}`);})
        ]);
        return {child, ready:message(), message, exited};
      };
      const first = launch(a), second = launch(b);
      assert.deepEqual(await Promise.all([first.ready,second.ready]),['PIN_READ_READY','PIN_READ_READY']);
      const secondResult=second.message();
      second.child.send('continue');
      assert.deepEqual(await secondResult,{callerPin:two.checkpoint});
      assert.equal((await second.exited).code,0);
      const firstResult=first.message();
      first.child.send('continue');
      assert.equal(await firstResult,'PIN_STALE');
      assert.equal((await first.exited).code,0);
      const retry = await readReceiptWithCallerPin(receiver,caller,a);
      assert.deepEqual(retry.receipt.checkpoint,one.checkpoint);
      assert.deepEqual(retry.callerPin,two.checkpoint);
      assert.deepEqual(readCallerPin(caller),two.checkpoint);
    });
    test('readback without a matching receipt leaves both files unchanged even when the receiver is ahead', async t => {
      const {receiver, caller, start, wire} = fakeFixture(t);
      const accepted = wire('authorized local fixture'), notYetAccepted = wire('not committed');
      const one = await acceptStream(receiver, start, accepted, clock);
      const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
      const initial = [hash(receiver), hash(caller)];
      assert.equal(await readReceiptWithCallerPin(receiver, caller, notYetAccepted), null);
      assert.deepEqual([hash(receiver), hash(caller)], initial);
      assert.deepEqual(readCallerPin(caller), start);
      const check = await readReceiptWithCallerPin(receiver, caller, accepted);
      assert.deepEqual(check.receipt.checkpoint, one.checkpoint);
      assert.deepEqual(check.callerPin, one.checkpoint);
      assert.equal(hash(receiver), initial[0]);
    });
    test('a paused receipt stream verifies an independently reopened receiver after a committed append',
      {timeout:10000}, async t => {
      const {receiver, caller, start, wire} = fakeFixture(t);
      const a = wire('before receiver reopen'), b = wire('after receiver reopen');
      const one = await acceptStream(receiver, start, a, clock);
      let signalEntered, release;
      const entered = new Promise(done => { signalEntered = done; });
      const resume = new Promise(done => { release = done; });
      async function* pausedReceipt() {
        yield a[0].subarray(0, 64);
        signalEntered();
        await resume;
        yield a[0].subarray(64);
      }
      const result = readReceiptWithCallerPin(receiver, caller, pausedReceipt());
      await entered;
      let two, receiverHash;
      const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
      try {
        const receiverModule = new URL('./humbabacaw-pq-sqlite-receiver.mjs', import.meta.url).href;
        const childCode = `import {acceptStream} from ${JSON.stringify(receiverModule)};
          const [file, pin, request, at] = process.argv.slice(1);
          const result = await acceptStream(file, JSON.parse(pin), [Buffer.from(request,'base64')], Number(at));
          console.log('APPEND_CHECKPOINT '+JSON.stringify(result.checkpoint));`;
        const appended = spawnSync(process.execPath, ['--input-type=module','-e',childCode,
          receiver, JSON.stringify(one.checkpoint), b[0].toString('base64'), String(clock+1)],
          {encoding:'utf8',timeout:6000,env:{...process.env,NODE_TEST_CONTEXT:''}});
        assert.equal(appended.status,0,appended.stderr);
        const reported = appended.stdout.split('\n').filter(line => line.startsWith('APPEND_CHECKPOINT '));
        assert.equal(reported.length,1,appended.stdout);
        two = JSON.parse(reported[0].slice('APPEND_CHECKPOINT '.length));
        assert.equal(two.count,one.checkpoint.count+1);
        assert.deepEqual(readCallerPin(caller),start);
        receiverHash = hash(receiver);
      } finally { release(); }
      const checked = await result;
      assert.deepEqual(checked.receipt.checkpoint,one.checkpoint);
      assert.deepEqual(checked.receipt.verifiedHeadCheckpoint,two);
      assert.deepEqual(checked.callerPin,two);
      assert.deepEqual(readCallerPin(caller),two);
      assert.equal(hash(receiver),receiverHash);
    });
    test('separate synthetic domains retain independently verified receipts and pins', async t => {
      const key = makeKeys(pq);
      const a = fakeFixture(t, 'isolated-caw-post-a', key);
      const b = fakeFixture(t, 'isolated-caw-post-b', key);
      const aWire = a.wire('same fixture text'), bWire = b.wire('same fixture text');
      const aHead = await acceptStream(a.receiver, a.start, aWire, clock);
      const bHead = await acceptStream(b.receiver, b.start, bWire, clock);
      assert.equal(aHead.checkpoint.count, bHead.checkpoint.count);
      assert.notEqual(aHead.checkpoint.digest, bHead.checkpoint.digest);
      assert.deepEqual((await readReceiptWithCallerPin(a.receiver, a.caller, aWire)).callerPin, aHead.checkpoint);
      assert.deepEqual((await readReceiptWithCallerPin(b.receiver, b.caller, bWire)).callerPin, bHead.checkpoint);
      const saved = [a.receiver, b.receiver, a.caller, b.caller].map(path => [path, readFileSync(path)]);
      assert.equal(await readReceiptWithCallerPin(a.receiver, a.caller, bWire), null);
      assert.equal(await readReceiptWithCallerPin(b.receiver, b.caller, aWire), null);
      await assert.rejects(readReceiptWithCallerPin(b.receiver, a.caller, bWire), /checkpoint/);
      for (const [path, bytes] of saved) assert.deepEqual(readFileSync(path), bytes);
    });
    test('absent receipts, a receiver behind the caller, and aliased caller storage do not change the pin', async t => {
      const {receiver, caller, start, wire, dir, history} = fakeFixture(t);
      const a = wire('first');
      assert.equal(await readReceiptWithCallerPin(receiver, caller, a), null);
      assert.deepEqual(readCallerPin(caller), start);
      const one = await acceptStream(receiver, start, a, clock);
      await readReceiptWithCallerPin(receiver, caller, a);
      const older = join(dir, 'earlier.sqlite');
      initializeReceiver(older, history, start);
      await assert.rejects(readReceiptWithCallerPin(older, caller, a), /truncated|checkpoint/);
      const alias = join(dir, 'alias.sqlite');
      linkSync(receiver, alias);
      await assert.rejects(readReceiptWithCallerPin(receiver, alias, a), /stored separately/);
      assert.throws(() => initializeCallerPin(caller, start), /UNIQUE/);
      assert.deepEqual(readCallerPin(caller), one.checkpoint);
    });
  }
}
