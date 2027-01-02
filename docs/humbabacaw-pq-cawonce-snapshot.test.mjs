// Offline CAW #570 fixture: import a bounded sender-scoped bitmap snapshot.
// Reference: CawActions.sol blob d85f0a3b8d374899c6e293bada5548a2b9e4e6fe,
// lines 829, 1297-1300, 1954-1982. A missing word is UNKNOWN, not zero.
// The independent pin is synthetic; no RPC, state proof, block finality,
// live nonce reservation, atomic chain acceptance or production protocol.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hasKeccak,postCommitment} from './humbabacaw-pq-wire.mjs';
import {Lab,pq,makeKeys,spki,signBytes,wireSignature,makeCheckpoint} from '../humbabacaw-pq-batch.mjs';
import {initializeReceiver,inspectReceiver,acceptStream} from '../humbabacaw-pq-sqlite-receiver.mjs';
import {initializeCallerPin,readReceiptWithCallerPin} from '../humbabacaw-pq-caller-pin.mjs';

const max=0xffffffff, uint32=n=>Number.isInteger(n)&&n>=0&&n<=max;
const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const hex64=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const scope=Object.freeze({chainId:84532,contract:'0x0000000000000000000000000000000000000123',senderId:101,networkId:3});
const block={number:5000,hash:'0x'+'ab'.repeat(32)}; // explicitly synthetic
const wordHex=n=>n.toString(16).padStart(64,'0');
const snapshot={version:1,...scope,block,words:[{index:0,bits:wordHex(1n<<42n)},{index:1,bits:wordHex(0n)}]};
const encode=v=>Buffer.from(JSON.stringify(v));
const pinFor=bytes=>hash(Buffer.concat([Buffer.from('caw-bitmap-fixture-v1\0'),bytes]));
function importSnapshot(bytes,expected,independentPin){
  if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>8192||!hex64(independentPin)||pinFor(bytes)!==independentPin)
    throw Error('snapshot bytes or pin');
  const v=JSON.parse(bytes.toString('utf8'));
  if(!exact(v,['version','chainId','contract','senderId','networkId','block','words'])||v.version!==1||
     v.chainId!==expected.chainId||v.contract!==expected.contract||v.senderId!==expected.senderId||v.networkId!==expected.networkId||
     !exact(v.block,['number','hash'])||!Number.isSafeInteger(v.block.number)||v.block.number<0||
     v.block.number!==expected.block.number||v.block.hash!==expected.block.hash||
     typeof v.block.hash!=='string'||!/^0x[0-9a-f]{64}$/.test(v.block.hash)||
     !Array.isArray(v.words)||v.words.length<1||v.words.length>64)throw Error('snapshot context or bounds');
  // Enforce canonical bytes, field order, no duplicates/aliases/whitespace.
  const words=new Map();let last=-1;
  for(const w of v.words){
    if(!exact(w,['index','bits'])||!Number.isInteger(w.index)||w.index<=last||w.index>0xffffff||!hex64(w.bits))
      throw Error('snapshot word');
    words.set(w.index,BigInt('0x'+w.bits));last=w.index;
  }
  const canonical=encode({version:1,chainId:v.chainId,contract:v.contract,senderId:v.senderId,networkId:v.networkId,
    block:{number:v.block.number,hash:v.block.hash},words:v.words.map(w=>({index:w.index,bits:w.bits}))});
  if(!canonical.equals(bytes))throw Error('noncanonical snapshot');
  return Object.freeze({pin:independentPin,used(n){
    if(!uint32(n))throw Error('outside uint32');const index=Math.floor(n/256);
    if(!words.has(index))throw Error('unknown bitmap word');
    return (words.get(index)&(1n<<BigInt(n&255)))!==0n;
  }});
}
const expected={...scope,block};
const open=(v=snapshot)=>{const bytes=encode(v);return importSnapshot(bytes,expected,pinFor(bytes));};
const action=cawonce=>({actionType:0,senderId:101,receiverId:0,receiverCawonce:0,networkId:3,cawonce,
  recipients:[],amounts:[],text:Buffer.from('bdd5f39c115c','hex')});
