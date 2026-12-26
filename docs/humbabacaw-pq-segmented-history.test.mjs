// Offline CAW #570 prototype: bounded segmented replay with a separately
// authenticated segment-boundary pin. Not a production store or consensus.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, createPublicKey } from 'node:crypto';
import { Lab, legacy, pq, makeKeys, signBytes, spki, wireSignature } from '../humbabacaw-pq-batch.mjs';

const SEGMENT_LIMIT = 16, MAX_SEGMENTS = 8;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function shape(value, ...keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value,k)))
    throw Error('unexpected shape');
}
function wire(value, limit) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) ||
      value.length > Math.ceil(limit * 4 / 3)) throw Error('invalid wire');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length > limit || bytes.toString('base64url') !== value) throw Error('invalid wire');
  return bytes;
}
function key(value) {
  const k = createPublicKey({key:wire(value,2048),format:'der',type:'spki'});
  if (spki(k) !== value) throw Error('noncanonical key');
  return k;
}
function recordTuple(record, lab, previous) {
  const {kind, expires, acceptedAt} = record;
  if (!Number.isSafeInteger(acceptedAt) || acceptedAt < previous) throw Error('invalid ledger time');
  if (kind === 'post') {
    shape(record,'kind','expires','acceptedAt','text','signature');
    lab.post({...record,signature:wire(record.signature,4096)},acceptedAt);
    return [kind,acceptedAt,expires,record.text,record.signature];
  }
  if (kind === 'post-batch') {
    shape(record,'kind','expires','acceptedAt','entries','signature');
    lab.postBatch({...record,signature:wire(record.signature,4096)},acceptedAt);
    return [kind,acceptedAt,expires,record.entries.map(e=>[e.nonce,e.text]),record.signature];
  }
  if (kind === 'rotate') {
    shape(record,'kind','expires','acceptedAt','newKey','authorization','proof');
    lab.rotate({...record,newPublicKey:key(record.newKey),
      authorization:wire(record.authorization,4096),proof:wire(record.proof,4096)},acceptedAt);
    return [kind,acceptedAt,expires,record.newKey,record.authorization,record.proof];
  }
  throw Error('unknown operation');
}
// Pins use a distinct version and digest domain; never coerce a v1 pin.
// The external trusted boundary must be reached exactly, including chain
// digest, record count and segment count. Suffixes are verified but are not
// independently authenticated by an older pin.
export function verifySegments(genesis, segments, trustedPin) {
  shape(genesis,'domain','account','initialKey');
  shape(trustedPin,'version','segments','records','digest');
  if (trustedPin.version !== 2 || !Number.isSafeInteger(trustedPin.segments) ||
      trustedPin.segments < 0 || trustedPin.segments > MAX_SEGMENTS ||
      !Number.isSafeInteger(trustedPin.records) || trustedPin.records < 0 ||
      trustedPin.records > MAX_SEGMENTS*SEGMENT_LIMIT ||
      typeof trustedPin.digest !== 'string' || !/^[a-f0-9]{64}$/.test(trustedPin.digest))
    throw Error('invalid segment pin');
  if (!Array.isArray(segments) || segments.length > MAX_SEGMENTS ||
      segments.length < trustedPin.segments) throw Error('invalid segment count');
  const lab = new Lab(genesis.domain,genesis.account,key(genesis.initialKey));
  let head = {version:2,segments:0,records:0,digest:hash(['HUMBABA-SEGMENT-GENESIS',2,genesis.domain,genesis.account,genesis.initialKey])};
  let previous = 0;
  function checkPin() {
    if (head.segments === trustedPin.segments &&
        (head.records !== trustedPin.records || head.digest !== trustedPin.digest))
      throw Error('trusted segment boundary mismatch');
  }
  checkPin();
  for (const s of segments) {
    shape(s,'index','previousDigest','records');
    if (s.index !== head.segments || s.previousDigest !== head.digest ||
        !Array.isArray(s.records) || s.records.length < 1 ||
        s.records.length > SEGMENT_LIMIT) throw Error('invalid segment linkage or size');
    const tuples = [];
    for (const record of s.records) {
      tuples.push(recordTuple(record,lab,previous));
      previous = record.acceptedAt;
    }
    const count = head.records + tuples.length;
    head = {version:2,segments:s.index+1,records:count,
      digest:hash(['HUMBABA-SEGMENT',2,s.index,head.digest,count,tuples])};
    checkPin();
  }
  return {state:lab.snapshot(),head};
}

