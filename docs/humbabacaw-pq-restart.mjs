// Offline research only. All tests generate synthetic keys.
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

export const legacy = 'secp256k1';
export const pq = 'ml-dsa-65';
const maxTtl = 300_000;
const keyId = key => createHash('sha256').update(key.export({format:'der',type:'spki'})).digest('hex');
function keyScheme(key) {
  if (key?.asymmetricKeyType === 'ml-dsa-65') return pq;
  if (key?.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === legacy) return legacy;
  throw new Error('unsupported key');
}
export function makeKeys(scheme) {
  if (scheme === pq) return generateKeyPairSync(pq);
  if (scheme === legacy) return generateKeyPairSync('ec', {namedCurve:legacy});
  throw new Error('unsupported scheme');
}
const digest = scheme => scheme === legacy ? 'sha256' : null;
const encode = value => Buffer.from(JSON.stringify(value), 'utf8');
export function signBytes(privateKey, bytes) {
  if (privateKey?.type !== 'private') throw new Error('private key required');
  return sign(digest(keyScheme(privateKey)),bytes,privateKey);
}
function verifies(publicKey, bytes, signature) {
  return Buffer.isBuffer(signature) && signature.length <= 4096 &&
    verify(digest(keyScheme(publicKey)),bytes,publicKey,signature);
}
function postBody(text) {
  if (typeof text !== 'string' || !text.length || Buffer.byteLength(text)>1024) throw new Error('invalid post');
  return text;
}

