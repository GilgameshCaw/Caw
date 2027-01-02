// CAW #570 offline experiment: durable caller-side intent before promotion.
// The caller journal must be independently protected from authority rollback.
// fsync + rename here model POSIX local persistence, not physical power-loss
// or a distributed transaction. An old authority head is ambiguous on restart.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,copyFileSync,
  openSync,readSync,closeSync,fsyncSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Lab,legacy,pq,makeKeys,spki,signBytes,wireSignature} from '../humbabacaw-pq-batch.mjs';
import {verifySegments} from './humbabacaw-pq-segmented-history.test.mjs';
import {promote} from './humbabacaw-pq-authority-cas.test.mjs';
import {reconcile} from './humbabacaw-pq-authority-ack.test.mjs';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const keys=(x,n)=>x!==null && typeof x==='object' && !Array.isArray(x) && Object.keys(x).length===n;
function head(h){
  if(!keys(h,2)||!Number.isSafeInteger(h.generation)||h.generation<0||
    !keys(h.pin,4)||h.pin.version!==2||
    !Number.isSafeInteger(h.pin.segments)||h.pin.segments<0||h.pin.segments>8||
    !Number.isSafeInteger(h.pin.records)||h.pin.records<0||h.pin.records>128||
    typeof h.pin.digest!=='string'||! /^[a-f0-9]{64}$/.test(h.pin.digest)) throw Error('invalid intent head');
}
function encode(acknowledged,intended){
  head(acknowledged);
  if(intended!==null){
    head(intended);
    if(intended.generation!==acknowledged.generation+1||
      intended.pin.segments<=acknowledged.pin.segments||
      intended.pin.records<=acknowledged.pin.records) throw Error('invalid intent successor');
  }
  const body={version:1,acknowledged,intended};
  return JSON.stringify({body,digest:hash(['HUMBABA-CALLER-INTENT',body])});
}
// Single caller writer; fail if temp already exists. No auto reset/recreate.
export function saveIntent(path,acknowledged,intended){
  const body=encode(acknowledged,intended), temp=path+'.tmp';
  const fd=openSync(temp,'wx',0o600);
  try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}
  renameSync(temp,path);
  const dir=openSync(dirname(path),'r');
  try{fsyncSync(dir);}finally{closeSync(dir);}
}
export function loadIntent(path){
  const fd=openSync(path,'r');
  try{
    const buf=Buffer.alloc(4097);let n=0;
    while(n<buf.length){const step=readSync(fd,buf,n,buf.length-n,null);if(!step)break;n+=step;}
    if(n===buf.length)throw Error('intent oversized');
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n));
    const env=JSON.parse(raw);
    if(!keys(env,2)||!keys(env.body,3)||env.body.version!==1||
       !Object.hasOwn(env.body,'acknowledged')||!Object.hasOwn(env.body,'intended')||
       encode(env.body.acknowledged,env.body.intended)!==raw) throw Error('invalid intent envelope');
    return env.body;
  }finally{closeSync(fd);}
}
export function recoverIntent(root,authority,path){
  const j=loadIntent(path);
  const r=reconcile(root,authority,j.acknowledged,j.intended);
  // Never authorize blind replay: rollback and never-committed look identical
  // if the only independent evidence is the old pin and an outstanding intent.
  return {...r,status:r.status==='not_committed'?'ambiguous_old_head':r.status};
}
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'caw-authority-ack-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const old=makeKeys(legacy), next=makeKeys(pq), at=1800000000000, expires=at+60000;
  const genesis={domain:'offline-authority-ack',account:'synthetic',initialKey:spki(old.publicKey)};
  const init={version:2,segments:0,records:0,digest:hash(['HUMBABA-SEGMENT-GENESIS',2,genesis.domain,genesis.account,genesis.initialKey])};
  const base=new Lab(genesis.domain,genesis.account,old.publicKey), text='legacy post';
  const sig=signBytes(old.privateKey,base.postBytes(text,expires));
  const first={index:0,previousDigest:init.digest,records:[{kind:'post',text,expires,acceptedAt:at,signature:wireSignature(sig)}]};
  const prefix=verifySegments(genesis,[first],init).head;
  const write=(pin,segments)=>writeFileSync(join(root,pin.digest+'.json'),JSON.stringify({genesis,segments}),{flag:'wx'});
  write(prefix,[first]);
  const path=join(root,'authority.sqlite'), db=new DatabaseSync(path);
  try{
    db.exec('CREATE TABLE head(id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, version INTEGER NOT NULL, segments INTEGER NOT NULL, records INTEGER NOT NULL, digest TEXT NOT NULL)');
    db.prepare('INSERT INTO head VALUES(1,0,?,?,?,?)').run(prefix.version,prefix.segments,prefix.records,prefix.digest);
  }finally{db.close();}
  const backup=join(root,'before.sqlite'); copyFileSync(path,backup);
  const make=label=>{
    const lab=new Lab(genesis.domain,genesis.account,old.publicKey);
    lab.post({text,expires,signature:sig},at);
    const rb=lab.rotationBytes(next.publicKey,expires), authorization=signBytes(old.privateKey,rb), proof=signBytes(next.privateKey,rb);
    lab.rotate({newPublicKey:next.publicKey,expires,authorization,proof},at+1);
    const entries=[{nonce:lab.snapshot().nonce,text:label},{nonce:lab.snapshot().nonce+1,text:'鳥'}];
    const signature=signBytes(next.privateKey,lab.batchBytes(entries,expires));
    const second={index:1,previousDigest:prefix.digest,records:[{kind:'rotate',newKey:spki(next.publicKey),expires,acceptedAt:at+1,authorization:wireSignature(authorization),proof:wireSignature(proof)},{kind:'post-batch',entries,expires,acceptedAt:at+2,signature:wireSignature(signature)}]};
    const v=verifySegments(genesis,[first,second],prefix);write(v.head,[first,second]);
    return {head:{generation:1,pin:v.head},state:v.state};
  };
  return {root,path,backup,old:{generation:0,pin:prefix},a:make('intended'),b:make('sibling')};
}

