// Offline CAW #570 research: exact packed zero-tip POST group digest.
// Source: contracts/CawActions.sol blob d85f0a3b8d374899c6e293bada5548a2b9e4e6fe,
// lines 199-201, 780-789, 805-837, 1606-1638, 1766-1831.
// Strict local subset, not a complete CAW decoder, consensus validator or ABI.
// No RPC, funds, credentials, contract changes or deployed signatures.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {domainHash,legacyActionDigest,hasKeccak} from './humbabacaw-pq-wire.mjs';
import {Lab,pq,makeKeys,spki,signBytes,wireSignature,makeCheckpoint} from '../humbabacaw-pq-batch.mjs';
import {initializeReceiver,inspectReceiver,acceptStream} from '../humbabacaw-pq-sqlite-receiver.mjs';
import {initializeCallerPin,readReceiptWithCallerPin} from '../humbabacaw-pq-caller-pin.mjs';

const k=b=>createHash('keccak-256').update(b).digest();
const word=n=>Buffer.from(BigInt(n).toString(16).padStart(64,'0'),'hex');
const max=0xffffffff, limit=16, maxText=420;
const scope=Object.freeze({chainId:84532,contract:'0x0000000000000000000000000000000000000123',senderId:101,networkId:3});
const uint32=n=>Number.isInteger(n)&&n>=0&&n<=max;
const type='ActionBatch(uint32 senderId,uint32 firstCawonce,uint32 actionCount,bytes32 actionsHash)';
const aHex='00000000650000000000000000000000030000010000000006bdd5f39c115c';
const bHex='00000000650000000000000000000000030000010100000004ad0007ff';
const packet=Buffer.from(aHex+bHex,'hex');
const opts={skip:!hasKeccak&&'requires OpenSSL keccak-256 support'};

function pack(n,text,sender=101,network=3){
  if(!uint32(n)||!uint32(sender)||!uint32(network)||!Buffer.isBuffer(text)||!text.length||text.length>maxText)
    throw Error('invalid packed POST');
  const b=Buffer.alloc(25+text.length);
  b.writeUInt32BE(sender,1);b.writeUInt32BE(network,13);b.writeUInt32BE(n,17);
  b.writeUInt16BE(text.length,23);text.copy(b,25);
  return b;
}
function project(ctx,bytes,count,sequence){
  if(!ctx||!uint32(ctx.senderId)||!uint32(ctx.networkId)||
     !Number.isSafeInteger(ctx.chainId)||ctx.chainId<=0||
     typeof ctx.contract!=='string'||!/^0x[0-9a-f]{40}$/.test(ctx.contract)||
     !Number.isInteger(count)||count<1||count>limit||
     !Number.isSafeInteger(sequence)||sequence<0||!Number.isSafeInteger(sequence+count)||
     !Buffer.isBuffer(bytes)||bytes.length<count*26||bytes.length>count*(25+maxText))
    throw Error('invalid group bounds or domain');
  const actions=[],hashes=[];let pos=0;
  for(let i=0;i<count;i++){
    if(bytes.length-pos<25)throw Error('short action header');
    const start=pos,senderId=bytes.readUInt32BE(pos+1),networkId=bytes.readUInt32BE(pos+13),
      cawonce=bytes.readUInt32BE(pos+17),tl=bytes.readUInt16BE(pos+23);
    if(bytes[pos]!==0||senderId!==ctx.senderId||networkId!==ctx.networkId||
      bytes.readUInt32BE(pos+5)!==0||bytes.readUInt32BE(pos+9)!==0||
      bytes[pos+21]!==0||bytes[pos+22]!==0)throw Error('outside zero-tip POST scope');
    if(i&&cawonce!==actions[0].cawonce+i)throw Error('noncontiguous cawonce');
    if(tl<1||tl>maxText||pos+25+tl>bytes.length)throw Error('invalid text length');
    pos+=25+tl;
    const text=Buffer.from(bytes.subarray(start+25,pos));
    actions.push({actionType:0,senderId,receiverId:0,receiverCawonce:0,networkId,cawonce,recipients:[],amounts:[],text});
    hashes.push(k(bytes.subarray(start,pos)));
  }
  if(pos!==bytes.length)throw Error('trailing group bytes');
  const actionsHash=k(Buffer.concat(hashes));
  const structHash=k(Buffer.concat([k(Buffer.from(type)),word(ctx.senderId),word(actions[0].cawonce),word(count),actionsHash]));
  const batchDigest=k(Buffer.concat([Buffer.from([0x19,0x01]),domainHash(ctx.chainId,ctx.contract),structHash]));
  // Group of one uses ActionData in current legacy path, not ActionBatch.
  const digest=count===1?legacyActionDigest(ctx,actions[0]):batchDigest;
  // Local scheme deliberately binds each entry to the same exact group plus
  // its individual ActionData digest. Never submit this as a legacy signature.
  const entries=actions.map((a,i)=>({nonce:sequence+i,text:
    'caw-packed-group-v1:'+digest.toString('hex')+':'+legacyActionDigest(ctx,a).toString('hex')}));
  return {digest,actionsHash,structHash,batchDigest,entries,actions};
}

