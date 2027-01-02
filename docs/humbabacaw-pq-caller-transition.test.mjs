// CAW #570 offline caller intent state machine. The exclusive lock is a
// local cooperative-writer fixture; stale locks fail closed, never expire.
// Neither the journal nor this lock protects against malicious rollback.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,copyFileSync,openSync,closeSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Lab,legacy,pq,makeKeys,spki,signBytes,wireSignature} from '../humbabacaw-pq-batch.mjs';
import {verifySegments} from './humbabacaw-pq-segmented-history.test.mjs';
import {promote} from './humbabacaw-pq-authority-cas.test.mjs';
import {saveIntent,loadIntent,recoverIntent} from './humbabacaw-pq-caller-intent.test.mjs';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
// Compare the complete canonical envelope after obtaining the lock, not
// merely the generation. Never clear a pending intent on ambiguous old head.
export function transition(root,authority,path,expected,operation,candidate=null){
  const lock=path+'.lock', fd=openSync(lock,'wx',0o600);
  try{
    const current=loadIntent(path);
    assert.deepEqual(current,expected,'stale caller state');
    const observed=recoverIntent(root,authority,path);
    if(operation==='begin'){
      if(current.intended!==null||observed.status!=='acknowledged'||candidate===null)throw Error('unresolved intent');
      saveIntent(path,current.acknowledged,candidate);
    }else if(operation==='ack'){
      if(candidate!==null||current.intended===null||observed.status!=='committed')throw Error('commit not proven');
      saveIntent(path,current.intended,null);
    }else throw Error('invalid transition');
    return loadIntent(path);
  }finally{closeSync(fd);unlinkSync(lock);}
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

const env={...process.env,CAW_AUTHORITY_CHILD:'1',CAW_ACK_CHILD:'1',CAW_INTENT_CHILD:'1',CAW_TRANSITION_CHILD:'1'};
delete env.NODE_TEST_CONTEXT;
const childCode=`import {transition} from ${JSON.stringify(import.meta.url)};
const [root,authority,path,expected,operation,candidate]=process.argv.slice(1);
try{process.stdout.write(JSON.stringify(transition(root,authority,path,JSON.parse(expected),operation,JSON.parse(candidate))));}
catch(e){process.stderr.write(e.message);process.exitCode=4;}`;
const child=(f,path,expected,operation,candidate=null)=>spawnSync(process.execPath,['--input-type=module','-e',childCode,f.root,f.path,path,JSON.stringify(expected),operation,JSON.stringify(candidate)],{env,encoding:'utf8',timeout:20000});
function journal(t,f){
  const dir=mkdtempSync(join(tmpdir(),'caw-transition-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'intent.json');saveIntent(path,f.old,null);return path;
}
if(!process.env.CAW_TRANSITION_CHILD){
  test('second caller using stale snapshot cannot replace pending sibling',t=>{
    const f=fixture(t),path=journal(t,f),old=loadIntent(path);
    assert.equal(child(f,path,old,'begin',f.a.head).status,0);
    const pending=readFileSync(path),db=readFileSync(f.path);
    const r=child(f,path,old,'begin',f.b.head);
    assert.equal(r.status,4);assert.match(r.stderr,/stale caller state/);
    assert.deepEqual(readFileSync(path),pending);assert.deepEqual(readFileSync(f.path),db);
  });
  test('pending intent cannot be cleared or replaced while authority is ambiguous',t=>{
    const f=fixture(t),path=journal(t,f);
    transition(f.root,f.path,path,loadIntent(path),'begin',f.a.head);
    const state=loadIntent(path),before=readFileSync(path),db=readFileSync(f.path);
    for(const [op,candidate] of [['ack',null],['begin',f.b.head]]){
      const r=child(f,path,state,op,candidate);assert.equal(r.status,4,r.stderr);
      assert.deepEqual(readFileSync(path),before);assert.deepEqual(readFileSync(f.path),db);
    }
  });
  test('exact committed successor can be acknowledged once; stale writer fails',async t=>{
    const f=fixture(t),path=journal(t,f),old=loadIntent(path);
    const pending=transition(f.root,f.path,path,old,'begin',f.a.head);
    assert.equal(await promote(f.root,f.path,f.old,f.a.head.pin),true);
    assert.equal(child(f,path,pending,'ack').status,0);
    const acknowledged=readFileSync(path),db=readFileSync(f.path);
    assert.deepEqual(loadIntent(path),{version:1,acknowledged:f.a.head,intended:null});
    assert.equal(child(f,path,pending,'ack').status,4);
    assert.equal(child(f,path,old,'begin',f.b.head).status,4);
    assert.deepEqual(readFileSync(path),acknowledged);assert.deepEqual(readFileSync(f.path),db);
  });
  test('existing cooperative lock fails closed and is never removed by contender',t=>{
    const f=fixture(t),path=journal(t,f),old=loadIntent(path);
    writeFileSync(path+'.lock','prior writer',{flag:'wx'});
    const before=readFileSync(path),db=readFileSync(f.path);
    const r=child(f,path,old,'begin',f.a.head);assert.equal(r.status,4);assert.match(r.stderr,/EEXIST/);
    assert.equal(readFileSync(path+'.lock','utf8'),'prior writer');
    assert.deepEqual(readFileSync(path),before);assert.deepEqual(readFileSync(f.path),db);
  });
}