function project(s,seq,actions){
  if(!Number.isSafeInteger(seq)||seq<0||!Array.isArray(actions)||actions.length<1||actions.length>16||
     !Number.isSafeInteger(seq+actions.length))throw Error('invalid sequence');
  return actions.map((a,i)=>{
    if(!exact(a,['actionType','senderId','receiverId','receiverCawonce','networkId','cawonce','recipients','amounts','text'])||
      a.actionType!==0||a.senderId!==scope.senderId||a.networkId!==scope.networkId||a.receiverId!==0||a.receiverCawonce!==0||
      !uint32(a.cawonce)||!Array.isArray(a.recipients)||a.recipients.length||!Array.isArray(a.amounts)||a.amounts.length||
      !Buffer.isBuffer(a.text)||a.text.length<1||a.text.length>420)throw Error('outside fixture POST subset');
    if(i&&a.cawonce!==actions[0].cawonce+i)throw Error('noncontiguous cawonce');
    if(s.used(a.cawonce))throw Error('used cawonce');return {nonce:seq+i,text:postCommitment(scope,a)};
  });
}
const opts={skip:!hasKeccak&&'requires OpenSSL keccak-256 support'};
test('explicit zero-word coverage is required, including across a word boundary',opts,()=>{
  const s=open();assert.equal(s.used(42),true);assert.equal(s.used(255),false);assert.equal(s.used(256),false);
  assert.throws(()=>s.used(512),/unknown/);assert.throws(()=>s.used(max+1),/uint32/);
  assert.equal(project(s,10,[action(255),action(256)]).length,2);
  assert.throws(()=>project(open({...snapshot,words:snapshot.words.slice(0,1)}),10,[action(255),action(256)]),/unknown/);
  assert.throws(()=>project(s,10,[action(42)]),/used/);
});
test('reject wrong pinned bytes, sender, chain, contract, network and block even with valid new digest',()=>{
  const bytes=encode(snapshot),pin=pinFor(bytes);
  assert.throws(()=>importSnapshot(encode({...snapshot,words:[{index:0,bits:wordHex(0n)}]}),expected,pin),/pin/);
  for(const change of [{senderId:102},{chainId:1},{contract:'0x'+'00'.repeat(20)},{networkId:4},
    {block:{...block,number:5001}},{block:{...block,hash:'0x'+'cd'.repeat(32)}}])
    assert.throws(()=>open({...snapshot,...change}),/context/);
});
test('canonical bounded bitmap rejects malformed, duplicate, out-of-range and reordered words',()=>{
  for(const words of [[],[snapshot.words[0],snapshot.words[0]],[...snapshot.words].reverse(),
    [{index:-1,bits:wordHex(0n)}],[{index:0x1000000,bits:wordHex(0n)}],[{index:0,bits:'0'}],
    Array.from({length:65},(_,index)=>({index,bits:wordHex(0n)})),[{index:0,bits:wordHex(0n),extra:true}]])
    assert.throws(()=>open({...snapshot,words}));
  const altered=Buffer.from(encode(snapshot).toString().replace('"version":1','"version":1,"version":1'));
  assert.throws(()=>importSnapshot(altered,expected,pinFor(altered)),/noncanonical/);
  const last=open({...snapshot,words:[{index:0xffffff,bits:wordHex(1n<<255n)}]});
  assert.equal(last.used(max),true);assert.equal(last.used(max-1),false);
});
test('bind synthetic snapshot pin to lab authorization and exact receipt, not a live nonce claim',opts,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'caw-bitmap-pin-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),caller=join(dir,'caller.sqlite');
  const s=open(),keys=makeKeys(pq),now=1800000000000,expires=now+60000;
  const domain='offline-caw-bitmap:'+s.pin,genesis={domain,account:'101',initialKey:spki(keys.publicKey)};
  const lab=new Lab(domain,'101',keys.publicKey),history={genesis,records:[]};
  const checkpoint=makeCheckpoint(history);initializeReceiver(receiver,history,checkpoint);initializeCallerPin(caller,checkpoint);
  const entries=project(s,0,[action(255),action(256)]);
  const other=open({...snapshot,words:[{index:0,bits:wordHex(1n<<41n)},snapshot.words[1]]});
  const alternate=new Lab('offline-caw-bitmap:'+other.pin,'101',keys.publicKey);
  assert.deepEqual(project(other,0,[action(255),action(256)]),entries);
  const wrong=encode({entries,expires,signature:wireSignature(signBytes(keys.privateKey,alternate.batchBytes(entries,expires)))});
  const good=encode({entries,expires,signature:wireSignature(signBytes(keys.privateKey,lab.batchBytes(entries,expires)))});
  const old=readFileSync(receiver);await assert.rejects(acceptStream(receiver,checkpoint,[wrong],now),/signature/);
  assert.deepEqual(readFileSync(receiver),old);await acceptStream(receiver,checkpoint,[good],now);
  const accepted=inspectReceiver(receiver,checkpoint);assert.equal(accepted.state.nonce,2);
  assert.deepEqual(accepted.state.posts,entries.map(e=>e.text));
  assert.equal(await readReceiptWithCallerPin(receiver,caller,[wrong]),null);
  const receipt=await readReceiptWithCallerPin(receiver,caller,[good]);assert.deepEqual(receipt.callerPin,accepted.checkpoint);
  assert.deepEqual(await readReceiptWithCallerPin(receiver,caller,[good]),receipt);
  assert.equal(s.used(255),false);assert.equal(s.used(256),false); // immutable observation only
});