const env={...process.env,CAW_AUTHORITY_CHILD:'1',CAW_ACK_CHILD:'1',CAW_INTENT_CHILD:'1'};
delete env.NODE_TEST_CONTEXT;
const call=(code,args)=>spawnSync(process.execPath,['--input-type=module','-e',code,...args],{env,encoding:'utf8',timeout:20000});
const promoteURL=new URL('./humbabacaw-pq-authority-cas.test.mjs',import.meta.url).href;
const crashCode=`import {promote} from ${JSON.stringify(promoteURL)};
  const [root,path,old,next]=process.argv.slice(1);
  if(!await promote(root,path,JSON.parse(old),JSON.parse(next)))process.exit(5);
  process.exit(73);`;
const readCode=`import {recoverIntent} from ${JSON.stringify(import.meta.url)};
  const [root,authority,path]=process.argv.slice(1);
  try{process.stdout.write(JSON.stringify(recoverIntent(root,authority,path)));process.exit(0);}
  catch(e){process.stderr.write(e.message);process.exit(4);}`;
const fresh=(f,path)=>call(readCode,[f.root,f.path,path]);
function crash(f,next){
  const r=call(crashCode,[f.root,f.path,JSON.stringify(f.old),JSON.stringify(next.pin)]);
  assert.equal(r.status,73,r.stderr);
}
function separate(t){
  const dir=mkdtempSync(join(tmpdir(),'caw-independent-intent-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,'intent.json');
}
if(!process.env.CAW_INTENT_CHILD){
  test('durable intent resolves exact successor after process termination; ack survives fresh read',t=>{
    const f=fixture(t), path=separate(t);
    saveIntent(path,f.old,f.a.head);
    const pending=readFileSync(path);
    assert.equal(JSON.parse(fresh(f,path).stdout).status,'ambiguous_old_head');
    crash(f,f.a.head);
    const result=fresh(f,path);
    assert.equal(result.status,0,result.stderr);
    const v=JSON.parse(result.stdout);
    assert.equal(v.status,'committed');assert.deepEqual(v.head,f.a.head.pin);
    assert.deepEqual(v.state,f.a.state);assert.equal(v.state.posts.length,3);
    assert.deepEqual(readFileSync(path),pending);
    saveIntent(path,f.a.head,null);
    assert.equal(JSON.parse(fresh(f,path).stdout).status,'acknowledged');
    copyFileSync(f.backup,f.path);
    const stale=fresh(f,path);
    assert.equal(stale.status,4);assert.match(stale.stderr,/diverges/);
  });
  test('old authority with pending intent remains ambiguous even after rollback; no auto replay',t=>{
    const f=fixture(t), path=separate(t);
    saveIntent(path,f.old,f.a.head);
    const before=fresh(f,path);assert.equal(before.status,0,before.stderr);
    crash(f,f.a.head);copyFileSync(f.backup,f.path);
    const db=readFileSync(f.path), journal=readFileSync(path);
    const after=fresh(f,path);assert.equal(after.status,0,after.stderr);
    assert.deepEqual(JSON.parse(after.stdout),JSON.parse(before.stdout));
    assert.equal(JSON.parse(after.stdout).status,'ambiguous_old_head');
    assert.deepEqual(readFileSync(f.path),db);assert.deepEqual(readFileSync(path),journal);
  });
  test('torn, modified, missing and oversized caller journal fail closed without rewriting',t=>{
    const f=fixture(t), path=separate(t);
    saveIntent(path,f.old,f.a.head);
    const original=readFileSync(path), db=readFileSync(f.path);
    for(const bad of [original.subarray(0,original.length-2),Buffer.alloc(4097,65),
      Buffer.from(original.toString().replace(f.a.head.pin.digest,f.b.head.pin.digest))]){
      writeFileSync(path,bad);
      assert.equal(fresh(f,path).status,4);
      assert.deepEqual(readFileSync(path),bad);assert.deepEqual(readFileSync(f.path),db);
    }
    rmSync(path);assert.equal(fresh(f,path).status,4);
    assert.deepEqual(readFileSync(f.path),db);
  });
  test('valid sibling does not satisfy independently persisted intended head',t=>{
    const f=fixture(t), path=separate(t);
    saveIntent(path,f.old,f.a.head);crash(f,f.b.head);
    const db=readFileSync(f.path), j=readFileSync(path), r=fresh(f,path);
    assert.equal(r.status,4);assert.match(r.stderr,/diverges/);
    assert.deepEqual(readFileSync(f.path),db);assert.deepEqual(readFileSync(path),j);
  });
}
