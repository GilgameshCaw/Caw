// CAW #570 offline evidence classification after a caller writer exits.
// A complete temporary journal is NOT a committed journal or permission to
// replay. External quiescence and independently retained expected bytes are
// assumptions of this synthetic fixture; no production recovery API.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,copyFileSync,
  openSync,readSync,closeSync,fsyncSync,fstatSync,constants,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Lab,legacy,pq,makeKeys,spki,signBytes,wireSignature} from '../humbabacaw-pq-batch.mjs';
import {verifySegments} from './humbabacaw-pq-segmented-history.test.mjs';
import {promote} from './humbabacaw-pq-authority-cas.test.mjs';
import {saveIntent,loadIntent,recoverIntent} from './humbabacaw-pq-caller-intent.test.mjs';
import {transition} from './humbabacaw-pq-caller-transition.test.mjs';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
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

// Bounded, read-only inspection of a local POSIX fixture while every writer
// is known to be stopped. Reject symlinks, nonregular files and oversized
// data before classification; never rename, unlink, adopt or replay.
function readEvidence(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    if(!fstatSync(fd).isFile())throw Error('nonregular evidence');
    const buf=Buffer.alloc(4097);let n=0;
    while(n<buf.length){
      const step=readSync(fd,buf,n,buf.length-n,null);
      if(!step)break;n+=step;
    }
    if(n===buf.length)throw Error('evidence oversized');
    return buf.subarray(0,n);
  }finally{closeSync(fd);}
}
function review(f,path,expected,oldBytes,preparedBytes){
  assert.deepEqual(readEvidence(path),oldBytes,'journal byte pin mismatch');
  assert.deepEqual(loadIntent(path),expected,'journal semantic pin mismatch');
  const authority=recoverIntent(f.root,f.path,path).status;
  const lock=readEvidence(path+'.lock');
  assert.equal(lock.toString(),'synthetic child lock');
  const temp=readEvidence(path+'.tmp');
  let classification='unrecognized';
  if(temp.equals(oldBytes))classification='exact_old';
  else if(temp.equals(preparedBytes))classification='exact_prepared';
  else if(temp.length>0 && temp.length<preparedBytes.length &&
    preparedBytes.subarray(0,temp.length).equals(temp))classification='partial_prepared';
  return {authority,classification,bytes:temp.length,sha256:createHash('sha256').update(temp).digest('hex')};
}
function journal(t,f){
  const dir=mkdtempSync(join(tmpdir(),'caw-temp-evidence-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'intent.json'),expected={version:1,acknowledged:f.old,intended:null};
  saveIntent(path,f.old,null);
  // Retain the exact expected next envelope independently before the crash.
  const prepared=join(dir,'expected.json'),sibling=join(dir,'sibling.json');
  saveIntent(prepared,f.old,f.a.head);saveIntent(sibling,f.old,f.b.head);
  return {path,expected,oldBytes:readFileSync(path),preparedBytes:readFileSync(prepared),
    siblingBytes:readFileSync(sibling)};
}
function exitedWriter(path,bytes){
  const child=spawnSync(process.execPath,['--input-type=module','-e',
    `import {openSync,writeFileSync,fsyncSync} from 'node:fs';
     const [path,base64]=process.argv.slice(1);
     const lock=openSync(path+'.lock','wx',0o600);
     writeFileSync(lock,'synthetic child lock');fsyncSync(lock);
     const fd=openSync(path+'.tmp','wx',0o600);
     writeFileSync(fd,Buffer.from(base64,'base64'));fsyncSync(fd);
     process.exit(73);`,path,bytes.toString('base64')],{encoding:'utf8',timeout:20000});
  assert.equal(child.status,73,child.stderr);assert.equal(child.signal,null);
}
function snapshot(f,path){
  return [path,path+'.lock',path+'.tmp',f.path].map(p=>readFileSync(p));
}
test('complete prepared temporary journal is evidence only; no adoption or replay',t=>{
  const f=fixture(t),j=journal(t,f);
  exitedWriter(j.path,j.preparedBytes);
  const before=snapshot(f,j.path);
  const r=review(f,j.path,j.expected,j.oldBytes,j.preparedBytes);
  assert.equal(r.classification,'exact_prepared');assert.equal(r.authority,'acknowledged');
  assert.equal(r.sha256,createHash('sha256').update(j.preparedBytes).digest('hex'));
  assert.throws(()=>transition(f.root,f.path,j.path,j.expected,'begin',f.a.head),/EEXIST/);
  assert.deepEqual(snapshot(f,j.path),before);
});
test('exact old, partial prepared and valid sibling bytes are distinct but all preserved',t=>{
  const f=fixture(t);
  for(const [kind,select] of [
    ['exact_old',j=>j.oldBytes],
    ['partial_prepared',j=>j.preparedBytes.subarray(0,71)],
    ['unrecognized',j=>j.siblingBytes]]){
    const j=journal(t,f);exitedWriter(j.path,select(j));
    const before=snapshot(f,j.path);
    assert.equal(review(f,j.path,j.expected,j.oldBytes,j.preparedBytes).classification,kind);
    assert.deepEqual(snapshot(f,j.path),before);
  }
});
test('oversized or symlinked temporary evidence fails closed and remains intact',t=>{
  const f=fixture(t),j=journal(t,f);
  exitedWriter(j.path,Buffer.alloc(4097,65));
  const before=snapshot(f,j.path);
  assert.throws(()=>review(f,j.path,j.expected,j.oldBytes,j.preparedBytes),/oversized/);
  assert.deepEqual(snapshot(f,j.path),before);
  const k=journal(t,f);
  writeFileSync(k.path+'.lock','synthetic child lock',{flag:'wx'});
  symlinkSync(k.path,k.path+'.tmp');
  assert.throws(()=>review(f,k.path,k.expected,k.oldBytes,k.preparedBytes),/ELOOP/);
  assert.deepEqual(readFileSync(k.path),k.oldBytes);
});
test('new authority with only an old committed journal is not resolved by complete temp',async t=>{
  const f=fixture(t),j=journal(t,f);
  exitedWriter(j.path,j.preparedBytes);
  assert.equal(await promote(f.root,f.path,f.old,f.a.head.pin),true);
  const before=snapshot(f,j.path);
  assert.throws(()=>review(f,j.path,j.expected,j.oldBytes,j.preparedBytes),/diverges|acknowledged|unexpected/);
  assert.deepEqual(snapshot(f,j.path),before);
});
