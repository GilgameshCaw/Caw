// Offline CAW #570 research: distinguish CAW cawonce from the lab ledger
// sequence, using the public contract bitmap and documented compressed bytes.
// Source: GilgameshCaw/Caw master, CawActions.sol blob
// d85f0a3b8d374899c6e293bada5548a2b9e4e6fe, lines 829, 1297-1300,
// 1954-1982; smltxt/README.md blob 453a64dcd7eeeef739ba5de71aa9c17980ae0845.
// Not a CAW validator, complete codec, consensus mechanism, or migration ABI.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hasKeccak,postCommitment} from './humbabacaw-pq-wire.mjs';
import {Lab,legacy,pq,makeKeys,spki,signBytes,wireSignature,makeCheckpoint} from '../humbabacaw-pq-batch.mjs';
import {initializeReceiver,inspectReceiver,acceptStream} from '../humbabacaw-pq-sqlite-receiver.mjs';
import {initializeCallerPin,readReceiptWithCallerPin} from '../humbabacaw-pq-caller-pin.mjs';

const max=0xffffffff, full=(1n<<256n)-1n;
const uint32=n=>Number.isInteger(n)&&n>=0&&n<=max;
const bit=n=>1n<<BigInt(n&255);
const word=n=>Math.floor(n/256);
const scope={chainId:84532,contract:'0x0000000000000000000000000000000000000123',senderId:101,networkId:3};
const compressed='bdd5f39c115c'; // smltxt README known-answer "hello world".
const action=n=>({actionType:0,senderId:101,receiverId:0,receiverCawonce:0,networkId:3,cawonce:n,recipients:[],amounts:[],text:Buffer.from(compressed,'hex')});
const bitmap=()=>({words:new Map(),current:new Map()});
const key=(sender,n)=>sender+':'+word(n);
function isUsed(state,sender,n){
  if(!uint32(sender)||!uint32(n))throw Error('outside uint32');
  return ((state.words.get(key(sender,n))??0n)&bit(n))!==0n;
}
function consume(state,sender,n){
  if(isUsed(state,sender,n))throw Error('used CAW nonce');
  const k=key(sender,n),value=(state.words.get(k)??0n)|bit(n);
  state.words.set(k,value);
  if(value===full)state.current.set(sender,word(n)+1);
}
function nextSlot(state,sender){
  const w=state.current.get(sender)??0,used=state.words.get(sender+':'+w)??0n;
  let slot=0;while(slot<256&&(used&(1n<<BigInt(slot))))slot++;
  return w*256+slot;
}
function project(context,sequence,actions,state){
  if(!Number.isSafeInteger(sequence)||sequence<0||!Array.isArray(actions)||
     actions.length<1||actions.length>16||!Number.isSafeInteger(sequence+actions.length))
    throw Error('invalid lab sequence or group');
  // Validate the whole group before mutating anything. The actual source
  // enforces contiguous cawonces *within a signed group*, not global equality
  // to an unrelated migration journal counter. Keep the chain bitmap read-only.
  return actions.map((a,i)=>{
    if(a.actionType!==0||a.senderId!==context.senderId||a.networkId!==context.networkId||
       a.receiverId!==0||a.receiverCawonce!==0||!uint32(a.cawonce)||
       !Array.isArray(a.recipients)||a.recipients.length||
       !Array.isArray(a.amounts)||a.amounts.length||
       !Buffer.isBuffer(a.text)||a.text.length===0||a.text.length>420)
      throw Error('outside bounded zero-tip POST subset');
    if(i&&a.cawonce!==actions[0].cawonce+i)throw Error('noncontiguous CAW group');
    if(isUsed(state,a.senderId,a.cawonce))throw Error('used CAW nonce');
    return {nonce:sequence+i,text:postCommitment(context,a)};
  });
}
const opts={skip:!hasKeccak&&'requires OpenSSL keccak-256 support'};
test('CAW nonce bitmap accepts unused non-next slots, isolates sender, crosses word boundary',()=>{
  const s=bitmap();consume(s,101,2);consume(s,101,255);
  assert.equal(nextSlot(s,101),0);assert.equal(isUsed(s,101,255),true);
  assert.equal(isUsed(s,102,255),false);assert.throws(()=>consume(s,101,255),/used/);
  for(let n=0;n<255;n++)if(n!==2)consume(s,101,n);
  assert.equal(nextSlot(s,101),256);
  consume(s,101,257);assert.equal(nextSlot(s,101),256);
  consume(s,101,256);assert.equal(nextSlot(s,101),258);
  consume(s,102,255);assert.equal(nextSlot(s,102),0);
  assert.throws(()=>consume(s,101,2**32),/uint32/);
});
test('documented compressed bytes are signed unchanged, with independent lab sequence',opts,()=>{
  const s=bitmap();const a=[action(256),action(257)];
  const e=project(scope,2,a,s);
  assert.deepEqual(e.map(x=>x.nonce),[2,3]);
  assert.notEqual(e[0].text,e[1].text);
  assert.notEqual(e[0].text,postCommitment(scope,{...a[0],text:Buffer.from('hello world')}));
  // Fixed Keccak digest answers from the independent Python wire oracle.
  assert.deepEqual(e.map(x=>x.text),[
    '52abdc0250ac10da97d7c8c6429aee8f89372715b9767a03839e980df28a3be6',
    'e181b619ab52ea9bc468355a90349438a1720bf25867b8cf481ab9c6251d5883'
  ].map(h=>'caw-eip712-digest:'+h));
  assert.equal(s.words.size,0);
});
test('reject used, noncontiguous, mixed sender, overflow and over-limit text without mutation',opts,()=>{
  const s=bitmap();consume(s,101,257);const before=[...s.words];
  for(const group of [[action(256),action(257)],[action(256),action(258)],
    [action(256),{...action(257),senderId:102}],
    [action(max),action(max+1)], [{...action(256),text:Buffer.alloc(421)}]])
    assert.throws(()=>project(scope,2,group,s));
  assert.deepEqual([...s.words],before);
  // The contract's size check is a byte limit; this only checks length, not
  // whether these arbitrary bytes are valid smltxt encoding.
  assert.equal(project(scope,2,[{...action(256),text:Buffer.alloc(420)}],s).length,1);
});
test('rotation consumes a lab sequence only; exact compressed CAW commitments persist',opts,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'cawonce-pq-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),caller=join(dir,'caller.sqlite');
  const old=makeKeys(legacy),newKey=makeKeys(pq),now=1800000000000,expires=now+60000;
  const genesis={domain:'synthetic-cawonce-v1',account:'101',initialKey:spki(old.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,old.publicKey),s=bitmap();
  const first=project(scope,0,[action(42)],s)[0].text;
  const signature=signBytes(old.privateKey,lab.postBytes(first,expires));
  lab.post({text:first,expires,signature},now);consume(s,101,42);
  const rb=lab.rotationBytes(newKey.publicKey,expires),authorization=signBytes(old.privateKey,rb),proof=signBytes(newKey.privateKey,rb);
  lab.rotate({newPublicKey:newKey.publicKey,expires,authorization,proof},now+1);
  assert.equal(lab.snapshot().nonce,2);assert.equal(nextSlot(s,101),0);
  assert.equal(isUsed(s,101,43),false);
  const ledger={genesis,records:[{kind:'post',text:first,expires,acceptedAt:now,signature:wireSignature(signature)},
    {kind:'rotate',newKey:spki(newKey.publicKey),expires,acceptedAt:now+1,authorization:wireSignature(authorization),proof:wireSignature(proof)}]};
  const pin=makeCheckpoint(ledger);initializeReceiver(receiver,ledger,pin);initializeCallerPin(caller,pin);
  const entries=project(scope,2,[action(256),action(257)],s);
  const sig=wireSignature(signBytes(newKey.privateKey,lab.batchBytes(entries,expires)));
  const bytes=Buffer.from(JSON.stringify({entries,expires,signature:sig}));
  const wrong=project(scope,2,[action(258),action(259)],s);
  const changed=Buffer.from(JSON.stringify({entries:wrong,expires,signature:sig}));
  const before=readFileSync(receiver);await assert.rejects(acceptStream(receiver,pin,[changed],now+2),/signature/);
  assert.deepEqual(readFileSync(receiver),before);
  await acceptStream(receiver,pin,[bytes],now+2);
  const inspected=inspectReceiver(receiver,pin);
  assert.deepEqual(inspected.state.posts,[first,...entries.map(x=>x.text)]);
  assert.equal(inspected.state.nonce,4);assert.equal(inspected.state.epoch,1);
  assert.equal(await readReceiptWithCallerPin(receiver,caller,[changed]),null);
  const receipt=await readReceiptWithCallerPin(receiver,caller,[bytes]);
  assert.deepEqual(receipt.callerPin,inspected.checkpoint);
  assert.deepEqual(await readReceiptWithCallerPin(receiver,caller,[bytes]),receipt);
  // CAW acceptance here is not on-chain; this fixture does not update a live bitmap.
  assert.equal(isUsed(s,101,256),false);
});