// Two independently pinned synthetic observations, not a proof of ancestry.
// Never infer freshness from a larger height alone; caller supplies both pins.
function advanceSnapshot(oldBytes,oldContext,oldPin,newBytes,newContext,newPin){
  const old=importSnapshot(oldBytes,oldContext,oldPin);
  const next=importSnapshot(newBytes,newContext,newPin);
  for(const field of ['chainId','contract','senderId','networkId'])
    if(oldContext[field]!==newContext[field])throw Error('changed scope');
  if(newContext.block.number<=oldContext.block.number||newContext.block.hash===oldContext.block.hash)
    throw Error('non-increasing observation');
  // Old covered words must remain covered; a previously set bit cannot clear.
  const prior=JSON.parse(oldBytes.toString('utf8')).words;
  for(const word of prior){
    for(let bit=0;bit<256;bit++){
      const n=word.index*256+bit;
      const nextUsed=next.used(n); // unknown is an error, even for an old zero
      if(old.used(n)&&!nextUsed)throw Error('cleared observed bit');
    }
  }
  return next;
}
const nextBlock={number:5001,hash:'0x'+'cd'.repeat(32)};
const nextContext={...scope,block:nextBlock};
const later={...snapshot,block:nextBlock,words:[
  {index:0,bits:wordHex((1n<<42n)|(1n<<255n))},
  {index:1,bits:wordHex(1n)},
  {index:2,bits:wordHex(0n)}
]};
const advance=(v=later,context=nextContext,pin=pinFor(encode(v)))=>
  advanceSnapshot(encode(snapshot),expected,pinFor(encode(snapshot)),encode(v),context,pin);
test('later independent observation preserves used bits and expands explicit coverage',opts,()=>{
  const old=open(),next=advance();
  assert.equal(old.used(255),false);assert.equal(next.used(255),true);
  assert.equal(next.used(42),true);assert.equal(next.used(256),true);
  assert.equal(next.used(512),false);assert.throws(()=>next.used(768),/unknown/);
  assert.throws(()=>project(next,10,[action(255),action(256)]),/used/);
  assert.equal(project(next,10,[action(512)]).length,1);
});
test('later observation cannot clear prior bits, drop coverage or substitute its bytes',()=>{
  assert.throws(()=>advance({...later,words:[{index:0,bits:wordHex(0n)},...later.words.slice(1)]}),/cleared/);
  assert.throws(()=>advance({...later,words:later.words.slice(0,1)}),/unknown/);
  assert.throws(()=>advance({...later,words:later.words.slice(1)}),/unknown/);
  assert.throws(()=>advance({...later,words:later.words.slice(0,2)},nextContext,pinFor(encode(later))),/pin/);
});
test('same height, stale block, reused block hash and changed sender cannot advance',()=>{
  for(const b of [block,{...block,hash:nextBlock.hash},{number:4999,hash:nextBlock.hash},
    {...nextBlock,hash:block.hash}]){
    assert.throws(()=>advance({...later,block:b},{...scope,block:b}),/non-increasing/);
  }
  assert.throws(()=>advance({...later,senderId:102},{...nextContext,senderId:102}),/changed scope/);
});

// The evidence fixture uses exactly the receiver's two-post PQ route. Bind
// exact canonical request bytes, not merely the JSON-decoded meaning. This
// is local evidence encoding v2, not a new CAW wire protocol.
function validateReceiptRequest(body,entries){
  if(!Buffer.isBuffer(body)||body.length<1||body.length>16384)throw Error('receipt body bounds');
  let request;
  try{request=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body));}
  catch{throw Error('receipt request JSON or UTF-8');}
  if(!exact(request,['entries','expires','signature'])||!Array.isArray(request.entries)||
     request.entries.length!==2||entries.length!==2||JSON.stringify(request.entries)!==JSON.stringify(entries))
    throw Error('receipt action mismatch');
  if(!Number.isSafeInteger(request.expires)||request.expires<0)throw Error('receipt request expiry shape');
  const signature=request.signature;
  // ML-DSA-65 signatures are exactly 3309 bytes (FIPS 204).
  // This shape check never substitutes for the receiver's cryptographic replay.
  if(typeof signature!=='string'||signature.length!==4412||!/^[A-Za-z0-9_-]+$/.test(signature))
    throw Error('receipt request signature encoding');
  const decoded=Buffer.from(signature,'base64url');
  if(decoded.length!==3309||decoded.toString('base64url')!==signature)
    throw Error('receipt request signature encoding');
  if(!encode({entries,expires:request.expires,signature}).equals(body))
    throw Error('receipt request noncanonical bytes');
  return request;
}