test('packed CAW ActionBatch fixed answers match independent Python Keccak and big-endian struct oracle',opts,()=>{
  assert.equal(pack(256,Buffer.from('bdd5f39c115c','hex')).toString('hex'),aHex);
  assert.equal(pack(257,Buffer.from('ad0007ff','hex')).toString('hex'),bHex);
  const p=project(scope,packet,2,42);
  assert.deepEqual(p.entries.map(e=>e.nonce),[42,43]);
  assert.equal(p.actionsHash.toString('hex'),'db6a3fa953cc41973473d8f95d3e09217f87040542d720a35eff8ccdaf230fc5');
  assert.equal(p.structHash.toString('hex'),'c378c41bfecd6b201b9768e12a56bbefadb56c4b57d0e2bd135f842ccf9cee07');
  assert.equal(p.digest.toString('hex'),'44597b9b94a531b29ad120eeb6fab5a8f9c991dc7fe9dbdab1145abf48959bfa');
  const one=project(scope,Buffer.from(aHex,'hex'),1,42);
  assert.deepEqual(one.digest,legacyActionDigest(scope,one.actions[0]));
  assert.notDeepEqual(one.digest,one.batchDigest);
});
test('packed scope and framing reject all truncations, trailing bytes, mixed group and nonzero recipient count',opts,()=>{
  for(let i=0;i<packet.length;i++)assert.throws(()=>project(scope,packet.subarray(0,i),2,0));
  assert.throws(()=>project(scope,Buffer.concat([packet,Buffer.of(0)]),2,0),/trailing/);
  assert.throws(()=>project(scope,packet,1,0),/trailing/);
  for(const offset of [0,5,9,21,22]){
    const b=Buffer.from(packet);b[offset]=1;assert.throws(()=>project(scope,b,2,0),/scope/);
  }
  const b=Buffer.from(packet);b.writeUInt16BE(421,23);assert.throws(()=>project(scope,b,2,0),/text length/);
  const second=Buffer.from(bHex,'hex');
  for(const wrong of [pack(258,second.subarray(25)),pack(257,second.subarray(25),102),pack(257,second.subarray(25),101,4)])
    assert.throws(()=>project(scope,Buffer.concat([Buffer.from(aHex,'hex'),wrong]),2,0));
  assert.throws(()=>project(scope,Buffer.concat([pack(max,Buffer.of(1)),pack(0,Buffer.of(1))]),2,0),/noncontiguous/);
  assert.equal(project(scope,pack(max,Buffer.alloc(420)),1,0).actions[0].text.length,420);
  assert.throws(()=>project(scope,packet,17,0),/bounds/);
});
test('exact packed group survives local durable acceptance; altered group cannot recover or create receipt',opts,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'caw-packed-group-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),caller=join(dir,'caller.sqlite');
  const keys=makeKeys(pq),genesis={domain:'synthetic-caw-packed-group-v1',account:'101',initialKey:spki(keys.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,keys.publicKey);
  const history={genesis,records:[]},pin=makeCheckpoint(history);
  initializeReceiver(receiver,history,pin);initializeCallerPin(caller,pin);
  const now=1800000000000,expires=now+60000,p=project(scope,packet,2,0);
  const signature=wireSignature(signBytes(keys.privateKey,lab.batchBytes(p.entries,expires)));
  const wire=entries=>Buffer.from(JSON.stringify({entries,expires,signature}));
  const altered=Buffer.from(packet);altered[altered.length-1]^=1;
  const rejected=[project(scope,altered,2,0),project({...scope,chainId:11155111},packet,2,0),
    project({...scope,contract:'0x0000000000000000000000000000000000000456'},packet,2,0)];
  const before=readFileSync(receiver);
  for(const bad of rejected){
    await assert.rejects(acceptStream(receiver,pin,[wire(bad.entries)],now),/signature/);
    assert.deepEqual(readFileSync(receiver),before);
  }
  await acceptStream(receiver,pin,[wire(p.entries)],now);
  const state=inspectReceiver(receiver,pin);
  assert.deepEqual(state.state.posts,p.entries.map(e=>e.text));
  const committed=readFileSync(receiver);
  for(const bad of rejected)assert.equal(await readReceiptWithCallerPin(receiver,caller,[wire(bad.entries)]),null);
  const receipt=await readReceiptWithCallerPin(receiver,caller,[wire(p.entries)]);
  assert.deepEqual(receipt.callerPin,state.checkpoint);
  assert.deepEqual(await readReceiptWithCallerPin(receiver,caller,[wire(p.entries)]),receipt);
  assert.deepEqual(readFileSync(receiver),committed);
});

