// Independent, offline CAW contribution prototype. Run: node --test docs/humbabacaw-pq-research.mjs (Node 24.6+).
// No live keys, network calls, on-chain changes or upstream code.
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';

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
// Generic independent migration policy. Not a patch against an upstream deployment.
export const LEGACY_PATHS = Object.freeze(['direct','batch','safe-batch','proof-batch']);
export const PQ_PATH = 'pq-post';
export function signatureMode({profileMode, action, route}) {
  if (profileMode!=='legacy'&&profileMode!=='pq-post-opt-in') throw Error('unknown profile mode');
  if (action!=='post'&&action!=='withdraw'&&action!=='session-management'&&action!=='tip') throw Error('action outside model');
  if (route===PQ_PATH) {
    if (profileMode!=='pq-post-opt-in'||action!=='post') throw Error('PQ only for opted-in posts');
    return 'ml-dsa-65';
  }
  if (!LEGACY_PATHS.includes(route)) throw Error('unknown verification route');
  if (profileMode==='pq-post-opt-in'&&action==='post') throw Error('legacy POST disabled after migration');
  return 'existing-authorization'; // callers still enforce all existing rules
}
import assert from 'node:assert/strict';
import {test} from 'node:test';
const now=1_800_000_000_000, expires=now+60_000;
const setup=()=> {
  const a=makeKeys(legacy), b=makeKeys(pq);
  return {a,b,lab:new Lab('local-test','alice',a.publicKey)};
};
const draft=(lab,key,text='post',expiry=expires)=>({text,expires:expiry,signature:signBytes(key,lab.postBytes(text,expiry))});
const rotate=(lab,a,b)=>{const bytes=lab.rotationBytes(b.publicKey,expires);return {expires,newPublicKey:b.publicKey,authorization:signBytes(a.privateKey,bytes),proof:signBytes(b.privateKey,bytes)};};

test('rotate to real ML-DSA, keep account and history',()=>{
  const {a,b,lab}=setup();
  lab.post(draft(lab,a.privateKey,'first'),now);
  lab.rotate(rotate(lab,a,b),now);
  lab.post(draft(lab,b.privateKey,'second'),now);
  assert.deepEqual(lab.snapshot(),{account:'alice',scheme:pq,epoch:1,nonce:3,posts:['first','second']});
});
test('old key cannot sign even a freshly encoded post',()=>{
  const {a,b,lab}=setup(); lab.rotate(rotate(lab,a,b),now);
  assert.throws(()=>lab.post(draft(lab,a.privateKey),now),/invalid post signature/);
  assert.equal(lab.snapshot().nonce,1);
});
test('replay and payload tampering rejected without mutating state',()=>{
  const {a,lab}=setup(), data=draft(lab,a.privateKey);
  assert.throws(()=>lab.post({...data,text:'modified'},now),/invalid post signature/);
  assert.equal(lab.snapshot().nonce,0);
  lab.post(data,now);
  assert.throws(()=>lab.post(data,now),/invalid post signature/);
  assert.deepEqual(lab.snapshot().posts,['post']);
});
test('same key, wrong account or domain cannot reuse the signature',()=>{
  const {a,lab}=setup(), data=draft(lab,a.privateKey);
  for(const [domain,account] of [['local-other','alice'],['local-test','bob']]){
    assert.throws(()=>new Lab(domain,account,a.publicKey).post(data,now),/invalid post signature/);
  }
});
test('expired and overlong lifetimes are denied',()=>{
  const {a,lab}=setup();
  for(const ts of [now-1,now+300001]){
    assert.throws(()=>lab.post(draft(lab,a.privateKey,'time',ts),now),/expiry outside window/);
  }
});
test('rotation requires old authorization and proof of the exact replacement key',()=>{
  const {a,b,lab}=setup(), c=makeKeys(pq), r=rotate(lab,a,b);
  assert.throws(()=>lab.rotate({...r,authorization:r.proof},now),/invalid rotation authorization/);
  assert.throws(()=>lab.rotate({...r,proof:r.authorization},now),/invalid replacement proof/);
  assert.throws(()=>lab.rotate({...r,newPublicKey:c.publicKey},now),/invalid rotation authorization/);
  assert.equal(lab.snapshot().epoch,0);
});
test('rotating again invalidates earlier post and rotation authorizations; no downgrade',()=>{
  const {a,b,lab}=setup(), first=rotate(lab,a,b);
  lab.rotate(first,now);
  const queued=draft(lab,b.privateKey), c=makeKeys(pq);
  lab.rotate(rotate(lab,b,c),now);
  assert.throws(()=>lab.rotate(first,now),/invalid rotation authorization/);
  assert.throws(()=>lab.post(queued,now),/invalid post signature/);
  assert.throws(()=>lab.rotationBytes(a.publicKey,expires),/invalid replacement key/);
  lab.post(draft(lab,c.privateKey,'third epoch'),now);
});
test('opted-in POST requires PQ verification regardless of legacy route family',()=>{
  for(const route of LEGACY_PATHS) {
    assert.equal(signatureMode({profileMode:'legacy',action:'post',route}),'existing-authorization');
    assert.throws(()=>signatureMode({profileMode:'pq-post-opt-in',action:'post',route}),/legacy POST disabled/);
  }
  assert.equal(signatureMode({profileMode:'pq-post-opt-in',action:'post',route:PQ_PATH}),'ml-dsa-65');
});
test('PQ POST path grants no authority over withdrawals, session management, or tips',()=>{
  for(const action of ['withdraw','session-management','tip']) {
    assert.throws(()=>signatureMode({profileMode:'pq-post-opt-in',action,route:PQ_PATH}),/PQ only/);
    assert.equal(signatureMode({profileMode:'pq-post-opt-in',action,route:'direct'}),'existing-authorization');
  }
  assert.throws(()=>signatureMode({profileMode:'legacy',action:'post',route:PQ_PATH}),/PQ only/);
});
test('unknown state, action, or route rejects rather than falling back',()=>{
  const valid={profileMode:'legacy',action:'post',route:'direct'};
  for(const bad of [{profileMode:'invalid'},{action:'invalid'},{route:'invalid'}]) {
    assert.throws(()=>signatureMode({...valid,...bad}),/unknown|outside model/);
  }
});
