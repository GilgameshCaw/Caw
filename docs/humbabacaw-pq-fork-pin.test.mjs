// Offline CAW #570: an authenticated caller pin rejects a valid divergent local history.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Lab, makeCheckpoint, makeKeys, pq, signBytes, spki, wireSignature } from '../humbabacaw-pq-batch.mjs';
import { acceptStream, initializeReceiver, inspectReceiver } from '../humbabacaw-pq-sqlite-receiver.mjs';
import { initializeCallerPin, readCallerPin, readReceiptWithCallerPin } from '../humbabacaw-pq-caller-pin.mjs';

const clock = 1_800_000_000_000, expires = clock + 60_000;
const callerModule = new URL('../humbabacaw-pq-caller-pin.mjs', import.meta.url).href;
function readChild(receiver, caller, body) {
  const env = {...process.env}; delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {readReceiptWithCallerPin} from ${JSON.stringify(callerModule)};
    const [receiver,caller] = process.argv.slice(1);
    const result = await readReceiptWithCallerPin(receiver,caller,process.stdin);
    console.log('RECEIPT '+JSON.stringify(result));
  `, receiver, caller], {input:body, encoding:'utf8', timeout:8000, env});
}
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'caw-fork-pin-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const left=join(dir,'left.sqlite'), right=join(dir,'right.sqlite'), caller=join(dir,'caller.sqlite');
  const key=makeKeys(pq), genesis={domain:'synthetic-fork',account:'synthetic',initialKey:spki(key.publicKey)};
  const history={genesis,records:[]}, start=makeCheckpoint(history);
  initializeReceiver(left,history,start);
  initializeReceiver(right,history,start);
  initializeCallerPin(caller,start);
  const a = new Lab(genesis.domain,genesis.account,key.publicKey);
  const b = new Lab(genesis.domain,genesis.account,key.publicKey);
  function request(lab,text,at) {
    const nonce=lab.snapshot().nonce, entries=[{nonce,text},{nonce:nonce+1,text:text+' second'}];
    const signature=signBytes(key.privateKey,lab.batchBytes(entries,expires));
    lab.postBatch({entries,expires,signature},at);
    return Buffer.from(JSON.stringify({entries,expires,signature:wireSignature(signature)}));
  }
  const common=request(a,'common',clock), parsed=JSON.parse(common);
  b.postBatch({...parsed,signature:Buffer.from(parsed.signature,'base64url')},clock);
  const first=await acceptStream(left,start,[common],clock);
  assert.deepEqual((await acceptStream(right,start,[common],clock)).checkpoint,first.checkpoint);
  const l=request(a,'left',clock+1), r=request(b,'right',clock+1);
  const lHead=(await acceptStream(left,first.checkpoint,[l],clock+1)).checkpoint;
  const rHead=(await acceptStream(right,first.checkpoint,[r],clock+1)).checkpoint;
  const ext=request(b,'right extension',clock+2);
  const rExtended=(await acceptStream(right,rHead,[ext],clock+2)).checkpoint;
  assert.notEqual(lHead.digest,rHead.digest);
  assert.equal(lHead.count,rHead.count);
  assert.deepEqual(inspectReceiver(right,first.checkpoint).checkpoint,rExtended);
  return {left,right,caller,start,first,lHead,rHead,rExtended,common,l,r,ext};
}
test('a longer, valid same-genesis divergent ledger cannot advance a pinned caller',async t=>{
  const f=await fixture(t);
  assert.deepEqual((await readReceiptWithCallerPin(f.left,f.caller,[f.l])).callerPin,f.lHead);
  const before=[f.left,f.right,f.caller].map(p=>[p,readFileSync(p)]);
  for(const req of [f.common,f.r,f.ext]) {
    const child=readChild(f.right,f.caller,req);
    assert.ifError(child.error);
    assert.equal(child.status,1,child.stderr);
    assert.match(child.stderr + child.stdout,/ledger differs from trusted checkpoint/);
    assert.doesNotMatch(child.stdout,/^RECEIPT /m);
    assert.deepEqual(readCallerPin(f.caller),f.lHead);
    for(const [p,bytes] of before) assert.deepEqual(readFileSync(p),bytes);
  }
  const known=readChild(f.left,f.caller,f.common);
  assert.ifError(known.error);
  assert.equal(known.status,0,known.stderr);
  const result=JSON.parse(known.stdout.split('\n').find(l=>l.startsWith('RECEIPT ')).slice(8));
  assert.deepEqual(result.receipt.checkpoint,f.first.checkpoint);
  assert.deepEqual(result.callerPin,f.lHead);
});
test('a common-prefix pin alone cannot distinguish two valid future branches',async t=>{
  const f=await fixture(t);
  await readReceiptWithCallerPin(f.left,f.caller,[f.l]);
  const separate=f.caller+'.common';
  initializeCallerPin(separate,f.first.checkpoint);
  const before=readFileSync(f.right);
  const result=await readReceiptWithCallerPin(f.right,separate,[f.r]);
  assert.deepEqual(result.receipt.checkpoint,f.rHead);
  assert.deepEqual(result.callerPin,f.rExtended);
  assert.deepEqual(readCallerPin(f.caller),f.lHead);
  assert.deepEqual(readFileSync(f.right),before);
});
