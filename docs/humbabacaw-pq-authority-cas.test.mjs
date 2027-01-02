// Offline CAW #570: serialize promotions of verified immutable ledger slots.
// The SQLite authority is a local synthetic stand-in, not a trusted quorum.
// The caller must protect it from rollback and protect slots from mutation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, openSync, readSync, closeSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Lab, legacy, pq, makeKeys, spki, signBytes, wireSignature } from '../humbabacaw-pq-batch.mjs';
import { verifySegments } from './humbabacaw-pq-segmented-history.test.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
function slot(root, pin) {
  if (!/^[a-f0-9]{64}$/.test(pin.digest)) throw Error('invalid digest');
  return join(root, pin.digest+'.json');
}
function loadLedger(path) {
  const fd=openSync(path,'r');
  try {
    const buf=Buffer.alloc(2*1024*1024+1);
    let n=0;
    while(n<buf.length) {
      const step=readSync(fd,buf,n,buf.length-n,null);
      if(!step) break;
      n+=step;
    }
    if(n===buf.length) throw Error('oversized ledger');
    const ledger=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n)));
    if(!ledger || Object.keys(ledger).length!==2 || !Object.hasOwn(ledger,'genesis') ||
      !Object.hasOwn(ledger,'segments')) throw Error('invalid ledger');
    return ledger;
  } finally { closeSync(fd); }
}
const same=(a,b)=>a.version===b.version && a.segments===b.segments &&
  a.records===b.records && a.digest===b.digest;