// The packed group and its explicit, independently pinned bitmap observation
// are committed together in the *offline* PQ request. A matching packet alone
// does not establish eligibility under a different observation.
const snapshotHash=bytes=>createHash('sha256').update('offline-packed-bitmap-v1\0').update(bytes).digest('hex');
const bitmapFixture={version:1,...scope,block:{number:6000,hash:'0x'+'ab'.repeat(32)},words:[{index:0,bits:'0'.repeat(64)},{index:1,bits:'0'.repeat(64)}]};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const encode=v=>Buffer.from(JSON.stringify(v));
function pinnedProjection(ctx,bytes,count,seq,snapshotBytes,expectedBlock,pin){
  if(!Buffer.isBuffer(snapshotBytes)||snapshotBytes.length<1||snapshotBytes.length>8192||
     typeof pin!=='string'||!/^([0-9a-f]{64})$/.test(pin)||snapshotHash(snapshotBytes)!==pin)throw Error('bitmap pin');
  const s=JSON.parse(snapshotBytes.toString('utf8'));
  if(!exact(s,['version','chainId','contract','senderId','networkId','block','words'])||s.version!==1||
     ['chainId','contract','senderId','networkId'].some(f=>s[f]!==ctx[f])||
     !exact(s.block,['number','hash'])||!Number.isSafeInteger(s.block.number)||s.block.number<0||
     s.block.number!==expectedBlock.number||s.block.hash!==expectedBlock.hash||!/^0x[0-9a-f]{64}$/.test(s.block.hash)||
     !Array.isArray(s.words)||s.words.length<1||s.words.length>64)throw Error('bitmap scope');
  const words=new Map();let prior=-1;
  for(const w of s.words){
    if(!exact(w,['index','bits'])||!Number.isInteger(w.index)||w.index<=prior||w.index>0xffffff||
       typeof w.bits!=='string'||!/^[0-9a-f]{64}$/.test(w.bits))throw Error('bitmap word');
    words.set(w.index,BigInt('0x'+w.bits));prior=w.index;
  }
  const canonical=encode({version:1,chainId:s.chainId,contract:s.contract,senderId:s.senderId,networkId:s.networkId,
    block:{number:s.block.number,hash:s.block.hash},words:s.words.map(w=>({index:w.index,bits:w.bits}))});
  if(!canonical.equals(snapshotBytes))throw Error('noncanonical bitmap');
  const p=project(ctx,bytes,count,seq);
  for(const a of p.actions){
    const index=Math.floor(a.cawonce/256);
    if(!words.has(index))throw Error('unknown bitmap word');
    if(words.get(index)&(1n<<BigInt(a.cawonce&255)))throw Error('used cawonce');
  }
  return {...p,entries:p.entries.map(e=>({...e,text:'packed-observation-v1:'+pin+':'+e.text}))};
}
const pinned=(s=bitmapFixture,bytes=packet,count=2,pin=snapshotHash(encode(s)),ctx=scope,block=bitmapFixture.block)=>
  pinnedProjection(ctx,bytes,count,0,encode(s),block,pin);