// Conjunction of an exact local receipt and two caller-pinned observations.
// A changed bit is evidence of usage only, never evidence of who used it or
// that the local receipt caused a chain transition.
import {readAcceptedStream} from '../humbabacaw-pq-sqlite-receiver.mjs';
async function corroborateUsage(receiver,priorPin,trustedReceipt,oldBytes,oldContext,oldPin,
  newBytes,newContext,newPin,seq,actions,body){
  const old=importSnapshot(oldBytes,oldContext,oldPin);
  const next=advanceSnapshot(oldBytes,oldContext,oldPin,newBytes,newContext,newPin);
  if(!exact(trustedReceipt,['checkpoint','verifiedHeadCheckpoint','priorObservation'])||trustedReceipt.priorObservation!==old.pin)
    throw Error('receipt observation binding');
  const receiptPin=trustedReceipt.checkpoint,headPin=trustedReceipt.verifiedHeadCheckpoint;
  const validCheckpoint=v=>exact(v,['count','digest'])&&Number.isSafeInteger(v.count)&&v.count>=0&&hex64(v.digest);
  if(!validCheckpoint(receiptPin)||!validCheckpoint(headPin)||headPin.count<receiptPin.count)
    throw Error('invalid independently retained checkpoints');
  const entries=project(old,seq,actions);
  validateReceiptRequest(body,entries);
  const receipt=await readAcceptedStream(receiver,priorPin,[body]);
  if(!receipt||receipt.checkpoint.count!==receiptPin.count||receipt.checkpoint.digest!==receiptPin.digest)
    throw Error('exact local receipt unavailable');
  if(receipt.verifiedHeadCheckpoint.count!==headPin.count||receipt.verifiedHeadCheckpoint.digest!==headPin.digest)
    throw Error('exact verified head unavailable');
  for(const a of actions)if(!next.used(a.cawonce))throw Error('usage not observed');
  return Object.freeze({receiptCheckpoint:receipt.checkpoint,verifiedHeadCheckpoint:receipt.verifiedHeadCheckpoint,priorObservation:old.pin,
    laterObservation:next.pin,cawonces:Object.freeze(actions.map(a=>a.cawonce)),
    attribution:'unproven',finality:'unproven'});
}
async function receiptFixture(t,extend=false){
  const dir=mkdtempSync(join(tmpdir(),'caw-observation-receipt-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),old=open(),keys=makeKeys(pq),now=1800000000000,expires=now+60000;
  const domain='offline-caw-bitmap:'+old.pin,genesis={domain,account:'101',initialKey:spki(keys.publicKey)};
  const lab=new Lab(domain,'101',keys.publicKey),priorPin=makeCheckpoint({genesis,records:[]});
  initializeReceiver(receiver,{genesis,records:[]},priorPin);
  const actions=[action(255),action(256)],entries=project(old,0,actions);
  const signature=signBytes(keys.privateKey,lab.batchBytes(entries,expires));
  const body=encode({entries,expires,signature:wireSignature(signature)});
  const accepted=await acceptStream(receiver,priorPin,[body],now);
  const previousBytes=readFileSync(receiver);
  let head=accepted.checkpoint;
  if(extend){
    lab.postBatch({entries,expires,signature},now);
    const entries2=[{nonce:2,text:'synthetic next'},{nonce:3,text:'synthetic followup'}];
    const body2=encode({entries:entries2,expires,signature:wireSignature(signBytes(keys.privateKey,lab.batchBytes(entries2,expires)))});
    head=(await acceptStream(receiver,accepted.checkpoint,[body2],now+1)).checkpoint;
  }
  const args=[receiver,priorPin,{checkpoint:accepted.checkpoint,verifiedHeadCheckpoint:head,priorObservation:old.pin},encode(snapshot),expected,old.pin,
    encode(later),nextContext,pinFor(encode(later)),0,actions,body];
  return {receiver,args,accepted,body,actions,priorPin,head,previousBytes};
}
test('exact local receipt and later used bits remain separate, independently pinned evidence',opts,async t=>{
  const f=await receiptFixture(t),before=readFileSync(f.receiver);
  const result=await corroborateUsage(...f.args);
  assert.deepEqual(result,{receiptCheckpoint:f.accepted.checkpoint,verifiedHeadCheckpoint:f.head,priorObservation:open().pin,
    laterObservation:advance().pin,cawonces:[255,256],attribution:'unproven',finality:'unproven'});
  assert.deepEqual(await corroborateUsage(...f.args),result);
  assert.deepEqual(readFileSync(f.receiver),before);
});
test('receipt alone, partial usage, changed action and wrong receipt pin cannot corroborate usage',opts,async t=>{
  const f=await receiptFixture(t),before=readFileSync(f.receiver);
  const attempt=(i,v)=>{const args=f.args.slice();args[i]=v;return corroborateUsage(...args);};
  const partial={...later,words:[later.words[0],{index:1,bits:wordHex(0n)},later.words[2]]};
  const args=f.args.slice();args[6]=encode(partial);args[8]=pinFor(args[6]);
  await assert.rejects(corroborateUsage(...args),/usage not observed/);
  await assert.rejects(attempt(8,pinFor(encode(snapshot))),/pin/);
  await assert.rejects(attempt(2,{...f.args[2],checkpoint:f.priorPin}),/receipt unavailable/);
  const other={...snapshot,words:[{index:0,bits:wordHex(0n)},snapshot.words[1]]};
  const swapped=f.args.slice();swapped[3]=encode(other);swapped[5]=pinFor(swapped[3]);
  await assert.rejects(corroborateUsage(...swapped),/observation binding/);
  await assert.rejects(attempt(10,[action(254),action(255)]),/action mismatch/);
  const wrong=JSON.parse(f.body.toString());wrong.signature=wrong.signature.slice(0,-1)+'!';
  await assert.rejects(attempt(11,encode(wrong)),/receipt request signature encoding/);
  assert.deepEqual(readFileSync(f.receiver),before);
});

// Persisted evidence is a bounded canonical description, not a signed proof.
// Replay against independently retained inputs and live read-only local receipt.
import {writeFileSync,openSync,closeSync,fstatSync,readSync,constants,symlinkSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const evidencePin=bytes=>hash(Buffer.concat([Buffer.from('caw-usage-evidence-v2\0'),bytes]));
async function encodeEvidence(args){
  const result=await corroborateUsage(...args);
  const [,priorPin,, ,oldContext,, ,newContext,,sequence,,body]=args;
  const context=c=>({chainId:c.chainId,contract:c.contract,senderId:c.senderId,networkId:c.networkId,
    block:{number:c.block.number,hash:c.block.hash}});
  const checkpoint=c=>({count:c.count,digest:c.digest});
  return encode({version:2,priorContext:context(oldContext),laterContext:context(newContext),
    priorCheckpoint:checkpoint(priorPin),receiptCheckpoint:checkpoint(result.receiptCheckpoint),
    verifiedHeadCheckpoint:checkpoint(result.verifiedHeadCheckpoint),
    priorObservation:result.priorObservation,laterObservation:result.laterObservation,
    sequence,requestDigest:hash(body),cawonces:[...result.cawonces],
    attribution:'unproven',finality:'unproven'});
}
async function replayEvidence(bytes,independentPin,args){
  if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>4096||!hex64(independentPin)||
    evidencePin(bytes)!==independentPin)throw Error('evidence bytes or pin');
  const expectedBytes=await encodeEvidence(args);
  if(!expectedBytes.equals(bytes))throw Error('evidence differs from verified inputs');
  return Object.freeze({pin:independentPin,evidence:JSON.parse(bytes.toString('utf8'))});
}
// Read at most cap+1 bytes, including regular files that grow after fstat.
function readBoundedFd(fd,cap){
  const target=Buffer.alloc(cap+1);let used=0;
  while(used<target.length){
    const n=readSync(fd,target,used,target.length-used,null);
    if(n===0)break;
    used+=n;
  }
  if(used===0||used>cap)throw Error('fixture input bounds');
  return target.subarray(0,used);
}
function readBoundedEvidenceFile(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size<1||stat.size>4096)throw Error('evidence file bounds or type');
    return readBoundedFd(fd,4096);
  }finally{closeSync(fd);}
}
// Child stdin is a pipe, not a regular file. Async streaming waits for
// delayed fragments without treating EAGAIN as EOF; retain at most cap bytes.
async function readBoundedInput(stream,cap){
  const target=Buffer.alloc(cap);let used=0;
  for await(const chunk of stream){
    if(!Buffer.isBuffer(chunk)||chunk.length>cap-used)throw Error('fixture input bounds');
    chunk.copy(target,used);used+=chunk.length;
  }
  if(!used)throw Error('fixture input bounds');
  return target.subarray(0,used);
}
function parseChildEnvelope(input){
  if(!Buffer.isBuffer(input)||input.length<1||input.length>65536)throw Error('fixture input bounds');
  const v=JSON.parse(input.toString('utf8'));
  const pathOK=s=>typeof s==='string'&&s.length>0&&s.length<=4096&&!s.includes('\0');
  const checkpoint=c=>exact(c,['count','digest'])&&Number.isSafeInteger(c.count)&&c.count>=0&&hex64(c.digest);
  const context=c=>exact(c,['chainId','contract','senderId','networkId','block'])&&
    Number.isSafeInteger(c.chainId)&&c.chainId>0&&typeof c.contract==='string'&&/^0x[0-9a-f]{40}$/.test(c.contract)&&
    uint32(c.senderId)&&uint32(c.networkId)&&exact(c.block,['number','hash'])&&
    Number.isSafeInteger(c.block.number)&&c.block.number>=0&&typeof c.block.hash==='string'&&/^0x[0-9a-f]{64}$/.test(c.block.hash);
  if(!exact(v,['path','pin','args'])||!pathOK(v.path)||!hex64(v.pin)||!Array.isArray(v.args)||v.args.length!==12)
    throw Error('fixture envelope shape');
  const a=v.args,r=a[2];
  if(!pathOK(a[0])||!checkpoint(a[1])||!exact(r,['checkpoint','verifiedHeadCheckpoint','priorObservation'])||
    !checkpoint(r.checkpoint)||!checkpoint(r.verifiedHeadCheckpoint)||!hex64(r.priorObservation)||
    !context(a[4])||!hex64(a[5])||!context(a[7])||!hex64(a[8])||
    !Number.isSafeInteger(a[9])||a[9]<0||!Array.isArray(a[10])||a[10].length<1||a[10].length>16)
    throw Error('fixture argument shape');
  for(const [i,cap] of [[3,8192],[6,8192],[11,16384]]){
    const s=a[i];
    if(typeof s!=='string'||s.length<1||s.length>Math.ceil(cap*4/3)||!/^[A-Za-z0-9_-]+$/.test(s))
      throw Error('fixture base64url bounds');
    const b=Buffer.from(s,'base64url');
    if(b.length<1||b.length>cap||b.toString('base64url')!==s)throw Error('fixture base64url encoding');
  }
  for(const x of a[10]){
    if(!exact(x,['actionType','senderId','receiverId','receiverCawonce','networkId','cawonce','recipients','amounts','text'])||
      x.actionType!==0||x.senderId!==scope.senderId||x.networkId!==scope.networkId||x.receiverId!==0||x.receiverCawonce!==0||
      !uint32(x.cawonce)||!Array.isArray(x.recipients)||x.recipients.length||!Array.isArray(x.amounts)||x.amounts.length||
      typeof x.text!=='string'||x.text.length<2||x.text.length>840||!/^(?:[0-9a-f]{2})+$/.test(x.text))
      throw Error('fixture action shape');
  }
  // Reject duplicate JSON keys, alternate escaping, trailing whitespace and
  // invalid UTF-8; the parent uses the same compact JSON encoding.
  if(!encode(v).equals(input))throw Error('fixture noncanonical envelope');
  for(const i of [3,6,11])a[i]=Buffer.from(a[i],'base64url');
  a[10]=a[10].map(x=>({...x,text:Buffer.from(x.text,'hex')}));
  return v;
}
const evidenceChild=process.argv[2]==='--replay-caw-evidence-fixture';
// A fixture child is not a node:test IPC worker; keep its output textual.
const {NODE_TEST_CONTEXT:unusedTestContext,...fixtureChildEnv}=process.env;
if(evidenceChild){
  const {path,pin,args}=parseChildEnvelope(await readBoundedInput(process.stdin,65536));
  console.log('CAW_EVIDENCE '+JSON.stringify(await replayEvidence(readBoundedEvidenceFile(path),pin,args)));
}
test('persisted evidence replays in a fresh Node process without changing receiver or evidence',
  {...opts,skip:evidenceChild||opts.skip},async t=>{
  const f=await receiptFixture(t,true),bytes=await encodeEvidence(f.args),pin=evidencePin(bytes);
  const path=join(f.receiver,'..','evidence.json');writeFileSync(path,bytes,{flag:'wx'});
  const before=readFileSync(f.receiver),args=f.args.slice();
  for(const i of [3,6,11])args[i]=args[i].toString('base64url');
  args[10]=args[10].map(a=>({...a,text:a.text.toString('hex')}));
  const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--replay-caw-evidence-fixture'],
    {input:JSON.stringify({path,pin,args}),encoding:'utf8',timeout:30000,maxBuffer:1<<20,env:fixtureChildEnv});
  assert.equal(child.status,0,child.stderr+child.stdout);
  const line=child.stdout.split('\n').find(s=>s.startsWith('CAW_EVIDENCE '));assert.ok(line);
  assert.deepEqual(JSON.parse(line.slice(13)),await replayEvidence(bytes,pin,f.args));
  assert.deepEqual(readFileSync(path),bytes);assert.deepEqual(readFileSync(f.receiver),before);
});
test('evidence replay rejects stale pins, fabricated claims and noncanonical encodings even if repinned',opts,async t=>{
  const f=await receiptFixture(t),bytes=await encodeEvidence(f.args),pin=evidencePin(bytes),v=JSON.parse(bytes);
  const before=readFileSync(f.receiver);
  for(const change of [{finality:'proved'},{attribution:'proved'},{sequence:1},
    {priorCheckpoint:v.receiptCheckpoint},{laterObservation:v.priorObservation},{cawonces:[255]},
    {verifiedHeadCheckpoint:v.priorCheckpoint},{requestDigest:'0'.repeat(64)},{laterContext:{...v.laterContext,senderId:102}}]){
    const altered=encode({...v,...change});
    await assert.rejects(replayEvidence(altered,pin,f.args),/pin/);
    await assert.rejects(replayEvidence(altered,evidencePin(altered),f.args),/differs/);
  }
  const extra=Buffer.from(bytes.toString().replace('{','{"version":2,'));
  await assert.rejects(replayEvidence(extra,evidencePin(extra),f.args),/differs/);
  await assert.rejects(replayEvidence(Buffer.alloc(4097),evidencePin(Buffer.alloc(4097)),f.args),/bounds|bytes/);
  const wrong=f.args.slice();wrong[2]={...wrong[2],checkpoint:f.priorPin};
  await assert.rejects(replayEvidence(bytes,pin,wrong),/receipt unavailable/);
  assert.deepEqual(readFileSync(f.receiver),before);
});

