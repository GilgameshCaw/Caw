// Offline CAW #570 compatibility fixture: published ActionData digest in a
// local PQ batch/receipt. This is NOT a deployed CAW action or API format.
// Only an intentionally narrow, zero-tip synthetic POST subset is accepted.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hasKeccak,postCommitment} from './humbabacaw-pq-wire.mjs';
import {Lab,legacy,pq,makeKeys,spki,signBytes,wireSignature,makeCheckpoint} from '../humbabacaw-pq-batch.mjs';
import {initializeReceiver,inspectReceiver,acceptStream} from '../humbabacaw-pq-sqlite-receiver.mjs';
import {initializeCallerPin,readCallerPin,readReceiptWithCallerPin} from '../humbabacaw-pq-caller-pin.mjs';

const shape=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uint32=n=>Number.isInteger(n)&&n>=0&&n<=0xffffffff;
// App-specific synthetic context; never infer an account from untrusted action bytes.
const identity=Object.freeze({chainId:84532,contract:'0x0000000000000000000000000000000000000123',senderId:101,networkId:3});
function project(context, actions){
  if(!shape(context,['chainId','contract','senderId','networkId'])||
    !Number.isSafeInteger(context.chainId)||context.chainId<=0||
    typeof context.contract!=='string'||!/^0x[0-9a-f]{40}$/.test(context.contract)||
    !uint32(context.senderId)||!uint32(context.networkId)) throw Error('invalid trusted context');
  if(!Array.isArray(actions)||actions.length!==2) throw Error('fixture requires two posts');
  const entries=Array.from(actions,(a,i)=>{
    if(!shape(a,['actionType','senderId','receiverId','receiverCawonce','networkId','cawonce','recipients','amounts','textHex'])||
      a.actionType!==0||a.senderId!==context.senderId||a.networkId!==context.networkId||
      a.receiverId!==0||a.receiverCawonce!==0||!uint32(a.cawonce)||
      !Array.isArray(a.recipients)||a.recipients.length!==0||!Array.isArray(a.amounts)||a.amounts.length!==0||
      typeof a.textHex!=='string'||a.textHex.length<2||a.textHex.length>8192||! /^(?:[0-9a-f]{2})+$/.test(a.textHex))
      throw Error('outside synthetic zero-tip POST subset');
    if(i&&a.cawonce!==actions[0].cawonce+1)throw Error('noncontiguous CAW nonce');
    // The lab sequence is deliberately set equal to cawonce for this fixture.
    // Real CAW nonce, compression and account migration need separate validation.
    const {textHex,...fields}=a;
    return {nonce:a.cawonce,text:postCommitment(context,{...fields,text:Buffer.from(textHex,'hex')})};
  });
  return entries;
}
function wire(context, actions, expires, signature) {
  return Buffer.from(JSON.stringify({entries:project(context,actions),expires,signature}));
}
const at=1800000000000,expires=at+60000;
function actions(start){
  return ['621b00','ad0007ff'].map((textHex,i)=>({actionType:0,senderId:101,
    receiverId:0,receiverCawonce:0,networkId:3,cawonce:start+i,recipients:[],amounts:[],textHex}));
}
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'caw-action-receipt-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),caller=join(dir,'caller.sqlite');
  const old=makeKeys(legacy),next=makeKeys(pq),genesis={domain:'synthetic-caw-action-v1',account:'101',initialKey:spki(old.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,old.publicKey),before=project(identity,actions(0))[0].text;
  const sig=signBytes(old.privateKey,lab.postBytes(before,expires));lab.post({text:before,expires,signature:sig},at);
  const rb=lab.rotationBytes(next.publicKey,expires),authorization=signBytes(old.privateKey,rb),proof=signBytes(next.privateKey,rb);
  lab.rotate({newPublicKey:next.publicKey,expires,authorization,proof},at+1);
  const history={genesis,records:[{kind:'post',text:before,expires,acceptedAt:at,signature:wireSignature(sig)},
    {kind:'rotate',newKey:spki(next.publicKey),expires,acceptedAt:at+1,authorization:wireSignature(authorization),proof:wireSignature(proof)}]};
  const pin=makeCheckpoint(history);initializeReceiver(receiver,history,pin);initializeCallerPin(caller,pin);
  const a=actions(2),entries=project(identity,a),signature=wireSignature(signBytes(next.privateKey,lab.batchBytes(entries,expires)));
  const bytes=wire(identity,a,expires,signature);
  return {receiver,caller,pin,a,entries,bytes,signature,before};
}
const env={...process.env};delete env.NODE_TEST_CONTEXT;
const writerURL=new URL('../humbabacaw-pq-sqlite-receiver.mjs',import.meta.url).href;
const readerURL=new URL('../humbabacaw-pq-caller-pin.mjs',import.meta.url).href;
function writeThenExit(f){
  const r=spawnSync(process.execPath,['--input-type=module','-e',`import {acceptStream} from ${JSON.stringify(writerURL)};
    const [db,pin]=process.argv.slice(1);await acceptStream(db,JSON.parse(pin),process.stdin,${at+2});process.exit(73);`,f.receiver,JSON.stringify(f.pin)],{input:f.bytes,env,encoding:'utf8',timeout:10000});
  assert.ifError(r.error);assert.equal(r.status,73,r.stderr);
}
function freshReceipt(f,input){
  const r=spawnSync(process.execPath,['--input-type=module','-e',`import {readReceiptWithCallerPin} from ${JSON.stringify(readerURL)};
    const [db,pin]=process.argv.slice(1);console.log('ACTION_RECEIPT '+JSON.stringify(await readReceiptWithCallerPin(db,pin,process.stdin)));`,f.receiver,f.caller],{input,env,encoding:'utf8',timeout:10000});
  assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
  const lines=r.stdout.split('\n').filter(s=>s.startsWith('ACTION_RECEIPT '));
  assert.equal(lines.length,1);return JSON.parse(lines[0].slice(15));
}
const opts={skip:!hasKeccak && 'requires OpenSSL keccak-256 support'};
test('no-tip POST commitments survive rotation and discarded response in a fresh caller',opts,t=>{
  const f=fixture(t);
  // Fixed expected values from the existing independent Python Keccak oracle.
  assert.deepEqual([f.before,...f.entries.map(e=>e.text)], [
    'aef16cd27ff968640faf905e036734c74f43bcea40c9bb772a9674f429f31379',
    'cf20cf97a51b3ce08b414df3225c95bfcf064bef07fbcf7dfc57ca42f48b314c',
    '73d1e5b643bb66ad1896ae74f17ed6d5cb19b6d5083462661e7135a450065dd8'
  ].map(d=>'caw-eip712-digest:'+d));
  assert.equal(freshReceipt(f,f.bytes),null);assert.deepEqual(readCallerPin(f.caller),f.pin);
  writeThenExit(f);const committed=inspectReceiver(f.receiver,f.pin);
  assert.deepEqual(committed.state.posts,[f.before,...f.entries.map(e=>e.text)]);
  assert.equal(committed.state.nonce,4);assert.equal(committed.state.epoch,1);
  const oldBytes=readFileSync(f.receiver),receipt=freshReceipt(f,f.bytes);
  assert.equal(receipt.receipt.sequence,3);assert.deepEqual(receipt.callerPin,committed.checkpoint);
  assert.deepEqual(freshReceipt(f,f.bytes),receipt);assert.deepEqual(readFileSync(f.receiver),oldBytes);
});
test('scope rejects tips, transfers, extra fields and wrong account or network before receipt access',opts,()=>{
  const a=actions(2);
  for(const bad of [{actionType:1},{senderId:102},{networkId:4},{receiverId:1},{receiverCawonce:1},
    {recipients:[7],amounts:['1']},{amounts:['0']},{textHex:'AA'},{textHex:'a'},{extra:0},{cawonce:2**32}])
    assert.throws(()=>project(identity,[{...a[0],...bad},a[1]]));
  assert.throws(()=>project(identity,[a[1],a[0]]),/noncontiguous/);
});
test('different ActionData bytes, chain or contract never recover the committed receipt',opts,t=>{
  const f=fixture(t);writeThenExit(f);const initial=[readFileSync(f.receiver),readFileSync(f.caller)];
  for(const input of [wire(identity,[{...f.a[0],textHex:'621b01'},f.a[1]],expires,f.signature),
    wire({...identity,chainId:11155111},f.a,expires,f.signature),
    wire({...identity,contract:'0x0000000000000000000000000000000000000456'},f.a,expires,f.signature)]){
    assert.equal(freshReceipt(f,input),null);
    assert.deepEqual([readFileSync(f.receiver),readFileSync(f.caller)],initial);
  }
  assert.ok(freshReceipt(f,f.bytes));
});
test('changed ActionData commitment is rejected as a write before durable acceptance',opts,async t=>{
  const f=fixture(t),before=[readFileSync(f.receiver),readFileSync(f.caller)];
  const changed=wire(identity,[f.a[0],{...f.a[1],textHex:'ad0007fe'}],expires,f.signature);
  await assert.rejects(acceptStream(f.receiver,f.pin,[changed],at+2),/signature/);
  assert.deepEqual([readFileSync(f.receiver),readFileSync(f.caller)],before);
});