test('packed group across bitmap word boundary requires explicit unused bits and an exact observation',opts,()=>{
  const mixed=Buffer.concat([pack(255,Buffer.of(1)),pack(256,Buffer.of(2))]);
  const p=pinned(bitmapFixture,mixed);
  assert.equal(p.entries.length,2);
  assert.throws(()=>pinned({...bitmapFixture,words:bitmapFixture.words.slice(0,1)},mixed),/unknown/);
  assert.throws(()=>pinned({...bitmapFixture,words:[bitmapFixture.words[0],{index:1,bits:'0'.repeat(63)+'1'}]},mixed),/used/);
  assert.throws(()=>pinned({...bitmapFixture,senderId:102},mixed),/scope/);
  assert.throws(()=>pinned({...bitmapFixture,block:{...bitmapFixture.block,number:6001}},mixed),/scope/);
  const altered={...bitmapFixture,words:[{index:0,bits:'0'.repeat(63)+'1'},bitmapFixture.words[1]]};
  assert.throws(()=>pinned(altered,mixed,2,snapshotHash(encode(bitmapFixture))),/pin/);
  assert.deepEqual(pinned(altered,mixed).digest,p.digest);
  assert.notDeepEqual(pinned(altered,mixed).entries,p.entries);
  const duplicate=Buffer.from(encode(bitmapFixture).toString().replace('"version":1','"version":1,"version":1'));
  assert.throws(()=>pinnedProjection(scope,mixed,2,0,duplicate,bitmapFixture.block,snapshotHash(duplicate)),/noncanonical/);
});
test('same packed digest under another bitmap pin cannot create or recover a durable local receipt',opts,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'caw-packed-observation-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),caller=join(dir,'caller.sqlite');
  const keys=makeKeys(pq),genesis={domain:'synthetic-caw-packed-observation-v1',account:'101',initialKey:spki(keys.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,keys.publicKey),history={genesis,records:[]},head=makeCheckpoint(history);
  initializeReceiver(receiver,history,head);initializeCallerPin(caller,head);
  const now=1800000000000,expires=now+60000,p=pinned();
  const alternate=pinned({...bitmapFixture,words:[{index:0,bits:'0'.repeat(63)+'1'},bitmapFixture.words[1]]});
  assert.deepEqual(alternate.digest,p.digest);assert.notDeepEqual(alternate.entries,p.entries);
  const signature=wireSignature(signBytes(keys.privateKey,lab.batchBytes(p.entries,expires)));
  const wire=entries=>encode({entries,expires,signature});
  const before=readFileSync(receiver);
  await assert.rejects(acceptStream(receiver,head,[wire(alternate.entries)],now),/signature/);
  assert.deepEqual(readFileSync(receiver),before);
  await acceptStream(receiver,head,[wire(p.entries)],now);
  const committed=readFileSync(receiver),state=inspectReceiver(receiver,head);
  assert.equal(await readReceiptWithCallerPin(receiver,caller,[wire(alternate.entries)]),null);
  const receipt=await readReceiptWithCallerPin(receiver,caller,[wire(p.entries)]);
  assert.deepEqual(receipt.callerPin,state.checkpoint);
  assert.deepEqual(await readReceiptWithCallerPin(receiver,caller,[wire(p.entries)]),receipt);
  assert.deepEqual(readFileSync(receiver),committed);
});

// Two successive groups need independently retained observations. This local
// fixture refuses to treat a previously eligible snapshot as reusable after
// the first group has a durable receipt. The later observation is synthetic;
// monotonic bits do not establish chain ancestry, finality or attribution.
function nextPackedProjection(ctx,priorGroup,priorObservation,nextGroup,nextObservation){
  const check=(g,o)=>pinnedProjection(ctx,g.bytes,g.count,g.seq,o.bytes,o.block,o.pin);
  const prior=check(priorGroup,priorObservation),next=check(nextGroup,nextObservation);
  if(nextGroup.seq!==priorGroup.seq+priorGroup.count)throw Error('noncontiguous local sequence');
  if(nextObservation.block.number<=priorObservation.block.number||
     nextObservation.block.hash===priorObservation.block.hash)throw Error('observation not advanced');
  const words=o=>new Map(JSON.parse(o.bytes.toString('utf8')).words.map(w=>[w.index,BigInt('0x'+w.bits)]));
  const before=words(priorObservation),after=words(nextObservation);
  for(const [index,bits] of before){
    if(!after.has(index))throw Error('prior bitmap coverage missing');
    if((after.get(index)&bits)!==bits)throw Error('previously used bits cleared');
  }
  for(const a of prior.actions){
    const index=Math.floor(a.cawonce/256),bit=1n<<BigInt(a.cawonce&255);
    if(!(after.get(index)&bit))throw Error('prior group use not observed');
  }
  return next;
}
const observation=s=>({bytes:encode(s),block:s.block,pin:snapshotHash(encode(s))});
const firstGroup={bytes:packet,count:2,seq:0};
const secondGroup={bytes:Buffer.concat([pack(258,Buffer.of(1)),pack(259,Buffer.of(2))]),count:2,seq:2};
const advancedBitmap={...bitmapFixture,block:{number:6001,hash:'0x'+'cd'.repeat(32)},
  words:[bitmapFixture.words[0],{index:1,bits:'0'.repeat(63)+'3'}]};