const at = 1_800_000_000_000, expires = at+60_000;
function fixture() {
  const old=makeKeys(legacy), next=makeKeys(pq);
  const genesis={domain:'offline-segment-fixture',account:'sample',initialKey:spki(old.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,old.publicKey);
  const text='before rotation', sig=signBytes(old.privateKey,lab.postBytes(text,expires));
  lab.post({text,expires,signature:sig},at);
  const records=[{kind:'post',text,expires,acceptedAt:at,signature:wireSignature(sig)}];
  const rotate=lab.rotationBytes(next.publicKey,expires);
  const auth=signBytes(old.privateKey,rotate), proof=signBytes(next.privateKey,rotate);
  lab.rotate({newPublicKey:next.publicKey,expires,authorization:auth,proof},at+1);
  records.push({kind:'rotate',newKey:spki(next.publicKey),expires,acceptedAt:at+1,
    authorization:wireSignature(auth),proof:wireSignature(proof)});
  for(let i=2;i<70;i++) {
    const n=lab.snapshot().nonce, entries=[{nonce:n,text:'post '+i},{nonce:n+1,text:'鳥'}];
    const signature=signBytes(next.privateKey,lab.batchBytes(entries,expires));
    lab.postBatch({entries,expires,signature},at+i);
    records.push({kind:'post-batch',entries,expires,acceptedAt:at+i,signature:wireSignature(signature)});
  }
  const genesisPin={version:2,segments:0,records:0,digest:hash(['HUMBABA-SEGMENT-GENESIS',2,genesis.domain,genesis.account,genesis.initialKey])};
  const segments=[];
  let head=genesisPin;
  // The migration falls on a segment boundary. Each following segment is
  // bounded and replayed with the previous's authenticated key/nonce context.
  for(let offset=0;offset<records.length;) {
    const slice=records.slice(offset,offset+(offset===0?1:SEGMENT_LIMIT));
    segments.push({index:segments.length,previousDigest:head.digest,records:slice});
    head=verifySegments(genesis,segments,genesisPin).head;
    offset+=slice.length;
  }
  return {genesis,genesisPin,segments,head,state:lab.snapshot()};
}
test('bounded segments preserve 70 records and key rotation across a boundary',()=>{
  const f=fixture(), boundary=verifySegments(f.genesis,f.segments.slice(0,3),f.genesisPin).head;
  const r=verifySegments(f.genesis,f.segments,boundary);
  assert.deepEqual(r.state,f.state);
  assert.deepEqual(r.head,f.head);
  assert.equal(r.head.records,70);
  assert.equal(r.state.epoch,1);
  assert.equal(r.state.nonce,138);
  assert.equal(r.state.posts.length,137);
});
test('an external head rejects truncation, reordering, oversized segments and changed timestamp',()=>{
  const f=fixture();
  const edits=[
    s=>s.pop(),
    s=>[s[1],s[0],...s.slice(2)],
    s=>{s[1].records.push(s[2].records[0]);return s;},
    s=>{s[2].records[0].acceptedAt++;return s;},
    s=>{s[2].records[0].entries[0].text='changed';return s;}
  ];
  for(const edit of edits) {
    const copy=structuredClone(f.segments), altered=edit(copy);
    assert.throws(()=>verifySegments(f.genesis,Array.isArray(altered)?altered:copy,f.head));
  }
  assert.throws(()=>verifySegments(f.genesis,f.segments,{...f.head,version:1}),/invalid segment pin/);
});
test('an older pin does not independently authenticate a valid unseen suffix',()=>{
  const f=fixture(), first=verifySegments(f.genesis,f.segments.slice(0,1),f.genesisPin).head;
  const r=verifySegments(f.genesis,f.segments,first);
  assert.equal(first.records,1);
  assert.equal(r.head.records,70);
  // Acceptance time is not signed by the posting key. A different valid
  // timestamp in the last segment can pass an older boundary, but not the
  // independently retained full head.
  const other=structuredClone(f.segments);
  other.at(-1).records.at(-1).acceptedAt++;
  const alternative=verifySegments(f.genesis,other,first);
  assert.deepEqual(alternative.state,r.state);
  assert.notEqual(alternative.head.digest,r.head.digest);
  assert.throws(()=>verifySegments(f.genesis,other,r.head),/trusted segment boundary mismatch/);
  // The caller must keep the new independent pin after verification, and
  // use a separate trust/ordering mechanism to decide which suffix is valid.
  assert.throws(()=>verifySegments(f.genesis,f.segments.slice(0,1),r.head),/invalid segment count/);
});
