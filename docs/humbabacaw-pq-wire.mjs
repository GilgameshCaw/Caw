// Research reference for the CURRENT CAW action digest; not an on-chain module.
import {createHash,getHashes} from 'node:crypto';
const k = bytes => createHash('keccak-256').update(bytes).digest();
export const hasKeccak = getHashes().includes('keccak-256');
const cat=(...parts)=>Buffer.concat(parts);
const t=text=>Buffer.from(text,'utf8');
const DOMAIN='EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
const ACTION='ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)';
function word(value, bits) {
  if(typeof value!=='bigint'&&!Number.isSafeInteger(value)) throw Error('invalid integer');
  const n=BigInt(value);
  if(n<0n||n>=(1n<<BigInt(bits))) throw Error('integer outside field width');
  return Buffer.from(n.toString(16).padStart(64,'0'),'hex');
}
function hashArray(list,bits) {
  if(!Array.isArray(list)||list.length>256) throw Error('invalid synthetic array');
  return k(cat(...Array.from(list,v=>word(v,bits))));
}
export function domainHash(chainId,contract) {
  if(typeof contract!=='string'||!/^0x[0-9a-f]{40}$/i.test(contract)) throw Error('invalid verifying contract');
  return k(cat(k(t(DOMAIN)),k(t('Caw Protocol')),k(t('1')),word(chainId,256),word(BigInt(contract),160)));
}
export function actionHash(a) {
  if(!Buffer.isBuffer(a.text)||a.text.length>4096) throw Error('compressed text must be bytes');
  return k(cat(k(t(ACTION)),word(a.actionType,8),word(a.senderId,32),word(a.receiverId,32),
    word(a.receiverCawonce,32),word(a.networkId,32),word(a.cawonce,32),
    hashArray(a.recipients,32),hashArray(a.amounts,64),k(a.text)));
}
export function legacyActionDigest(context,action) {
  return k(cat(Buffer.from([0x19,0x01]),domainHash(context.chainId,context.contract),actionHash(action)));
}
// Wrap a projected CAW POST digest in our separate research lab signature.
export function postCommitment(context,action) {
  if(action.actionType!==0) throw Error('not a CAW post');
  return 'caw-eip712-digest:'+legacyActionDigest(context,action).toString('hex');
}
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Lab,makeKeys,pq,signBytes} from './humbabacaw-pq-research.mjs';
const context={chainId:84532,contract:'0x0000000000000000000000000000000000000123'};
const action={actionType:0,senderId:101,receiverId:0,receiverCawonce:0,networkId:3,cawonce:9,recipients:[7,8],amounts:[1n,2n],text:Buffer.from('ad0007ff','hex')};
const options={skip:hasKeccak?false:'requires OpenSSL keccak-256 support'};
test('Keccak is Ethereum Keccak, not SHA3-256',options,()=>{
  assert.equal(createHash('keccak-256').update('').digest('hex'),'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.notEqual(createHash('sha3-256').update('').digest('hex'),createHash('keccak-256').update('').digest('hex'));
});
test('legacy domain changes with chain or verifying contract',options,()=>{
  const hash=domainHash(context.chainId,context.contract);
  assert.notDeepEqual(hash,domainHash(11155111,context.contract));
  assert.notDeepEqual(hash,domainHash(context.chainId,'0x0000000000000000000000000000000000000456'));
});
test('legacy CAW digest binds all action fields, packed bytes and array order',options,()=>{
  const h=legacyActionDigest(context,action);
  for(const change of [
    {actionType:1},{senderId:102},{receiverId:9},{receiverCawonce:1},{networkId:4},
    {cawonce:10},{recipients:[8,7]},{amounts:[2n,1n]},{text:Buffer.from('ad0007fe','hex')}
  ]) assert.notDeepEqual(h,legacyActionDigest(context,{...action,...change}));
  assert.throws(()=>actionHash({...action,cawonce:2**32}),/outside field width/);
  assert.throws(()=>actionHash({...action,amounts:[2n**64n]}),/outside field width/);
});
test('real ML-DSA signature on bound post rejects a different chain, contract or payload',options,()=>{
  const keys=makeKeys(pq), lab=new Lab('offline-wire-test','101',keys.publicKey);
  const now=1_800_000_000_000, expires=now+60_000;
  const text=postCommitment(context,action),signature=signBytes(keys.privateKey,lab.postBytes(text,expires));
  for(const commitment of [
    postCommitment({...context,chainId:11155111},action),
    postCommitment({...context,contract:'0x0000000000000000000000000000000000000456'},action),
    postCommitment(context,{...action,text:Buffer.from('ad0007fe','hex')}),
  ]) assert.throws(()=>lab.post({text:commitment,expires,signature},now),/invalid post signature/);
  assert.throws(()=>postCommitment(context,{...action,actionType:6}),/not a CAW post/);
  lab.post({text,expires,signature},now);
  assert.deepEqual(lab.snapshot().posts,[text]);
});