const nextPacked=(next=advancedBitmap,group=secondGroup,prior=bitmapFixture)=>
  nextPackedProjection(scope,firstGroup,observation(prior),group,observation(next));
test('successive packed groups require a newer pinned observation covering every prior used slot',opts,()=>{
  const p=nextPacked();assert.deepEqual(p.entries.map(e=>e.nonce),[2,3]);
  assert.throws(()=>nextPacked(bitmapFixture),/not advanced/);
  assert.throws(()=>nextPacked({...advancedBitmap,block:{number:6001,hash:bitmapFixture.block.hash}}),/not advanced/);
  assert.throws(()=>nextPacked({...advancedBitmap,words:bitmapFixture.words}),/prior group use/);
  assert.throws(()=>nextPacked({...advancedBitmap,words:advancedBitmap.words.slice(1)}),/coverage missing/);
  const before={...bitmapFixture,words:[{index:0,bits:'0'.repeat(63)+'1'},bitmapFixture.words[1]]};
  assert.throws(()=>nextPacked(advancedBitmap,secondGroup,before),/used bits cleared/);
  assert.throws(()=>nextPacked(advancedBitmap,{...firstGroup,seq:2}),/used cawonce/);
  assert.throws(()=>nextPacked(advancedBitmap,{...secondGroup,seq:3}),/local sequence/);
  const altered=observation(advancedBitmap);altered.pin=observation(bitmapFixture).pin;
  assert.throws(()=>nextPackedProjection(scope,firstGroup,observation(bitmapFixture),secondGroup,altered),/bitmap pin/);
});
test('second packed receipt binds advanced observation and preserves first receipt across caller readback',opts,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'caw-packed-next-observation-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),caller=join(dir,'caller.sqlite');
  const keys=makeKeys(pq),genesis={domain:'synthetic-caw-packed-next-v1',account:'101',initialKey:spki(keys.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,keys.publicKey),history={genesis,records:[]},start=makeCheckpoint(history);
  initializeReceiver(receiver,history,start);initializeCallerPin(caller,start);
  const now=1800000000000,expires=now+60000,first=pinned(),second=nextPacked();
  const signRequest=p=>{const sig=signBytes(keys.privateKey,lab.batchBytes(p.entries,expires));
    lab.postBatch({entries:p.entries,expires,signature:sig},now);
    return encode({entries:p.entries,expires,signature:wireSignature(sig)});};
  const a=signRequest(first),b=signRequest(second);
  const r1=await acceptStream(receiver,start,[a],now);
  const stale=pinnedProjection(scope,secondGroup.bytes,2,2,observation(bitmapFixture).bytes,bitmapFixture.block,observation(bitmapFixture).pin);
  assert.deepEqual(stale.digest,second.digest);assert.notDeepEqual(stale.entries,second.entries);
  const forged=encode({...JSON.parse(b.toString()),entries:stale.entries}),before=readFileSync(receiver);
  await assert.rejects(acceptStream(receiver,r1.checkpoint,[forged],now),/signature/);
  assert.deepEqual(readFileSync(receiver),before);
  const r2=await acceptStream(receiver,r1.checkpoint,[b],now);
  const committed=readFileSync(receiver);
  const old=await readReceiptWithCallerPin(receiver,caller,[a]);
  assert.deepEqual(old.receipt.checkpoint,r1.checkpoint);assert.deepEqual(old.callerPin,r2.checkpoint);
  assert.equal(await readReceiptWithCallerPin(receiver,caller,[forged]),null);
  assert.deepEqual((await readReceiptWithCallerPin(receiver,caller,[b])).callerPin,r2.checkpoint);
  assert.deepEqual(inspectReceiver(receiver,r2.checkpoint).state.posts,[...first.entries,...second.entries].map(e=>e.text));
  assert.deepEqual(readFileSync(receiver),committed);
});

