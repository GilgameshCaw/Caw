// Offline CAW #570: verify the entire durable receiver before returning an old receipt.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, copyFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Lab, makeCheckpoint, makeKeys, pq, signBytes, spki, wireSignature } from '../humbabacaw-pq-batch.mjs';
import { initializeReceiver, acceptStream } from '../humbabacaw-pq-sqlite-receiver.mjs';
import { initializeCallerPin, readCallerPin } from '../humbabacaw-pq-caller-pin.mjs';

const moduleURL = new URL('../humbabacaw-pq-caller-pin.mjs', import.meta.url).href;
const clock = 1_800_000_000_000, expires = clock + 60_000;
function childRead(receiver, caller, body) {
  const env = {...process.env}; delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {readReceiptWithCallerPin} from ${JSON.stringify(moduleURL)};
    const [receiver,caller] = process.argv.slice(1);
    console.log('RECEIPT '+JSON.stringify(await readReceiptWithCallerPin(receiver,caller,process.stdin)));
  `, receiver, caller], {input:body,encoding:'utf8',timeout:8000,env});
}
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'caw-receiver-integrity-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const good=join(dir,'good.sqlite'), bad=join(dir,'bad.sqlite'), caller=join(dir,'caller.sqlite');
  const key=makeKeys(pq), genesis={domain:'offline-receiver-integrity',account:'synthetic',initialKey:spki(key.publicKey)};
  const history={genesis,records:[]}, start=makeCheckpoint(history);
  initializeReceiver(good,history,start);
  const lab=new Lab(genesis.domain,genesis.account,key.publicKey);
  function wire(text,at) {
    const nonce=lab.snapshot().nonce, entries=[{nonce,text},{nonce:nonce+1,text:'鳥'}];
    const sig=signBytes(key.privateKey,lab.batchBytes(entries,expires));
    lab.postBatch({entries,expires,signature:sig},at);
    return Buffer.from(JSON.stringify({entries,expires,signature:wireSignature(sig)}));
  }
  const a=wire('original',clock), b=wire('extension',clock+1);
  const first=(await acceptStream(good,start,[a],clock)).checkpoint;
  const head=(await acceptStream(good,first,[b],clock+1)).checkpoint;
  initializeCallerPin(caller,first);
  copyFileSync(good,bad);
  return {good,bad,caller,first,head,a};
}
const cases=[
  ['changed suffix content', ledger=>{ledger.records[1].entries[0].text='modified';}, /signature/i],
  ['backdated suffix', ledger=>{ledger.records[1].acceptedAt=clock-1;}, /ledger time/i],
  ['unrecognized suffix operation', ledger=>{ledger.records[1].kind='other';}, /unknown operation/i],
  ['extra suffix record field', ledger=>{ledger.records[1].unexpected=true;}, /record shape/i],
];
for (const [name,mutate,error] of cases) {
  test('old receipt fails closed when durable receiver has '+name,async t=>{
    const f=await fixture(t);
    const db=new DatabaseSync(f.bad);
    try {
      const ledger=JSON.parse(db.prepare('SELECT ledger FROM state WHERE id=1').get().ledger);
      mutate(ledger);
      db.prepare('UPDATE state SET ledger=? WHERE id=1').run(JSON.stringify(ledger));
    } finally {db.close();}
    const original=[f.good,f.bad,f.caller].map(p=>[p,readFileSync(p)]);
    const failed=childRead(f.bad,f.caller,f.a);
    assert.ifError(failed.error);
    assert.equal(failed.status,1,failed.stderr);
    assert.match(failed.stderr + failed.stdout,error);
    assert.doesNotMatch(failed.stdout,/^RECEIPT /m);
    for (const [p,bytes] of original) assert.deepEqual(readFileSync(p),bytes);
    assert.deepEqual(readCallerPin(f.caller),f.first);
    const retry=childRead(f.good,f.caller,f.a);
    assert.ifError(retry.error);
    assert.equal(retry.status,0,retry.stderr);
    const result=JSON.parse(retry.stdout.split('\n').find(l=>l.startsWith('RECEIPT ')).slice(8));
    assert.deepEqual(result.receipt.checkpoint,f.first);
    assert.deepEqual(result.callerPin,f.head);
    assert.deepEqual(readCallerPin(f.caller),f.head);
    for (const [p,bytes] of original.slice(0,2)) assert.deepEqual(readFileSync(p),bytes);
  });
}
