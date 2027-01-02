// Offline CAW #570: reconcile an interrupted acknowledgement using an
// independently retained expected tuple and intended candidate. This models
// process exit, not a power-loss guarantee or a rollback-resistant authority.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Lab,legacy,pq,makeKeys,spki,signBytes,wireSignature} from '../humbabacaw-pq-batch.mjs';
import {verifySegments} from './humbabacaw-pq-segmented-history.test.mjs';
import {promote,recover} from './humbabacaw-pq-authority-cas.test.mjs';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const same=(a,b)=>a.version===b.version && a.segments===b.segments && a.records===b.records && a.digest===b.digest;
function validatePin(pin) {
  if(!pin || Object.keys(pin).length!==4 || pin.version!==2 ||
     !Number.isSafeInteger(pin.segments) || pin.segments<0 || pin.segments>8 ||
     !Number.isSafeInteger(pin.records) || pin.records<0 || pin.records>128 ||
     typeof pin.digest!=='string' || !/^[a-f0-9]{64}$/.test(pin.digest)) throw Error('invalid caller pin');
}
function validateHead(head) {
  if(!head || Object.keys(head).length!==2 || !Number.isSafeInteger(head.generation) || head.generation<0) throw Error('invalid caller head');
  validatePin(head.pin);
}
// The caller keeps the previous acknowledged head and exact intended
// successor outside the authority's failure/rollback domain. A matching
// successor confirms this one operation; an unexpected head is never adopted.
export function reconcile(root,path,acknowledged,intended=null) {
  validateHead(acknowledged);
  if(intended!==null){
    validateHead(intended);
    if(intended.generation!==acknowledged.generation+1 || intended.pin.segments<=acknowledged.pin.segments || intended.pin.records<=acknowledged.pin.records) throw Error('invalid intended successor');
  }
  const result=recover(root,path);
  if(result.generation===acknowledged.generation && same(result.head,acknowledged.pin))
    return {status:intended===null?'acknowledged':'not_committed',...result};
  if(intended!==null && result.generation===intended.generation && same(result.head,intended.pin))
    return {status:'committed',...result};
  throw Error('authority diverges from independently retained expectation');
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
const env={...process.env,CAW_AUTHORITY_CHILD:'1',CAW_ACK_CHILD:'1'};delete env.NODE_TEST_CONTEXT;
const child=(code,args)=>spawnSync(process.execPath,['--input-type=module','-e',code,...args],{env,encoding:'utf8',timeout:20000});
const promoteURL=new URL('./humbabacaw-pq-authority-cas.test.mjs',import.meta.url).href;
const crashCode=`import {promote} from ${JSON.stringify(promoteURL)};
const [root,path,old,next]=process.argv.slice(1);
if(!await promote(root,path,JSON.parse(old),JSON.parse(next))) process.exit(5);
// Deliberately terminate after SQLite committed, before any acknowledgement.
process.exit(73);`;
const recoverCode=`import {reconcile} from ${JSON.stringify(import.meta.url)};
const [root,path,old,next]=process.argv.slice(1);
try{ const result=reconcile(root,path,JSON.parse(old),JSON.parse(next));process.stdout.write(JSON.stringify(result));process.exit(0); }
catch(e){process.stderr.write(e.message);process.exit(4);}`;
function crash(f,next){
  const r=child(crashCode,[f.root,f.path,JSON.stringify(f.old),JSON.stringify(next.pin)]);
  assert.equal(r.status,73,r.stderr);assert.equal(r.stdout,'');
}
function fresh(f,old,next){return child(recoverCode,[f.root,f.path,JSON.stringify(old),JSON.stringify(next)]);}
if(!process.env.CAW_ACK_CHILD){
  test('fresh process recovers exact committed successor after lost acknowledgement',t=>{
    const f=fixture(t);
    assert.equal(reconcile(f.root,f.path,f.old,f.a.head).status,'not_committed');
    crash(f,f.a.head);
    const before=readFileSync(f.path), r=fresh(f,f.old,f.a.head);
    assert.equal(r.status,0,r.stderr);const result=JSON.parse(r.stdout);
    assert.equal(result.status,'committed');assert.deepEqual(result.head,f.a.head.pin);
    assert.equal(result.generation,1);assert.deepEqual(result.state,f.a.state);
    assert.equal(result.state.posts.length,3);assert.deepEqual(readFileSync(f.path),before);
    assert.equal(reconcile(f.root,f.path,f.a.head).status,'acknowledged');
  });
  test('a different valid committed sibling is not acknowledged as the intended operation',t=>{
    const f=fixture(t);crash(f,f.b.head);
    const before=readFileSync(f.path), r=fresh(f,f.old,f.a.head);
    assert.equal(r.status,4);assert.match(r.stderr,/diverges/);assert.deepEqual(readFileSync(f.path),before);
  });
  test('a valid stale authority backup cannot pass a separately retained acknowledged head',t=>{
    const f=fixture(t);crash(f,f.a.head);copyFileSync(f.backup,f.path);
    const stale=readFileSync(f.path), r=fresh(f,f.a.head,null);
    assert.equal(r.status,4);assert.match(r.stderr,/diverges/);assert.deepEqual(readFileSync(f.path),stale);
    // Without an independent newer acknowledgement a rolled-back authority
    // is indistinguishable from an operation that never committed.
    assert.equal(reconcile(f.root,f.path,f.old,f.a.head).status,'not_committed');
    assert.throws(()=>reconcile(f.root,f.path,null),/invalid caller head/);
  });
}