// CAW's published processActions packedActions starts with a big-endian
// uint16 action count; the emitted batchHash covers the entire packedActions
// including that header. See solidity/contracts/CawActions.sol, packed format
// entry points. This adapter deliberately accepts only a single two-POST
// group, matching the existing local durable twoPostBatch receiver. It does
// not decode legacy sigs, authenticate a chain event, or execute CAW actions.
function projectPackedBatch(ctx,framed,seq,obs){
  if(!Buffer.isBuffer(framed)||framed.length<2||framed.length>2+2*(25+maxText))
    throw Error('invalid packed batch bounds');
  const count=framed.readUInt16BE(0);
  if(count!==2)throw Error('unsupported packed batch action count');
  const p=pinnedProjection(ctx,framed.subarray(2),count,seq,obs.bytes,obs.block,obs.pin);
  const batchHash=k(framed).toString('hex');
  return {...p,batchHash,entries:p.entries.map(e=>({...e,text:'packed-batch-v1:'+batchHash+':'+e.text}))};
}
const framedPacket=Buffer.concat([Buffer.from([0,2]),packet]);
test('full packedActions header and batch hash match independent Python Keccak oracle',opts,()=>{
  const o=observation(bitmapFixture),p=projectPackedBatch(scope,framedPacket,0,o);
  assert.equal(framedPacket.length,62);
  assert.equal(p.batchHash,'60e8e405228d9fa35af01cfd8e9ce3abfc018bdc66d9c764a02188b1d9f84aea');
  assert.deepEqual(p.digest,pinned().digest);
  assert.notDeepEqual(p.entries,pinned().entries);
  for(let i=0;i<framedPacket.length;i++)
    assert.throws(()=>projectPackedBatch(scope,framedPacket.subarray(0,i),0,o));
  for(const count of [0,1,3,16,256,257,65535]){
    const b=Buffer.from(framedPacket);b.writeUInt16BE(count,0);
    assert.throws(()=>projectPackedBatch(scope,b,0,o),/action count/);
  }
  assert.throws(()=>projectPackedBatch(scope,Buffer.concat([framedPacket,Buffer.of(0)]),0,o),/trailing/);
  assert.throws(()=>projectPackedBatch(scope,packet,0,o),/action count/);
  const changed=Buffer.from(framedPacket);changed[changed.length-1]^=1;
  assert.notEqual(projectPackedBatch(scope,changed,0,o).batchHash,p.batchHash);
});
test('framed packed batch requires its own signed durable commitment; group-only and modified frames cannot read receipt',opts,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'caw-framed-packet-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'),caller=join(dir,'caller.sqlite');
  const keys=makeKeys(pq),genesis={domain:'synthetic-caw-framed-packet-v1',account:'101',initialKey:spki(keys.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,keys.publicKey),history={genesis,records:[]},start=makeCheckpoint(history);
  initializeReceiver(receiver,history,start);initializeCallerPin(caller,start);
  const now=1800000000000,expires=now+60000,o=observation(bitmapFixture),p=projectPackedBatch(scope,framedPacket,0,o);
  const signature=wireSignature(signBytes(keys.privateKey,lab.batchBytes(p.entries,expires)));
  const wire=entries=>encode({entries,expires,signature});
  const changed=Buffer.from(framedPacket);changed[changed.length-1]^=1;
  const wrong=[pinned().entries,projectPackedBatch(scope,changed,0,o).entries];
  const before=readFileSync(receiver);
  for(const entries of wrong){
    await assert.rejects(acceptStream(receiver,start,[wire(entries)],now),/signature/);
    assert.deepEqual(readFileSync(receiver),before);
  }
  const accepted=await acceptStream(receiver,start,[wire(p.entries)],now);
  const committed=readFileSync(receiver);
  for(const entries of wrong)assert.equal(await readReceiptWithCallerPin(receiver,caller,[wire(entries)]),null);
  assert.deepEqual((await readReceiptWithCallerPin(receiver,caller,[wire(p.entries)])).callerPin,accepted.checkpoint);
  assert.deepEqual(inspectReceiver(receiver,accepted.checkpoint).state.posts,p.entries.map(e=>e.text));
  assert.deepEqual(readFileSync(receiver),committed);
});