test('historical receipt cannot replace the separately retained exact verified head',opts,async t=>{
  const f=await receiptFixture(t,true),before=readFileSync(f.receiver);
  assert.notDeepEqual(f.head,f.accepted.checkpoint);
  const result=await corroborateUsage(...f.args);
  assert.deepEqual(result.receiptCheckpoint,f.accepted.checkpoint);
  assert.deepEqual(result.verifiedHeadCheckpoint,f.head);
  const bytes=await encodeEvidence(f.args),pin=evidencePin(bytes);
  const altered=encode({...JSON.parse(bytes),verifiedHeadCheckpoint:f.accepted.checkpoint});
  await assert.rejects(replayEvidence(altered,evidencePin(altered),f.args),/differs/);
  const wrong=f.args.slice();wrong[2]={...wrong[2],verifiedHeadCheckpoint:f.accepted.checkpoint};
  await assert.rejects(replayEvidence(bytes,pin,wrong),/exact verified head/);
  const rollback=join(f.receiver,'..','rollback.sqlite');writeFileSync(rollback,f.previousBytes);
  const rolled=f.args.slice();rolled[0]=rollback;
  await assert.rejects(replayEvidence(bytes,pin,rolled),/exact verified head/);
  assert.deepEqual(readFileSync(f.receiver),before);
  assert.deepEqual(readFileSync(rollback),f.previousBytes);
});
test('bounded evidence reader refuses oversized inputs and symlinks without consuming their contents',opts,t=>{
  const dir=mkdtempSync(join(tmpdir(),'caw-evidence-bounds-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const exactPath=join(dir,'exact'),large=join(dir,'large'),link=join(dir,'link');
  writeFileSync(exactPath,Buffer.alloc(4096,65));writeFileSync(large,Buffer.alloc(4097,65));
  symlinkSync(exactPath,link);
  assert.equal(readBoundedEvidenceFile(exactPath).length,4096);
  assert.throws(()=>readBoundedEvidenceFile(large),/bounds/);
  assert.throws(()=>readBoundedEvidenceFile(dir),/type/);
  assert.throws(()=>readBoundedEvidenceFile(link));
  const fd=openSync(large,constants.O_RDONLY);
  try{assert.throws(()=>readBoundedFd(fd,4096),/bounds/);}finally{closeSync(fd);}
  assert.equal(readFileSync(large).length,4097);
  const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--replay-caw-evidence-fixture'],
    {input:Buffer.alloc(65537,65),encoding:'utf8',timeout:30000,maxBuffer:1<<20,env:fixtureChildEnv});
  assert.notEqual(child.status,0);assert.match(child.stderr+child.stdout,/fixture input bounds/);
});


test('child rejects malformed or noncanonical envelope before opening fixture files',{...opts,skip:evidenceChild||opts.skip},async t=>{
  const f=await receiptFixture(t),args=f.args.slice(),before=readFileSync(f.receiver);
  for(const i of [3,6,11])args[i]=args[i].toString('base64url');
  args[10]=args[10].map(x=>({...x,text:x.text.toString('hex')}));
  const v={path:join(f.receiver,'..','intentionally-missing.json'),pin:'a'.repeat(64),args};
  const valid=encode(v);assert.equal(parseChildEnvelope(valid).args[10][0].text.toString('hex'),args[10][0].text);
  const mutate=(i,value)=>encode({...v,args:args.map((x,j)=>i===j?value:x)});
  for(const input of [encode({...v,extra:true}),encode({...v,args:[]}),mutate(3,'A'),
    mutate(3,'a'.repeat(10924)),mutate(6,'AA='),mutate(11,'+'),
    mutate(10,[{...args[10][0],text:'a'}]),mutate(10,Array(17).fill(args[10][0])),
    mutate(2,{...args[2],checkpoint:{count:-1,digest:'a'.repeat(64)}}),
    Buffer.from(valid.toString().replace('{"path":','{"pin":"'+v.pin+'","path":')),
    Buffer.concat([valid,Buffer.from(' ')])]){
    assert.throws(()=>parseChildEnvelope(input),/fixture/);
  }
  const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--replay-caw-evidence-fixture'],
    {input:mutate(3,'A'),encoding:'utf8',timeout:30000,maxBuffer:1<<20,env:fixtureChildEnv});
  assert.notEqual(child.status,0);assert.match(child.stderr+child.stdout,/fixture base64url encoding/);
  assert.doesNotMatch(child.stderr+child.stdout,/ENOENT/);assert.deepEqual(readFileSync(f.receiver),before);
});
test('fresh child waits for delayed stdin fragments and rejects cap-plus-one across fragments',{...opts,skip:evidenceChild||opts.skip},async t=>{
  const f=await receiptFixture(t),bytes=await encodeEvidence(f.args),pin=evidencePin(bytes);
  const path=join(f.receiver,'..','evidence.json');writeFileSync(path,bytes,{flag:'wx'});
  const before=readFileSync(f.receiver),args=f.args.slice();
  for(const i of [3,6,11])args[i]=args[i].toString('base64url');
  args[10]=args[10].map(x=>({...x,text:x.text.toString('hex')}));
  function fragmented(parts){
    return new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--replay-caw-evidence-fixture'],
        {stdio:['pipe','pipe','pipe'],env:fixtureChildEnv});
      let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
      child.on('error',reject);child.stdin.on('error',reject);
      const timeout=setTimeout(()=>{child.kill();reject(Error('fixture child timeout'));},30000);
      child.on('close',status=>{clearTimeout(timeout);resolve({status,stdout,stderr});});
      child.stdin.write(parts[0],()=>setTimeout(()=>child.stdin.end(parts[1]),100));
    });
  }
  const input=encode({path,pin,args}),split=Math.floor(input.length/2);
  const good=await fragmented([input.subarray(0,split),input.subarray(split)]);
  assert.equal(good.status,0,good.stderr+good.stdout);
  const line=good.stdout.split('\n').find(s=>s.startsWith('CAW_EVIDENCE '));assert.ok(line);
  assert.deepEqual(JSON.parse(line.slice(13)),await replayEvidence(bytes,pin,f.args));
  const bad=await fragmented([Buffer.alloc(65536,65),Buffer.from('A')]);
  assert.notEqual(bad.status,0);assert.match(bad.stderr+bad.stdout,/fixture input bounds/);
  assert.deepEqual(readFileSync(path),bytes);assert.deepEqual(readFileSync(f.receiver),before);
});

