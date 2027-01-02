// Offline CAW #570 fixture: promotion across two immutable ledger slots.
// The caller supplies one independently authenticated committed head. A new
// ledger is not committed merely because it exists; after commitment, a
// missing or damaged current ledger must NOT silently fall back to history.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, renameSync, openSync, closeSync, fsyncSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Lab, legacy, pq, makeKeys, spki, signBytes, wireSignature } from '../humbabacaw-pq-batch.mjs';
import { verifySegments } from './humbabacaw-pq-segmented-history.test.mjs';
import { restartSealed } from './humbabacaw-pq-sealed-restart.test.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function slot(root, digest) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw Error('invalid slot digest');
  return join(root, digest + '.json');
}
function exactPin(path) {
  // Read a tiny authority fixture, using a bounded read rather than reading
  // attacker-controlled file lengths. The trust boundary is external.
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(1025);
    let n = 0;
    while (n < bytes.length) {
      const step = readSyncLocal(fd,bytes,n,bytes.length-n,null);
      if (step === 0) break;
      n += step;
    }
    if (n > 1024) throw Error('oversized head');
    const pin = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n)));
    if (!pin || Object.keys(pin).length !== 4 ||
        pin.version !== 2 || !Number.isSafeInteger(pin.segments) ||
        !Number.isSafeInteger(pin.records)) throw Error('invalid head');
    return pin;
  } finally { closeSync(fd); }
}
import { readSync as readSyncLocal } from 'node:fs';

// This is read-only and selects by the exact authority head, never by mtime,
// filename ordering, highest nonce, or the mere presence of a candidate.
export function recoverCommitted(root, authorityPin) {
  const pin = exactPin(authorityPin);
  const result = restartSealed(slot(root,pin.digest),authorityPin);
  assert.deepEqual(result.head,pin,'authority head changed during recovery');
  return result;
}
function sync(path) {
  const fd = openSync(path,'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function publishFixture(path,value) {
  // Illustrates file + directory sync on this POSIX test host, not a
  // portable filesystem crash guarantee, nor a multi-writer protocol.
  const tmp = path + '.pending';
  writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600});
  sync(tmp); renameSync(tmp,path); sync(join(path,'..'));
}
function fixture() {
  const old=makeKeys(legacy), next=makeKeys(pq);
  const genesis={domain:'offline-promotion',account:'synthetic',initialKey:spki(old.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,old.publicKey);
  const at=1_800_000_000_000, expires=at+60_000;
  const text='before migration', signature=signBytes(old.privateKey,lab.postBytes(text,expires));
  lab.post({text,expires,signature},at);
  const genesisPin={version:2,segments:0,records:0,digest:hash(['HUMBABA-SEGMENT-GENESIS',2,genesis.domain,genesis.account,genesis.initialKey])};
  const first={index:0,previousDigest:genesisPin.digest,records:[{kind:'post',text,expires,acceptedAt:at,signature:wireSignature(signature)}]};
  const previous={genesis,segments:[first]}, before=verifySegments(genesis,previous.segments,genesisPin);
  const rotation=lab.rotationBytes(next.publicKey,expires);
  const authorization=signBytes(old.privateKey,rotation),proof=signBytes(next.privateKey,rotation);
  lab.rotate({newPublicKey:next.publicKey,expires,authorization,proof},at+1);
  const entry={kind:'rotate',newKey:spki(next.publicKey),expires,acceptedAt:at+1,authorization:wireSignature(authorization),proof:wireSignature(proof)};
  const entries=[{nonce:lab.snapshot().nonce,text:'after migration'},{nonce:lab.snapshot().nonce+1,text:'鳥'}];
  const batch=signBytes(next.privateKey,lab.batchBytes(entries,expires));
  lab.postBatch({entries,expires,signature:batch},at+2);
  const second={index:1,previousDigest:before.head.digest,records:[entry,{kind:'post-batch',entries,expires,acceptedAt:at+2,signature:wireSignature(batch)}]};
  const candidate={genesis,segments:[first,second]}, after=verifySegments(genesis,candidate.segments,before.head);
  return {previous,before,candidate,after};
}
function invoke(root,pin) {
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {recoverCommitted} from ${JSON.stringify(import.meta.url)};
    try { console.log('RESULT='+JSON.stringify(recoverCommitted(process.argv[1],process.argv[2]))); process.exit(0); }
    catch(e) { console.error(e.message); process.exit(2); }
  `,root,pin],{encoding:'utf8',timeout:10000,maxBuffer:1024*1024,
    env:{...process.env,CAW_PROMOTION_CHILD:'1',CAW_SEALED_CHILD:'1'}});
  assert.ifError(child.error);
  if (child.status!==0) { assert.equal(child.status,2); assert.ok(!child.stdout.includes('RESULT=')); return null; }
  return JSON.parse(child.stdout.split('\n').find(x=>x.startsWith('RESULT=')).slice(7));
}
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'caw-promotion-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const f=fixture(), authority=join(root,'authority.json');
  const a=slot(root,f.before.head.digest), b=slot(root,f.after.head.digest);
  publishFixture(a,f.previous); publishFixture(authority,f.before.head);
  return {...f,root,authority,a,b};
}
if(!process.env.CAW_PROMOTION_CHILD) {
test('fresh process selects previous head before commitment, even after candidate publication',t=>{
  const f=setup(t);
  writeFileSync(f.b+'.pending',JSON.stringify(f.candidate).slice(0,-1));
  assert.deepEqual(invoke(f.root,f.authority),f.before);
  rmSync(f.b+'.pending'); publishFixture(f.b,f.candidate);
  assert.deepEqual(invoke(f.root,f.authority),f.before);
  const bytes=readFileSync(f.b);
  publishFixture(f.authority,f.after.head);
  const restored=invoke(f.root,f.authority);
  assert.deepEqual(restored,f.after); assert.equal(restored.state.epoch,1); assert.equal(restored.state.posts.length,3);
  assert.deepEqual(readFileSync(f.b),bytes);
});
test('committed missing or corrupt current slot never rolls back to intact previous',t=>{
  const f=setup(t);
  publishFixture(f.authority,f.after.head);
  assert.equal(invoke(f.root,f.authority),null);
  publishFixture(f.b,f.previous);
  assert.equal(invoke(f.root,f.authority),null);
  assert.ok(existsSync(f.a));
  assert.deepEqual(JSON.parse(readFileSync(f.a,'utf8')),f.previous);
  assert.deepEqual(JSON.parse(readFileSync(f.authority,'utf8')),f.after.head);
});
test('torn or missing authority cannot be inferred from either valid slot',t=>{
  const f=setup(t); publishFixture(f.b,f.candidate);
  writeFileSync(f.authority,'{"version":2');
  assert.equal(invoke(f.root,f.authority),null);
  rmSync(f.authority);
  assert.equal(invoke(f.root,f.authority),null);
  assert.ok(!existsSync(f.authority));
  assert.deepEqual(JSON.parse(readFileSync(f.b,'utf8')),f.candidate);
});
}
