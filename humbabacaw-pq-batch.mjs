// CAW offline research prototype: synthetic keys and data only.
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
  #batchEntries(entries) {
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 16 ||
        !Number.isSafeInteger(this.#nonce + entries.length)) throw new Error('invalid post batch');
    return Array.from(entries, (entry,i) => {
      if (!entry || Object.keys(entry).length !== 2 || !Object.hasOwn(entry,'nonce') ||
          !Object.hasOwn(entry,'text') || entry.nonce !== this.#nonce+i)
        throw new Error('noncontiguous post sequence');
      return [entry.nonce,postBody(entry.text)];
    });
  }
  batchBytes(entries, expires) {
    return this.#envelope('post-batch',[this.#batchEntries(entries)],expires);
  }
  postBatch({entries,expires,signature},now=Date.now()) {
    this.#window(expires,now);
    if (keyScheme(this.#key) !== pq) throw new Error('PQ key required for post batch');
    const canonical=this.#batchEntries(entries);
    const bytes=this.#envelope('post-batch',[canonical],expires);
    if (!verifies(this.#key,bytes,signature)) throw new Error('invalid post batch signature');
    this.#posts.push(...canonical.map(([,text])=>text));
    this.#nonce+=canonical.length;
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
    } else if(record.kind==='post-batch') {
      shape(record,'kind','expires','acceptedAt','entries','signature');
      lab.postBatch({...record,signature:sig(record.signature)},record.acceptedAt);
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
      : r.kind==='post-batch'
        ? [r.kind,r.acceptedAt,r.expires,r.entries.map(e=>[e.nonce,e.text]),r.signature]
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

import {test} from 'node:test';
import assert from 'node:assert/strict';

const acceptedAt=1_800_000_000_000, expires=acceptedAt+60_000;
function setup(key=makeKeys(pq),domain='synthetic-batch',account='example') {
  return {lab:new Lab(domain,account,key.publicKey),key,
    genesis:{domain,account,initialKey:spki(key.publicKey)}};
}
const entries=[{nonce:0,text:'First'},{nonce:1,text:'Second'}];
function signed(lab,key,items=entries) {
  return {entries:items,expires,signature:signBytes(key.privateKey,lab.batchBytes(items,expires))};
}
test('batch commits all posts in order and consumes the full sequence',()=>{
  const {lab,key}=setup(), req=signed(lab,key);
  lab.postBatch(req,acceptedAt);
  assert.deepEqual(lab.snapshot().posts,['First','Second']);
  assert.equal(lab.snapshot().nonce,2);
  assert.throws(()=>lab.postBatch(req,acceptedAt),/noncontiguous/);
  const text='Third';lab.post({text,expires,signature:signBytes(key.privateKey,lab.postBytes(text,expires))},acceptedAt);
  assert.deepEqual(lab.snapshot().posts,['First','Second','Third']);
});
test('batch gap, reversal, duplicates, and bad late entry leave state untouched',()=>{
  const {lab,key}=setup(), req=signed(lab,key), before=lab.snapshot();
  for(const items of [[entries[0],{nonce:2,text:'Gap'}],[...entries].reverse(),
    [entries[0],entries[0]],[entries[0],{nonce:1,text:''}],new Array(2),[]]) {
    assert.throws(()=>lab.postBatch({...req,entries:items},acceptedAt));
    assert.deepEqual(lab.snapshot(),before);
  }
});
test('batch signature binds every entry plus the account and domain',()=>{
  const {lab,key}=setup(), req=signed(lab,key), before=lab.snapshot();
  assert.throws(()=>lab.postBatch({...req,entries:[entries[0],{nonce:1,text:'Changed'}]},acceptedAt),/signature/);
  for(const other of [setup(key,'other-domain').lab,setup(key,'synthetic-batch','other-account').lab]) {
    assert.throws(()=>other.postBatch(req,acceptedAt),/signature/);
    assert.equal(other.snapshot().nonce,0);
  }
  assert.deepEqual(lab.snapshot(),before);
  assert.throws(()=>lab.postBatch(req,expires+1),/expiry/);
});
test('rotation invalidates a queued batch even if resubmitted with current sequence',()=>{
  const {lab,key}=setup(), next=makeKeys(pq);
  const nextEntries=entries.map(e=>({...e,nonce:e.nonce+1}));
  const queued=signed(lab,key);
  const bytes=lab.rotationBytes(next.publicKey,expires);
  lab.rotate({newPublicKey:next.publicKey,expires,authorization:signBytes(key.privateKey,bytes),
    proof:signBytes(next.privateKey,bytes)},acceptedAt);
  assert.throws(()=>lab.postBatch(queued,acceptedAt),/noncontiguous/);
  assert.throws(()=>lab.postBatch({...queued,entries:nextEntries},acceptedAt),/signature/);
  assert.deepEqual(lab.snapshot().posts,[]);
  lab.postBatch(signed(lab,next,nextEntries),acceptedAt);
  assert.equal(lab.snapshot().nonce,3);
});
test('synthetic legacy key cannot use the batch route',()=>{
  const {lab,key}=setup(makeKeys(legacy));
  assert.throws(()=>lab.postBatch(signed(lab,key),acceptedAt),/PQ key required/);
  assert.equal(lab.snapshot().nonce,0);
});
test('committed batches survive restart and cannot be dropped after checkpoint',()=>{
  const {lab,key,genesis}=setup(), req=signed(lab,key);
  const record={kind:'post-batch',entries,expires,acceptedAt,signature:wireSignature(req.signature)};
  const ledger={genesis,records:[record]}, pin=makeCheckpoint(ledger);
  assert.deepEqual(recover(ledger,pin).posts,['First','Second']);
  assert.throws(()=>recover({genesis,records:[]},pin),/truncated/);
  const reorderedKeys=entries.map(e=>({text:e.text,nonce:e.nonce}));
  assert.equal(recover({genesis,records:[{...record,entries:reorderedKeys}]},pin).nonce,2);
});