// A local model, not EIP-712 or an on-chain contract. Identity is an opaque lab ID.
export class Lab {
  #domain; #account; #key; #epoch=0; #nonce=0; #posts=[];
  constructor(domain, account, publicKey) {
    if (![domain,account].every(v => typeof v==='string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(v))) throw new Error('invalid identity');
    if (publicKey?.type !== 'public') throw new Error('public key required');
    keyScheme(publicKey);
    this.#domain=domain; this.#account=account; this.#key=publicKey;
  }
  snapshot() {
    return {account:this.#account,scheme:keyScheme(this.#key),epoch:this.#epoch,nonce:this.#nonce,posts:[...this.#posts]};
  }
  #envelope(kind, args, expires) {
    if (!Number.isSafeInteger(expires) || expires<0) throw new Error('invalid expiry');
    return encode(['HUMBABACAW-PQ-LAB',1,this.#domain,this.#account,kind,this.#epoch,this.#nonce,expires,keyScheme(this.#key),keyId(this.#key),...args]);
  }
  postBytes(text, expires) {
    return this.#envelope('post',[postBody(text)],expires);
  }
  #window(expires, now) {
    if (!Number.isSafeInteger(now)||!Number.isSafeInteger(expires)||now<0||expires<now||expires-now>maxTtl) throw new Error('expiry outside window');
  }
  post({text,expires,signature},now=Date.now()) {
    this.#window(expires,now);
    if (!verifies(this.#key,this.postBytes(text,expires),signature)) throw new Error('invalid post signature');
    this.#posts.push(text);
    ++this.#nonce;
  }
  rotationBytes(newPublicKey,expires) {
    if (newPublicKey?.type!=='public'||keyScheme(newPublicKey)!==pq||keyId(newPublicKey)===keyId(this.#key)) throw new Error('invalid replacement key');
    return this.#envelope('rotate',[pq,keyId(newPublicKey)],expires);
  }
  rotate({newPublicKey,expires,authorization,proof},now=Date.now()) {
    this.#window(expires,now);
    const bytes=this.rotationBytes(newPublicKey,expires);
    if (!verifies(this.#key,bytes,authorization)) throw new Error('invalid rotation authorization');
    if (!verifies(newPublicKey,bytes,proof)) throw new Error('invalid replacement proof');
    this.#key=newPublicKey;
    ++this.#epoch;
    ++this.#nonce;
  }
}

import {readFileSync,statSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const spki = key => key.export({format:'der',type:'spki'}).toString('base64url');
export const wireSignature = signature => signature.toString('base64url');
function decode(value, max) {
  if(typeof value!=='string'||!value.length||value.length>Math.ceil(max*4/3)||!/^[A-Za-z0-9_-]+$/.test(value)) throw Error('invalid wire bytes');
  const out=Buffer.from(value,'base64url');
  if(out.length>max||out.toString('base64url')!==value) throw Error('noncanonical wire bytes');
  return out;
}
const sig = value => decode(value,4096);
function publicKey(value) {
  const key=createPublicKey({key:decode(value,2048),type:'spki',format:'der'});
  if(spki(key)!==value) throw Error('noncanonical public key');
  return key;
}
function shape(value,...keys) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||!keys.every(k=>Object.hasOwn(value,k))) throw Error('unexpected record shape');
}

// Offline verification only. The caller must supply an authenticated, ordered
// ledger and its separately trusted genesis and timestamps; JSON input alone
// does not make those fields trustworthy. No fork choice or validator consensus.
export function replay(input) {
  shape(input,'genesis','records');
  const {genesis,records}=input;
  shape(genesis,'domain','account','initialKey');
  if(!Array.isArray(records)||records.length>64) throw Error('invalid record count');
  const lab=new Lab(genesis.domain,genesis.account,publicKey(genesis.initialKey));
  let previous=0;
  for (const record of records) {
    if(!Number.isSafeInteger(record?.acceptedAt)||record.acceptedAt<previous) throw Error('invalid ledger time');
    previous=record.acceptedAt;
    if(record.kind==='post') {
      shape(record,'kind','expires','acceptedAt','text','signature');
      lab.post({...record,signature:sig(record.signature)},record.acceptedAt);
    } else if(record.kind==='rotate') {
      shape(record,'kind','expires','acceptedAt','newKey','authorization','proof');
      lab.rotate({...record,newPublicKey:publicKey(record.newKey),authorization:sig(record.authorization),proof:sig(record.proof)},record.acceptedAt);
    } else throw Error('unknown operation');
  }
  return lab.snapshot();
}
// A checkpoint must be retained independently of the ledger. Replacing both
// defeats rollback detection. This models restart recovery, not consensus.
function checkpointAt(input, count) {
  const g=input.genesis;
  const digest=createHash('sha256');
  digest.update(JSON.stringify(['HUMBABA-CHECKPOINT',1,g.domain,g.account,g.initialKey])+'\n');
  for (const r of input.records.slice(0,count)) {
    digest.update(JSON.stringify(r.kind==='post'
      ? [r.kind,r.acceptedAt,r.expires,r.text,r.signature]
      : [r.kind,r.acceptedAt,r.expires,r.newKey,r.authorization,r.proof])+'\n');
  }
  return {count,digest:digest.digest('hex')};
}
export function makeCheckpoint(input) {
  replay(input);
  return checkpointAt(input,input.records.length);
}
export function recover(input, checkpoint) {
  shape(checkpoint,'count','digest');
  if(!Number.isSafeInteger(checkpoint.count)||checkpoint.count<0||
     typeof checkpoint.digest!=='string'||!/^[a-f0-9]{64}$/.test(checkpoint.digest))
    throw Error('invalid restart checkpoint');
  const state=replay(input);
  if(input.records.length<checkpoint.count) throw Error('ledger truncated');
  if(checkpointAt(input,checkpoint.count).digest!==checkpoint.digest)
    throw Error('ledger differs from trusted checkpoint');
  return state;
}
if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && fileURLToPath(import.meta.url)===resolve(process.argv[1])) {
  try {
    const file=process.argv[2];
    if(!file||!statSync(file).isFile()||statSync(file).size>524288) throw Error('invalid fixture file');
    const input=JSON.parse(readFileSync(file,'utf8'));
    const pin=process.argv[3];
    if(pin && (!statSync(pin).isFile()||statSync(pin).size>512)) throw Error('invalid checkpoint file');
    console.log(JSON.stringify(pin?recover(input,JSON.parse(readFileSync(pin,'utf8'))):replay(input)));
  } catch(e) { console.error('Rejected:',e.message); process.exitCode=1; }
}
import assert from 'node:assert/strict';
export function createFixture({queuedLegacy=false}={}) {
  const keys=makeKeys(legacy), next=makeKeys(pq);
  const genesis={domain:'synthetic-caw-checkpoint',account:'example-user',initialKey:spki(keys.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,keys.publicKey);
  const acceptedAt=1_800_000_000_000, expires=acceptedAt+60_000, records=[];
  const add=(text,key) => {
    const signature=signBytes(key,lab.postBytes(text,expires));
    lab.post({text,expires,signature},acceptedAt);
    records.push({kind:'post',text,expires,acceptedAt,signature:wireSignature(signature)});
  };
  add('Before the switch',keys.privateKey);
  const bytes=lab.rotationBytes(next.publicKey,expires);
  const authorization=signBytes(keys.privateKey,bytes), proof=signBytes(next.privateKey,bytes);
  records.push({kind:'rotate',expires,acceptedAt,newKey:spki(next.publicKey),authorization:wireSignature(authorization),proof:wireSignature(proof)});
  const text='Queued under the old key';
  const late=queuedLegacy?wireSignature(signBytes(keys.privateKey,lab.postBytes(text,expires))):null;
  lab.rotate({newPublicKey:next.publicKey,expires,authorization,proof},acceptedAt);
  if(queuedLegacy) records.push({kind:'post',text,expires,acceptedAt:acceptedAt+1,signature:late});
  else add('After the switch',next.privateKey);
  return {genesis,records};
}
import {test} from "node:test";
test('restart accepts an append after a separately pinned prefix',()=>{
  const f=createFixture();
  const checkpoint=makeCheckpoint({...f,records:f.records.slice(0,2)});
  const stable=JSON.parse(JSON.stringify(checkpoint));
  const reloaded=JSON.parse(JSON.stringify(f));
  assert.deepEqual(recover(reloaded,stable),replay(f));
  assert.equal(recover(reloaded,stable).epoch,1);
});
test('a valid older snapshot cannot roll the key epoch back after restart',()=>{
  const f=createFixture();
  const checkpoint=makeCheckpoint(f);
  assert.equal(replay({...f,records:f.records.slice(0,1)}).epoch,0);
  assert.throws(()=>recover({...f,records:f.records.slice(0,1)},checkpoint),/ledger truncated/);
});
test('trusted checkpoint rejects another valid ledger and changed acceptance times',()=>{
  const f=createFixture(), checkpoint=makeCheckpoint(f);
  assert.throws(()=>recover(createFixture(),checkpoint),/differs from trusted checkpoint/);
  for(const r of f.records) --r.acceptedAt;
  assert.equal(replay(f).nonce,3);
  assert.throws(()=>recover(f,checkpoint),/differs from trusted checkpoint/);
});
test('restart rejects a genuinely queued legacy signature after key rotation',()=>{
  const f=createFixture({queuedLegacy:true});
  const checkpoint=makeCheckpoint({...f,records:f.records.slice(0,2)});
  assert.throws(()=>recover(f,checkpoint),/invalid post signature/);
});