test('receipt request rejects semantically equivalent noncanonical and malformed bytes before storage access',opts,async t=>{
  const f=await receiptFixture(t),before=readFileSync(f.receiver),req=JSON.parse(f.body);
  const missing=join(f.receiver,'..','intentionally-missing.sqlite');
  const attempt=body=>{const args=f.args.slice();args[0]=missing;args[11]=body;return corroborateUsage(...args);};
  const variants=[
    [Buffer.concat([f.body,Buffer.from(' ')]),/noncanonical/],
    [encode({expires:req.expires,entries:req.entries,signature:req.signature}),/noncanonical/],
    [Buffer.from(f.body.toString().replace('{"entries":','{"expires":0,"entries":')),/noncanonical/],
    [Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),f.body]),/JSON or UTF-8/],
    [Buffer.concat([f.body.subarray(0,1),Buffer.from([0xff]),f.body.subarray(1)]),/JSON or UTF-8/],
    [encode({...req,expires:-1}),/expiry shape/],
    [encode({...req,expires:1.5}),/expiry shape/],
    [encode({...req,expires:'1800000060000'}),/expiry shape/],
    [encode({...req,signature:req.signature+'='}),/signature encoding/],
    [encode({...req,signature:req.signature.slice(0,-4)}),/signature encoding/],
    [encode({...req,signature:{scheme:'ml-dsa-65',bytes:req.signature}}),/signature encoding/]
  ];
  for(const [body,pattern] of variants)await assert.rejects(attempt(body),pattern);
  assert.deepEqual(readFileSync(f.receiver),before);
  assert.deepEqual(validateReceiptRequest(f.body,project(open(),0,f.actions)),req);
});
test('canonical expiry substitution and equally sized wrong signature cannot manufacture a read-only receipt',opts,async t=>{
  const f=await receiptFixture(t,true),before=readFileSync(f.receiver),req=JSON.parse(f.body);
  const attempt=body=>{const args=f.args.slice();args[11]=encode(body);return corroborateUsage(...args);};
  await assert.rejects(attempt({...req,expires:req.expires+1}),/receipt unavailable/);
  const wrong=Buffer.from(req.signature,'base64url');wrong[0]^=1;
  await assert.rejects(attempt({...req,signature:wireSignature(wrong)}),/receipt unavailable/);
  // Historical readback does not grant a new signature or check against a
  // fresh clock. Re-acceptance after expiry is separately refused.
  await assert.rejects(acceptStream(f.receiver,f.head,[f.body],req.expires+1),/expiry|sequence/);
  assert.deepEqual(readFileSync(f.receiver),before);
  const result=await corroborateUsage(...f.args);
  assert.deepEqual(result.receiptCheckpoint,f.accepted.checkpoint);
  assert.deepEqual(result.verifiedHeadCheckpoint,f.head);
});
