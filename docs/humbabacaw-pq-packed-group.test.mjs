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
