// CAW #570 synthetic process-exit regression for cooperative caller locks.
// No automatic lock stealing. Only the test harness knows the child has exited;
// real recovery requires externally established writer quiescence and protected
// independent journal state. File timestamps/PIDs alone cannot prove that.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,copyFileSync,openSync,unlinkSync,existsSync,fsyncSync} from 'node:fs';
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


const env={...process.env,CAW_AUTHORITY_CHILD:'1',CAW_ACK_CHILD:'1',CAW_INTENT_CHILD:'1',CAW_TRANSITION_CHILD:'1',CAW_LOCK_RESTART_CHILD:'1'};
delete env.NODE_TEST_CONTEXT;
const intentURL=new URL('./humbabacaw-pq-caller-intent.test.mjs',import.meta.url).href;
const transitionURL=new URL('./humbabacaw-pq-caller-transition.test.mjs',import.meta.url).href;
const exitCode=`import {openSync,writeFileSync,fsyncSync} from 'node:fs';
import {saveIntent} from ${JSON.stringify(intentURL)};
const [path,old,next,phase]=process.argv.slice(1);
const fd=openSync(path+'.lock','wx',0o600);
writeFileSync(fd,'synthetic child lock');fsyncSync(fd);
if(phase==='pending')saveIntent(path,JSON.parse(old),JSON.parse(next));
if(phase==='partial') {const temp=openSync(path+'.tmp','wx',0o600);writeFileSync(temp,'{"body":');fsyncSync(temp);}
process.exit(73);`;
const transitionCode=`import {transition} from ${JSON.stringify(transitionURL)};
const [root,authority,path,expected,op,candidate]=process.argv.slice(1);
try{process.stdout.write(JSON.stringify(transition(root,authority,path,JSON.parse(expected),op,JSON.parse(candidate))));}
catch(e){process.stderr.write(e.message);process.exitCode=4;}`;
const call=(code,args)=>spawnSync(process.execPath,['--input-type=module','-e',code,...args],{env,encoding:'utf8',timeout:20000});
const contender=(f,path,state,op,candidate=null)=>call(transitionCode,[f.root,f.path,path,JSON.stringify(state),op,JSON.stringify(candidate)]);
function journal(t,f){
  const dir=mkdtempSync(join(tmpdir(),'caw-lock-restart-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'intent.json');saveIntent(path,f.old,null);return path;
}
function exitedChild(f,path,phase){
  const r=call(exitCode,[path,JSON.stringify(f.old),JSON.stringify(f.a.head),phase]);
  assert.equal(r.status,73,r.stderr);
  assert.equal(r.signal,null);
  assert.equal(readFileSync(path+'.lock','utf8'),'synthetic child lock');
}
// Deliberately a fixture-only operator step, never an exported recovery API.
// spawnSync returned after the one known writer exited. The test owns every
// writer and has an independent expected envelope, so no live writer can race.
function operatorReview(f,path,expected,status){
  assert.deepEqual(loadIntent(path),expected,'journal differs from independent pin');
  assert.equal(recoverIntent(f.root,f.path,path).status,status);
  assert.equal(readFileSync(path+'.lock','utf8'),'synthetic child lock');
  if(existsSync(path+'.tmp'))throw Error('unresolved partial write');
  unlinkSync(path+'.lock');
}
if(!process.env.CAW_LOCK_RESTART_CHILD){
  test('actual exit after lock acquisition blocks contenders; reviewed old state permits a new intent',t=>{
    const f=fixture(t),path=journal(t,f),expected=loadIntent(path);
    const j=readFileSync(path),db=readFileSync(f.path);
    exitedChild(f,path,'lock');
    const r=contender(f,path,expected,'begin',f.a.head);
    assert.equal(r.status,4);assert.match(r.stderr,/EEXIST/);
    assert.deepEqual(readFileSync(path),j);assert.deepEqual(readFileSync(f.path),db);
    operatorReview(f,path,expected,'acknowledged');
    assert.equal(contender(f,path,expected,'begin',f.a.head).status,0);
    assert.deepEqual(loadIntent(path).intended,f.a.head);
  });
  test('exit after durable pending intent preserves ambiguity even after reviewed lock removal',async t=>{
    const f=fixture(t),path=journal(t,f);
    const expected={version:1,acknowledged:f.old,intended:f.a.head};
    exitedChild(f,path,'pending');
    const j=readFileSync(path),db=readFileSync(f.path);
    assert.equal(contender(f,path,expected,'ack').status,4);
    operatorReview(f,path,expected,'ambiguous_old_head');
    assert.equal(contender(f,path,expected,'ack').status,4);
    assert.equal(contender(f,path,expected,'begin',f.b.head).status,4);
    assert.deepEqual(readFileSync(path),j);assert.deepEqual(readFileSync(f.path),db);
    // Independent exact authority commit, not automatic replay by recovery.
    assert.equal(await promote(f.root,f.path,f.old,f.a.head.pin),true);
    assert.equal(contender(f,path,expected,'ack').status,0);
    assert.deepEqual(loadIntent(path),{version:1,acknowledged:f.a.head,intended:null});
  });
  test('wrong independent journal pin or sibling authority cannot justify lock removal',async t=>{
    const f=fixture(t),path=journal(t,f);
    exitedChild(f,path,'pending');
    const expected={version:1,acknowledged:f.old,intended:f.a.head};
    const before=readFileSync(path);
    assert.throws(()=>operatorReview(f,path,{...expected,intended:f.b.head},'ambiguous_old_head'),/independent pin/);
    assert.equal(await promote(f.root,f.path,f.old,f.b.head.pin),true);
    const db=readFileSync(f.path);
    assert.throws(()=>operatorReview(f,path,expected,'committed'),/diverges/);
    assert.equal(readFileSync(path+'.lock','utf8'),'synthetic child lock');
    assert.deepEqual(readFileSync(path),before);assert.deepEqual(readFileSync(f.path),db);
  });
  test('terminated writer with incomplete temporary journal remains unresolved; no cleanup',t=>{
    const f=fixture(t),path=journal(t,f),expected=loadIntent(path);
    const j=readFileSync(path),db=readFileSync(f.path);
    exitedChild(f,path,'partial');
    const temp=readFileSync(path+'.tmp');
    assert.throws(()=>operatorReview(f,path,expected,'acknowledged'),/unresolved partial write/);
    assert.equal(contender(f,path,expected,'begin',f.a.head).status,4);
    assert.deepEqual(readFileSync(path+'.tmp'),temp);
    assert.equal(readFileSync(path+'.lock','utf8'),'synthetic child lock');
    assert.deepEqual(readFileSync(path),j);assert.deepEqual(readFileSync(f.path),db);
  });
}