function dbOpen(path,readOnly=false) {
  if(!existsSync(path)) throw Error('authority missing');
  const db=new DatabaseSync(path,{readOnly});
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}
function readHead(db) {
  const row=db.prepare('SELECT generation, version, segments, records, digest FROM head WHERE id=1').get();
  if(!row || !Number.isSafeInteger(row.generation) || row.generation<0) throw Error('invalid authority');
  const {generation,...pin}=row;
  return {generation,pin};
}
function initialize(path,pin) {
  const db=new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE head(id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, version INTEGER NOT NULL, segments INTEGER NOT NULL, records INTEGER NOT NULL, digest TEXT NOT NULL)');
    db.prepare('INSERT INTO head VALUES(1,0,?,?,?,?)').run(pin.version,pin.segments,pin.records,pin.digest);
  } finally {db.close();}
}
export function recover(root,path) {
  const db=dbOpen(path,true);
  try {
    const {generation,pin}=readHead(db), ledger=loadLedger(slot(root,pin));
    const verified=verifySegments(ledger.genesis,ledger.segments,pin);
    assert.deepEqual(verified.head,pin,'unsealed suffix');
    return {generation,...verified};
  } finally {db.close();}
}
// Verification before the transaction is safe only under immutable-slot
// assumptions; the complete expected authority tuple is checked atomically.
export async function promote(root,path,expected,candidate,gate=async()=>{}) {
  if(candidate.segments<=expected.pin.segments || candidate.records<=expected.pin.records)
    throw Error('not a forward extension');
  const old=loadLedger(slot(root,expected.pin));
  assert.deepEqual(verifySegments(old.genesis,old.segments,expected.pin).head,expected.pin);
  const ledger=loadLedger(slot(root,candidate));
  const verified=verifySegments(ledger.genesis,ledger.segments,expected.pin);
  assert.deepEqual(verified.head,candidate,'candidate head mismatch');
  await gate();
  const db=dbOpen(path);
  try {
    db.exec('BEGIN IMMEDIATE');
    const current=readHead(db);
    if(current.generation!==expected.generation || !same(current.pin,expected.pin)) {
      db.exec('ROLLBACK'); return false;
    }
    const result=db.prepare('UPDATE head SET generation=generation+1, version=?, segments=?, records=?, digest=? WHERE id=1 AND generation=? AND version=? AND segments=? AND records=? AND digest=?')
      .run(candidate.version,candidate.segments,candidate.records,candidate.digest,
        expected.generation,expected.pin.version,expected.pin.segments,expected.pin.records,expected.pin.digest);
    assert.equal(result.changes,1);
    db.exec('COMMIT'); return true;
  } finally { db.close(); }
}
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'caw-authority-cas-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const key=makeKeys(legacy), next=makeKeys(pq), at=1_800_000_000_000, expires=at+60000;
  const genesis={domain:'offline-authority-cas',account:'synthetic',initialKey:spki(key.publicKey)};
  const init={version:2,segments:0,records:0,digest:hash(['HUMBABA-SEGMENT-GENESIS',2,genesis.domain,genesis.account,genesis.initialKey])};
  const base=new Lab(genesis.domain,genesis.account,key.publicKey), text='before rotation';
  const sig=signBytes(key.privateKey,base.postBytes(text,expires));
  const first={index:0,previousDigest:init.digest,records:[{kind:'post',text,expires,acceptedAt:at,signature:wireSignature(sig)}]};
  const prefix=verifySegments(genesis,[first],init).head;
  const authority=join(root,'authority.sqlite'), expected={generation:0,pin:prefix};
  const write=(pin,segments)=>{writeFileSync(slot(root,pin),JSON.stringify({genesis,segments}),{flag:'wx'});};
  write(prefix,[first]); initialize(authority,prefix);
  const makeCandidate=label=>{
    const lab=new Lab(genesis.domain,genesis.account,key.publicKey);
    lab.post({text,expires,signature:sig},at);
    const rb=lab.rotationBytes(next.publicKey,expires);
    const auth=signBytes(key.privateKey,rb), proof=signBytes(next.privateKey,rb);
    lab.rotate({newPublicKey:next.publicKey,expires,authorization:auth,proof},at+1);
    const entries=[{nonce:lab.snapshot().nonce,text:label},{nonce:lab.snapshot().nonce+1,text:'鳥'}];
    const batch=signBytes(next.privateKey,lab.batchBytes(entries,expires));
    const second={index:1,previousDigest:prefix.digest,records:[
      {kind:'rotate',newKey:spki(next.publicKey),expires,acceptedAt:at+1,authorization:wireSignature(auth),proof:wireSignature(proof)},
      {kind:'post-batch',entries,expires,acceptedAt:at+2,signature:wireSignature(batch)}]};
    const v=verifySegments(genesis,[first,second],prefix);
    write(v.head,[first,second]); return v;
  };
  const a=makeCandidate('candidate A'), b=makeCandidate('candidate B');
  return {root,authority,expected,a,b};
}
const childCode=`
import {once} from 'node:events';
import {promote} from ${JSON.stringify(import.meta.url)};
const [root,path,expected,candidate]=process.argv.slice(1);
try {
  const ok=await promote(root,path,JSON.parse(expected),JSON.parse(candidate),async()=>{
    const go=once(process,'message'); process.send('READY');
    if((await go)[0]!=='GO') throw Error('bad fixture command');
  });
  process.send({ok});
} catch(e) { process.send({error:e.message}); }
finally {process.disconnect();}
`;
if(!process.env.CAW_AUTHORITY_CHILD) {
test('two fresh promoters validate sibling candidates; the authority commits one only', {timeout:20000},async t=>{
  const f=fixture(t), children=[];
  t.after(()=>{for(const c of children) if(c.exitCode===null)c.kill();});
  const launch=v=>{
    const env={...process.env,CAW_AUTHORITY_CHILD:'1'}; delete env.NODE_TEST_CONTEXT;
    const child=spawn(process.execPath,['--input-type=module','-e',childCode,
      f.root,f.authority,JSON.stringify(f.expected),JSON.stringify(v.head)],{env,stdio:['ignore','ignore','pipe','ipc']});
    children.push(child);
    const exited=once(child,'exit');
    const msg=()=>Promise.race([once(child,'message').then(([x])=>x),exited.then(()=>{throw Error('child exited early');})]);
    return {child,exited,msg,ready:msg()};
  };
  const racers=[launch(f.a),launch(f.b)];
  assert.deepEqual(await Promise.all(racers.map(r=>r.ready)),['READY','READY']);
  const results=racers.map(r=>r.msg());
  for(const r of racers)r.child.send('GO');
  const values=await Promise.all(results);
  assert.deepEqual(await Promise.all(racers.map(r=>r.exited)),[[0,null],[0,null]]);
  assert.equal(values.filter(x=>x.ok===true).length,1);
  assert.equal(values.filter(x=>x.ok===false).length,1);
  const winner=values[0].ok?f.a:f.b, loser=values[0].ok?f.b:f.a;
  assert.deepEqual(recover(f.root,f.authority),{generation:1,...winner});
  const before=readFileSync(f.authority);
  assert.equal(await promote(f.root,f.authority,f.expected,loser.head),false);
  assert.deepEqual(readFileSync(f.authority),before);
  assert.equal(recover(f.root,f.authority).state.posts.length,3);
  assert.ok(existsSync(slot(f.root,loser.head)));
});
test('invalid candidate and missing committed slot fail without advancement or fallback',async t=>{
  const f=fixture(t), before=readFileSync(f.authority);
  const path=slot(f.root,f.a.head);
  writeFileSync(path,readFileSync(slot(f.root,f.b.head)));
  await assert.rejects(promote(f.root,f.authority,f.expected,f.a.head),/candidate head mismatch/);
  assert.deepEqual(readFileSync(f.authority),before);
  assert.equal(recover(f.root,f.authority).generation,0);
  assert.equal(await promote(f.root,f.authority,f.expected,f.b.head),true);
  rmSync(slot(f.root,f.b.head));
  const committed=readFileSync(f.authority);
  assert.throws(()=>recover(f.root,f.authority));
  assert.deepEqual(readFileSync(f.authority),committed);
  assert.ok(existsSync(slot(f.root,f.expected.pin)));
});
}
