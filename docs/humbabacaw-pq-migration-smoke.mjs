// Offline CAW research fixture. Node.js 24.22.3; no RPC or wallet required.
// Run: node --test docs/humbabacaw-pq-migration-smoke.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,verify,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('legacy -> ML-DSA-65 -> two signed posts; exact retry survives restart',t=>{
  const old=generateKeyPairSync('ec',{namedCurve:'secp256k1'});
  const pq=generateKeyPairSync('ml-dsa-65');
  const bytes=(...x)=>Buffer.from(JSON.stringify(['CAW-OFFLINE-SMOKE',1,'fixture-only',...x]));
  const legacy=bytes('post',0,1,'before');
  assert.ok(verify('sha256',legacy,old.publicKey,sign('sha256',legacy,old.privateKey)));
  const rotation=bytes('rotate',0,2,pq.publicKey.export({type:'spki',format:'der'}).toString('base64url'));
  assert.ok(verify('sha256',rotation,old.publicKey,sign('sha256',rotation,old.privateKey)));
  assert.ok(verify(null,rotation,pq.publicKey,sign(null,rotation,pq.privateKey)));
  const entries=[[3,'after A'],[4,'after B']];
  const wire=bytes('batch',1,entries);
  const signature=sign(null,wire,pq.privateKey);
  assert.ok(verify(null,wire,pq.publicKey,signature));
  assert.equal(verify(null,bytes('batch',1,[[3,'changed'],entries[1]]),pq.publicKey,signature),false);
  const receipt=createHash('sha256').update(wire).update(signature).digest('hex');
  const dir=mkdtempSync(join(tmpdir(),'caw-pq-smoke-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const dbpath=join(dir,'fixture.db');
  let db=new DatabaseSync(dbpath);
  try {
    db.exec("CREATE TABLE posts(n INTEGER PRIMARY KEY, body TEXT); CREATE TABLE state(epoch INTEGER, next INTEGER, receipt TEXT); INSERT INTO posts VALUES(1,'before'); INSERT INTO state VALUES(1,3,NULL)");
  } finally{db.close();}
  function submit(){
    const state=db.prepare('SELECT * FROM state').get();
    assert.equal(state.epoch,1);
    if(state.receipt===receipt) return receipt;
    assert.deepEqual(entries.map(([n])=>n),[state.next,state.next+1]);
    assert.ok(verify(null,wire,pq.publicKey,signature));
    db.exec('BEGIN IMMEDIATE');
    try {
      for(const row of entries) db.prepare('INSERT INTO posts VALUES(?,?)').run(...row);
      db.prepare('UPDATE state SET next=?, receipt=?').run(5,receipt);
      db.exec('COMMIT');
    } catch(e){db.exec('ROLLBACK');throw e;}
    return receipt;
  }
  db=new DatabaseSync(dbpath);
  try{assert.equal(submit(),receipt);} finally{db.close();}
  db=new DatabaseSync(dbpath);
  try{
    assert.equal(submit(),receipt);
    assert.deepEqual(db.prepare('SELECT body FROM posts ORDER BY n').all().map(x=>x.body),['before','after A','after B']);
  } finally{db.close();}
});
