// Offline CAW #570 restart fixture. Separate read-only trusted head;
// no auto-adoption of an unpinned segment, no production storage guarantee.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, openSync, closeSync, readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Lab, makeKeys, legacy, pq, signBytes, spki, wireSignature } from '../humbabacaw-pq-batch.mjs';
import { verifySegments } from './humbabacaw-pq-segmented-history.test.mjs';

const LIMIT = 2 * 1024 * 1024;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function readBounded(path, limit) {
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used > limit) throw Error('file exceeds bound');
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0,used)));
  } finally {
    closeSync(fd);
  }
}
// Both paths must be supplied by the caller. The pin must come from a
// different trust boundary; merely storing it beside the ledger is not trust.
export function restartSealed(ledgerPath, trustedPinPath) {
  const pin = readBounded(trustedPinPath, 1024);
  const ledger = readBounded(ledgerPath, LIMIT);
  if (!ledger || Object.keys(ledger).length !== 2 ||
      !Object.hasOwn(ledger,'genesis') || !Object.hasOwn(ledger,'segments'))
    throw Error('invalid sealed ledger');
  const verified = verifySegments(ledger.genesis, ledger.segments, pin);
  // Unlike a prefix checkpoint, restart cannot adopt an unseen suffix.
  assert.deepEqual(verified.head,pin,'unsealed suffix or invalid head');
  return verified;
}
function fixture() {
  const old = makeKeys(legacy), next = makeKeys(pq);
  const genesis = {domain:'offline-sealed-restart', account:'synthetic', initialKey:spki(old.publicKey)};
  const lab = new Lab(genesis.domain,genesis.account,old.publicKey);
  const at = 1_800_000_000_000, expires = at + 60_000;
  const text = 'before rotation', sig = signBytes(old.privateKey,lab.postBytes(text,expires));
  lab.post({text,expires,signature:sig},at);
  const first = {kind:'post',text,expires,acceptedAt:at,signature:wireSignature(sig)};
  const bytes = lab.rotationBytes(next.publicKey,expires);
  const authorization = signBytes(old.privateKey,bytes), proof = signBytes(next.privateKey,bytes);
  lab.rotate({newPublicKey:next.publicKey,expires,authorization,proof},at+1);
  const rotate = {kind:'rotate',newKey:spki(next.publicKey),expires,acceptedAt:at+1,
    authorization:wireSignature(authorization),proof:wireSignature(proof)};
  const initial = {version:2,segments:0,records:0,
    digest:hash(['HUMBABA-SEGMENT-GENESIS',2,genesis.domain,genesis.account,genesis.initialKey])};
  const segments = [{index:0,previousDigest:initial.digest,records:[first]}];
  const prefix = verifySegments(genesis,segments,initial).head;
  const records = [rotate];
  for (let i=0;i<15;i++) {
    const nonce = lab.snapshot().nonce, entries = [{nonce,text:'record '+i},{nonce:nonce+1,text:'鳥'}];
    const signature = signBytes(next.privateKey,lab.batchBytes(entries,expires));
    lab.postBatch({entries,expires,signature},at+i+2);
    records.push({kind:'post-batch',entries,expires,acceptedAt:at+i+2,signature:wireSignature(signature)});
  }
  segments.push({index:1,previousDigest:prefix.digest,records});
  const head = verifySegments(genesis,segments,prefix).head;
  return {ledger:{genesis,segments},prefix,head,state:lab.snapshot()};
}
const moduleURL = import.meta.url;
function runChild(ledger,pin) {
  // A fresh process imports the verifier; its fixture TAP output is ignored.
  // The result marker is output only after a complete exact-head readback.
  return spawnSync(process.execPath,['--input-type=module','-e',`
    import {restartSealed} from ${JSON.stringify(moduleURL)};
    try {
      const result=restartSealed(process.argv[1],process.argv[2]);
      console.log('SEALED_RESULT='+JSON.stringify(result));
      process.exit(0);
    } catch(e) { console.error(e.message); process.exit(2); }
  `,ledger,pin],{encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,env:{...process.env,CAW_SEALED_CHILD:"1"}});
}
function scratch(t) {
  const dir=mkdtempSync(join(tmpdir(),'caw-sealed-restart-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {ledger:join(dir,'ledger.json'),pin:join(dir,'trusted-head.json')};
}
const write=(path,value)=>writeFileSync(path,JSON.stringify(value),{mode:0o600});

if (!process.env.CAW_SEALED_CHILD) {
test('sealed full head survives a fresh process without changing either file',t=>{
  const f=fixture(), p=scratch(t);
  write(p.ledger,f.ledger); write(p.pin,f.head);
  const before=[readFileSync(p.ledger),readFileSync(p.pin)];
  const child=runChild(p.ledger,p.pin);
  assert.ifError(child.error); assert.equal(child.status,0,child.stderr);
  const line=child.stdout.split('\n').find(s=>s.startsWith('SEALED_RESULT='));
  assert.ok(line); assert.deepEqual(JSON.parse(line.slice(14)),{state:f.state,head:f.head});
  assert.equal(f.state.epoch,1); assert.equal(f.state.nonce,32); assert.equal(f.state.posts.length,31);
  assert.deepEqual([readFileSync(p.ledger),readFileSync(p.pin)],before);
});
test('restart rejects prefix, torn record, tampered timestamp and oversized input without mutation',t=>{
  const f=fixture(), p=scratch(t);
  const altered=structuredClone(f.ledger);
  altered.segments.at(-1).records.at(-1).acceptedAt++;
  const cases=[
    [JSON.stringify(f.ledger),JSON.stringify(f.prefix)],
    [JSON.stringify({genesis:f.ledger.genesis,segments:f.ledger.segments.slice(0,1)}),JSON.stringify(f.head)],
    [JSON.stringify(f.ledger).slice(0,-1),JSON.stringify(f.head)],
    [JSON.stringify(altered),JSON.stringify(f.head)],
    [' '.repeat(LIMIT+1),JSON.stringify(f.head)],
    [JSON.stringify(f.ledger),' '.repeat(1025)],
  ];
  for (const [l,h] of cases) {
    writeFileSync(p.ledger,l); writeFileSync(p.pin,h);
    const child=runChild(p.ledger,p.pin);
    assert.ifError(child.error); assert.equal(child.status,2,child.stderr);
    assert.ok(!child.stdout.includes('SEALED_RESULT='));
    assert.equal(readFileSync(p.ledger,'utf8'),l); assert.equal(readFileSync(p.pin,'utf8'),h);
  }
});
test('missing independent head is not recreated',t=>{
  const f=fixture(), p=scratch(t);
  write(p.ledger,f.ledger);
  const child=runChild(p.ledger,p.pin);
  assert.ifError(child.error); assert.equal(child.status,2);
  assert.throws(()=>statSync(p.pin),{code:'ENOENT'});
  assert.deepEqual(JSON.parse(readFileSync(p.ledger,'utf8')),f.ledger);
});
}
