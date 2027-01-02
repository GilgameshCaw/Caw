// Offline CAW #570 research. Reproduce: node --test humbabacaw-pq-stream-restart.mjs
// CAW documents validation before queuing an action; this exercises a synthetic
// receiver before recording acceptance, not the live API or EIP-712 protocol.
// See upstream docs/DATA_FLOW.md and solidity/contracts/CawActions.sol.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLabEnvelope } from './docs/humbabacaw-pq-stream-budget.mjs';
import { Lab, makeKeys, makeCheckpoint, recover, legacy, pq, signBytes, spki, wireSignature } from './humbabacaw-pq-batch.mjs';

const fields = (value, names) => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).length === names.length &&
  names.every(name => Object.hasOwn(value, name));

// history and pin are separately retained trusted synthetic inputs. Neither
// the clock value nor the acceptance kind comes from the streamed request.
// The caller would need atomic persistence and a serialized writer in a real
// service. This function returns a candidate and never mutates its inputs.
export async function proposeStreamedBatch(history, pin, source, acceptedAt) {
  const body = await readLabEnvelope('twoPostBatch', source);
  if (!fields(body, ['entries', 'expires', 'signature']) || !Array.isArray(body.entries) ||
      body.entries.length !== 2 || !Number.isSafeInteger(acceptedAt) || acceptedAt < 0 ||
      !Number.isSafeInteger(body.expires) || body.expires < 0) {
    throw new TypeError('invalid synthetic transport request');
  }
  recover(history, pin);
  const candidate = {
    genesis: history.genesis,
    records: [...history.records, { kind: 'post-batch', acceptedAt, ...body }],
  };
  const state = recover(candidate, pin);
  return { candidate, state, checkpoint: makeCheckpoint(candidate) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const clock = 1_800_000_000_000;
  const make = () => {
    const old = makeKeys(legacy), fresh = makeKeys(pq);
    const genesis = { domain: 'restart-fixture', account: 'sample', initialKey: spki(old.publicKey) };
    const lab = new Lab(genesis.domain, genesis.account, old.publicKey);
    const expires = clock + 60_000;
    const bytes = lab.rotationBytes(fresh.publicKey, expires);
    const authorization = signBytes(old.privateKey, bytes), proof = signBytes(fresh.privateKey, bytes);
    lab.rotate({ newPublicKey: fresh.publicKey, expires, authorization, proof }, clock);
    const history = { genesis, records: [{
      kind: 'rotate', acceptedAt: clock, expires, newKey: spki(fresh.publicKey),
      authorization: wireSignature(authorization), proof: wireSignature(proof),
    }] };
    const entries = [{ nonce: 1, text: '鳥' }, { nonce: 2, text: 'สวัสดี' }];
    const body = { entries, expires, signature: wireSignature(signBytes(fresh.privateKey, lab.batchBytes(entries, expires))) };
    return { history, pin: makeCheckpoint(history), body };
  };
  const wire = body => [Buffer.from(JSON.stringify(body))];
  test('bounded stream extends the authorized rotation; serialized restart reconstructs the exact state', async () => {
    const { history, pin, body } = make();
    const bytes = wire(body)[0];
    const result = await proposeStreamedBatch(history, pin, [bytes.subarray(0, 3), bytes.subarray(3)], clock + 1);
    const fresh = JSON.parse(JSON.stringify(result.candidate));
    assert.deepEqual(recover(fresh, result.checkpoint), result.state);
    assert.deepEqual(result.state, { account: 'sample', scheme: pq, epoch: 1, nonce: 3, posts: ['鳥', 'สวัสดี'] });
    assert.equal(history.records.length, 1);
  });
  test('a restarted verifier will not add the same signed batch again', async () => {
    const { history, pin, body } = make();
    const r = await proposeStreamedBatch(history, pin, wire(body), clock + 1);
    await assert.rejects(proposeStreamedBatch(JSON.parse(JSON.stringify(r.candidate)), r.checkpoint, wire(body), clock + 2), /noncontiguous/);
    assert.equal(r.candidate.records.length, 2);
  });
  test('acceptance time is supplied by the verifier and expiry is checked', async () => {
    const { history, pin, body } = make();
    await assert.rejects(proposeStreamedBatch(history, pin, wire({ ...body, acceptedAt: clock }), clock + 1), /transport request/);
    await assert.rejects(proposeStreamedBatch(history, pin, wire(body), body.expires + 1), /expiry/);
    assert.equal(history.records.length, 1);
  });
  test('the independently retained checkpoint must match the prior ledger', async () => {
    const { history, body } = make();
    const { pin: unrelated } = make();
    await assert.rejects(proposeStreamedBatch(history, unrelated, wire(body), clock + 1), /checkpoint/);
    assert.equal(history.records.length, 1);
  });
  test('an uncompleted stream has no candidate to persist', async () => {
    const { history, pin, body } = make();
    async function* interrupted() { yield wire(body)[0].subarray(0, 32); throw Error('synthetic interruption'); }
    await assert.rejects(proposeStreamedBatch(history, pin, interrupted(), clock + 1), /synthetic interruption/);
    assert.deepEqual(makeCheckpoint(history), pin);
  });
}
