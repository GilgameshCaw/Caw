'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {loadZkExecutedSlotsImports} = require('./loadSource.cjs');

const tree = process.env.CAW_TEST_ROOT ?? path.resolve(__dirname, '../../..');
const helperImports = loadZkExecutedSlotsImports(path.join(tree, 'client'));
const {stripTypeScriptTypes} = require('node:module');
const field = {int: () => field, positive: () => field, optional: () => field, default: () => field};
const zod = {z: {object: () => ({parse: value => ({redisUrl: 'redis://127.0.0.1:6379', ...value})}), number: () => field, string: () => field}};
const ts = {
  ModuleKind: {CommonJS: 1}, ScriptTarget: {ES2022: 1},
  transpileModule(source) {
    const names = [];
    const outputText = stripTypeScriptTypes(source)
      .replace(/^import\s+(.*?)\s+from\s+(['"])(.*?)\2;?[^\S\n]*$/gm, (_, bindings, quote, id) => {
        const ref = 'require(' + JSON.stringify(id) + ')';
        if (bindings.startsWith('{')) return 'const ' + bindings.replace(/ as /g, ': ') + ' = ' + ref + ';';
        const [name, rest] = bindings.split(/,\s*(?=\{)/);
        return 'const ' + name + ' = ' + ref + '.default ?? ' + ref + ';' +
          (rest ? 'const ' + rest + ' = ' + ref + ';' : '');
      })
      .replace(/^export (default )?(const|(?:async )?function) (\w+)/gm, (_, def, kind, name) => {
        names.push((def ? 'default: ' : '') + name);
        return kind + ' ' + name;
      }) + '\nObject.assign(exports, {' + names.join(', ') + '});';
    return {outputText};
  },
};
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return {promise, resolve, reject};
}

function setup({startBlock = 90, connect, getLogs} = {}) {
  const scanCalls = [];
  const timers = new Set();
  const retry = deferred();
  let retryStarts = 0;
  let disconnects = 0;
  let marked = 0;
  let heads = 0;
  let polls = 0;
  const addresses = {
    CAW_ACTIONS_ADDRESS: 'mock-sig',
    CAW_ACTIONS_ERC1271_ADDRESS: 'mock-sibling',
  };
  const provider = {
    async getBlockNumber() {heads++; return 100;},
    async getLogs(range) {
      scanCalls.push(range);
      return getLogs ? getLogs(range, scanCalls.length) : [];
    },
  };
  const ethers = {
    Interface: class {
      getEvent(name) {return {topicHash: name};}
    },
    Contract: class {
      interface = new ethers.Interface();
      filters = {ActionsProcessed: () => 'mock-filter'};
      async queryFilter() {polls++; return [];}
    },
  };
  const rpc = {
    getL2WsRpcUrl: () => '',
    getL2HttpRpcUrls: () => ['mock://no-network'],
    makeVerifiedFallbackJsonRpcProvider: async () => provider,
  };
  const prisma = {
    async $connect() {if (connect) await connect;},
    async $disconnect() {disconnects++;},
    rawEvent: {async findFirst() {return null;}},
    chainData: {async findUnique() {return null;}, async upsert() {marked++;}},
  };
  const mockRetry = (_ms, _value, {signal} = {}) => {
    retryStarts++;
    if (!signal) return retry.promise;
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, {once: true});
      retry.promise.then(resolve, reject);
    });
  };
  const mocks = {
    ...helperImports,
    ethers, zod, ioredis: class {}, '../../Service': {},
    '../../abi/addresses': addresses,
    '../../prismaClient': {prisma},
    '../../utils/rpcProvider': rpc,
    '../../utils/networkId': {getNetworkId: () => '1'},
    '../../utils/indexerHealth': {recordIndexerProgress() {}},
    '../../utils/packActions': {},
    '../../utils/trace': {},
    '../../tools/delay': mockRetry,
    'node:timers/promises': {setTimeout: mockRetry},
    smltxt: {},
    './utils': {},
  };
  function load(rel) {
    const src = fs.readFileSync(path.join(tree, 'client/src', rel), 'utf8');
    const code = ts.transpileModule(src, {
      compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
    }).outputText;
    const module = {exports: {}};
    const noop = () => {};
    vm.runInNewContext(code, {
      exports: module.exports,
      require(id) {
        assert(Object.hasOwn(mocks, id), 'unexpected dependency ' + id);
        return mocks[id];
      },
      process: {env: {L2_LOG_CHUNK_BLOCKS: '4'}},
      console: {log: noop, warn: noop, error: noop},
      AbortController,
      setTimeout(fn) {timers.add(fn); return fn;},
      clearTimeout(fn) {timers.delete(fn);},
    }, {filename: rel});
    return module.exports;
  }
  mocks['../../utils/chunkedLogs'] = load('utils/chunkedLogs.ts');
  mocks['./listenForRawEvents'] = load('services/RawEventsGatherer/listenForRawEvents.ts');
  const {rawEventsGathererService} = load('services/RawEventsGatherer/index.ts');
  const service = rawEventsGathererService.start({
    chainId: 84532, networkId: 1, rpcUrl: 'mock://no-network', startBlock,
  }, {declareLoop() {}, heartbeat() {}, heartbeatDegraded() {}});
  return {service, timers, scanCalls, retry, stats: () => ({heads, polls, marked, disconnects, retryStarts})};
}

