'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = process.env.CAW_TEST_SOURCE ?? join(__dirname, '../../src/services/InstanceRegistryService/index.ts');
const {stripTypeScriptTypes} = require('node:module');
const zod = {z: {
  object: () => ({parse: config => config}),
  string: () => schema,
  number: () => schema,
}};
const schema = {int: () => schema, positive: () => schema, optional: () => schema};
const exportsList = [];
const stripped = stripTypeScriptTypes(fs.readFileSync(source, 'utf8'));
const compiled = stripped
  .replace(/^import '([^']+)'[^\S\n]*$/gm, (_, id) => 'require(' + JSON.stringify(id) + ')')
  .replace(/^import \{([^}]+)\} from '([^']+)'[^\S\n]*$/gm,
    (_, names, id) => 'const {' + names + '} = require(' + JSON.stringify(id) + ')')
  .replace(/^export (const|function) (\w+)/gm, (_, kind, name) => {
    exportsList.push(name);
    return kind + ' ' + name;
  }) + '\nObject.assign(exports, {' + exportsList.join(',') + '});';
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return {promise, resolve, reject};
}

function setup(t, {startup, canRegister = false} = {}) {
  const ticks = new Set();
  const replies = canRegister ? [new Error("startup refresh unavailable")] : [42];
  let registrations = 0;
  let requests = 0;
  const provider = {
    async getBlockNumber() {
      requests++;
      const reply = replies.length ? replies.shift() : 42;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  const mocks = {
    zod,
    '../../Service': {},
    'dotenv/config': {},
    ethers: {
      Contract: class {},
      Interface: class { getEvent(name) { return {topicHash: name}; } },
    },
    '../../utils/rpcProvider': {
      getL1HttpRpcUrls: () => [],
      makeVerifiedFallbackJsonRpcProvider: async () => startup ? await startup : provider,
    },
    '../../utils/signer': {getValidatorSigner: () => canRegister ? {asEthersSigner() { return {}; }, getAddress() { registrations++; return "mock-validator"; }} : null},
    '../../utils/chunkedLogs': {
      async findContractDeployBlock() { return 40; },
      async scanLogsBackward() { return []; },
    },
    '../../abi/generated': {cawNetworkManagerAbi: []},
    '../../abi/addresses': {NETWORK_MANAGER_ADDRESS: 'mock-address'},
    '../../api/util/ssrfGuard': {isSafePublicUrl: async () => true},
    '../../utils/networkId': {getNetworkId: () => 1},
  };
  const module = {exports: {}};
  const noop = () => {};
  vm.runInNewContext(compiled, {
    exports: module.exports,
    require(id) {
      assert(Object.hasOwn(mocks, id), 'unexpected dependency ' + id);
      return mocks[id];
    },
    console: {log: noop, warn: noop, error: noop},
    process: {env: {}},
    setInterval(fn) { ticks.add(fn); return fn; },
    clearInterval(fn) { ticks.delete(fn); },
  }, {filename: source});
  const service = module.exports.instanceRegistryService.start({l1RpcUrl: 'mock://offline', apiUrl: 'https://mock.invalid'}, {});
  t.after(service.stop);
  return {service, provider, queue: replies, ticks, requests: () => requests, registrations: () => registrations,
    tick: () => { for (const callback of ticks) callback(); }};
}

test('a slow poll blocks other timer ticks and the next poll resumes afterward', async t => {
  const state = setup(t);
  await state.service.started;
  const pending = deferred();
  state.queue.push(pending.promise);
  state.tick();
  state.tick();
  state.tick();
  const during = state.requests();
  pending.resolve(42);
  await flush();
  state.tick();
  await flush();
  assert.equal(during, 2, 'startup and one periodic request expected');
  assert.equal(state.requests(), 3);
});

test('a rejected RPC releases the guard for a later poll', async t => {
  const state = setup(t);
  await state.service.started;
  const pending = deferred();
  state.queue.push(pending.promise);
  state.tick();
  pending.reject(new Error('mock RPC rejected'));
  await flush();
  state.tick();
  await flush();
  assert.equal(state.requests(), 3);
});

test('a stop during provider startup leaves no timer or discovery request', async t => {
  const startup = deferred();
  const state = setup(t, {startup: startup.promise});
  await state.service.stop();
  startup.resolve(state.provider);
  await state.service.started;
  assert.equal(state.ticks.size, 0);
  assert.equal(state.requests(), 0);
});

test('stopping during the first successful periodic refresh skips follow-up registration', async t => {
  const state = setup(t, { canRegister: true })
  await state.service.started
  assert.equal(state.registrations(), 0)

  const pending = deferred()
  state.queue.push(pending.promise)
  state.tick()
  assert.equal(state.requests(), 2)
  await state.service.stop()
  pending.resolve(42)
  await flush()
  assert.equal(state.registrations(), 0)
  assert.equal(state.ticks.size, 0)
})

test('a successful periodic refresh retries registration when still running', async t => {
  const state = setup(t, { canRegister: true })
  await state.service.started
  assert.equal(state.registrations(), 0)
  state.tick()
  await flush()
  assert.equal(state.registrations(), 1)
})
