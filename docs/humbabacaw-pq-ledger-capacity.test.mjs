// Offline CAW #570: the 64-record lab limit must not corrupt durable receipts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Lab, makeCheckpoint, makeKeys, legacy, pq, signBytes, spki, wireSignature } from '../humbabacaw-pq-batch.mjs';
import { acceptStream, initializeReceiver, inspectReceiver } from '../humbabacaw-pq-sqlite-receiver.mjs';
import { initializeCallerPin, readCallerPin } from '../humbabacaw-pq-caller-pin.mjs';

test('mixed ledger at capacity refuses a valid next batch and preserves historical readback after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'caw-capacity-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const receiver=join(dir,'receiver.sqlite'), caller=join(dir,'caller.sqlite');
  const old=makeKeys(legacy), next=makeKeys(pq);
  const genesis={domain:'offline-ledger-capacity',account:'synthetic',initialKey:spki(old.publicKey)};
  const lab=new Lab(genesis.domain,genesis.account,old.publicKey);
  const at=1_800_000_000_000, expires=at+60_000;
  const text='Before migration';
  const signature=signBytes(old.privateKey,lab.postBytes(text,expires));
  lab.post({text,expires,signature},at);
  const rotation=lab.rotationBytes(next.publicKey,expires);
  const authorization=signBytes(old.privateKey,rotation), proof=signBytes(next.privateKey,rotation);
  lab.rotate({newPublicKey:next.publicKey,expires,authorization,proof},at+1);
  const history={genesis,records:[
    {kind:'post',text,expires,acceptedAt:at,signature:wireSignature(signature)},
    {kind:'rotate',newKey:spki(next.publicKey),expires,acceptedAt:at+1,
      authorization:wireSignature(authorization),proof:wireSignature(proof)}
  ]};
  function batch(index) {
    const nonce=lab.snapshot().nonce, entries=[{nonce,text:'post '+index},{nonce:nonce+1,text:'鳥'}];
    const sig=signBytes(next.privateKey,lab.batchBytes(entries,expires));
    lab.postBatch({entries,expires,signature:sig},at+index);
    const body={entries,expires,signature:wireSignature(sig)};
    return {body,wire:Buffer.from(JSON.stringify(body))};
  }
  let first;
  // Two migration records plus 61 batches = 63 records, not 63 posts.
  for (let i=2;i<=62;i++) {
    const b=batch(i);
    history.records.push({kind:'post-batch',acceptedAt:at+i,...b.body});
    if(i===2) first={wire:b.wire,checkpoint:makeCheckpoint(history)};
  }
  const anchor=makeCheckpoint(history);
  assert.equal(anchor.count,63);
  initializeReceiver(receiver,history,anchor);
  initializeCallerPin(caller,first.checkpoint);
  const last=batch(63);
  const head=await acceptStream(receiver,anchor,[last.wire],at+63);
  assert.equal(head.checkpoint.count,64);
  assert.equal(head.state.nonce,126);
  assert.equal(head.state.posts.length,125);
  const rejected=batch(64); // Signed at the correct next nonce and still unexpired.
  const saved=[receiver,caller].map(p=>[p,readFileSync(p)]);
  await assert.rejects(acceptStream(receiver,head.checkpoint,[rejected.wire],at+64),/invalid record count/);
  for(const [p,bytes] of saved) assert.deepEqual(readFileSync(p),bytes);
  assert.deepEqual(inspectReceiver(receiver,head.checkpoint),head);
  assert.deepEqual(readCallerPin(caller),first.checkpoint);
  const moduleURL=new URL('../humbabacaw-pq-caller-pin.mjs',import.meta.url).href;
  const env={...process.env}; delete env.NODE_TEST_CONTEXT;
  const code=`
    import {readReceiptWithCallerPin} from ${JSON.stringify(moduleURL)};
    const [receiver,caller]=process.argv.slice(1);
    console.log('RECEIPT '+JSON.stringify(await readReceiptWithCallerPin(receiver,caller,process.stdin)));
  `;
  const run=wire=>{
    const child=spawnSync(process.execPath,['--input-type=module','-e',code,receiver,caller],
      {input:wire,encoding:'utf8',timeout:10000,env});
    assert.ifError(child.error);
    assert.equal(child.status,0,child.stderr);
    return JSON.parse(child.stdout.split('\n').find(l=>l.startsWith('RECEIPT ')).slice(8));
  };
  assert.equal(run(rejected.wire),null);
  for(const [p,bytes] of saved) assert.deepEqual(readFileSync(p),bytes);
  const result=run(first.wire);
  assert.equal(result.receipt.sequence,3);
  assert.deepEqual(result.receipt.checkpoint,first.checkpoint);
  assert.deepEqual(result.callerPin,head.checkpoint);
  assert.deepEqual(readCallerPin(caller),head.checkpoint);
  assert.deepEqual(readFileSync(receiver),saved[0][1]);
});