test('stop during startup connects no scanner and drains before disconnect', async () => {
  const connected = deferred();
  const h = setup({connect: connected.promise});
  const stopped = h.service.stop();
  await flush();
  const disconnectedEarly = h.stats().disconnects;
  connected.resolve();
  await stopped;
  await h.service.started;
  await flush();
  assert.equal(disconnectedEarly, 0);
  assert.equal(h.stats().heads, 0);
  assert.equal(h.stats().disconnects, 1);
  assert.equal(h.timers.size, 0);
});

test('stop waits for the active history RPC and skips later windows and the sibling', async () => {
  const held = deferred();
  const h = setup({getLogs: (_, number) => number === 1 ? held.promise : []});
  await flush();
  assert.equal(h.scanCalls.length, 1);
  const stopped = h.service.stop();
  await flush();
  const disconnectedEarly = h.stats().disconnects;
  held.resolve([]);
  await stopped;
  await h.service.started;
  await flush();
  assert.equal(disconnectedEarly, 0);
  assert.equal(h.scanCalls.length, 1);
  assert.equal(h.stats().marked, 0);
  assert.equal(h.stats().polls, 0);
  assert.equal(h.timers.size, 0);
});

test('stop interrupts a historical retry delay without another RPC', async () => {
  const h = setup({
    startBlock: 100,
    getLogs: (_, number) => {if (number === 1) throw new Error('mock scan failed'); return [];},
  });
  await flush();
  assert.equal(h.stats().retryStarts, 1);
  const stopped = h.service.stop();
  let drained = false;
  stopped.then(() => {drained = true;});
  await flush();
  const stoppedWithoutRetry = drained && h.stats().heads === 1 && h.timers.size === 0;
  h.retry.resolve();
  await stopped;
  await h.service.started;
  await flush();
  assert.equal(stoppedWithoutRetry, true);
  assert.equal(h.scanCalls.length, 1);
  assert.equal(h.stats().marked, 0);
});

test('normal startup scans both contracts, records history and schedules polling', async () => {
  const h = setup();
  await h.service.started;
  await flush();
  assert.deepEqual([...new Set(h.scanCalls.map(r => r.address))], ['mock-sig', 'mock-sibling']);
  assert.equal(h.stats().marked, 1);
  assert.equal(h.stats().heads, 2);
  assert.equal(h.timers.size, 1);
  await h.service.stop();
  assert.equal(h.stats().disconnects, 1);
  assert.equal(h.timers.size, 0);
});

test('stop prevents the second split-range request after the first half returns', async () => {
  const firstHalf = deferred();
  const h = setup({getLogs: (_, number) => {
    if (number === 1) throw new Error('mock provider range cap');
    return number === 2 ? firstHalf.promise : [];
  }});
  await flush();
  assert.equal(h.scanCalls.length, 2);
  const stopped = h.service.stop();
  firstHalf.resolve([]);
  await stopped;
  await h.service.started;
  await flush();
  assert.equal(h.scanCalls.length, 2);
  assert.equal(h.stats().marked, 0);
  assert.equal(h.timers.size, 0);
});
