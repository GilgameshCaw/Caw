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

function setup({startBlock = 90, connect, getLogs, failLookup, failAlways} = {}) {
  const scanCalls = [];
  const timers = new Set();
  const retry = deferred();
  let retryStarts = 0;
  let disconnects = 0;
  let marked = 0;
  let heads = 0;
  let polls = 0;
  const reads = [];
  const writes = [];
  const published = [];
  const rows = [];
  const lookup = (kind, hash) => {
    const key = kind + ':' + hash;
    reads.push(key);
    if (key === failLookup && (failAlways || reads.filter(read => read === key).length === 1)) {
      throw new Error('mock transient RPC failure');
    }
  };
  const addresses = {
    CAW_ACTIONS_ADDRESS: 'mock-sig',
    CAW_ACTIONS_ERC1271_ADDRESS: 'mock-sibling',
  };
  const provider = {
    async getTransaction(hash) {lookup('tx', hash); return {data: '0x01'};},
    async getTransactionReceipt(hash) {lookup('receipt', hash); return {logs: []};},
    async getBlockNumber() {heads++; return 100;},
    async getLogs(range) {
      scanCalls.push(range);
      return getLogs ? getLogs(range, scanCalls.length) : [];
    },
  };
  const ethers = {
    Interface: class {
      parseTransaction() {return {name: 'processActions', args: {packedActions: '0x01'}};}
      getEvent(name) {return {topicHash: name};}
    },
    keccak256: () => '0xaa',
    getBytes: () => [],
    toUtf8Bytes: () => [],
    concat: parts => parts.flat(),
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
    rawEvent: {
      async count() {return rows.length;},
      async findFirst({select}) {return select?.id ? rows.at(-1) : null;},
      async createMany({data}) {
        for (const entry of data) {
          writes.push(entry.transactionHash);
          if (!rows.some(row => row.transactionHash === entry.transactionHash)) {
            rows.push({id: rows.length + 1, ...entry});
          }
        }
      },
      async findMany({where}) {return rows.filter(row => row.id > where.id.gt);},
    },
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
    ethers, zod, ioredis: class {async publish(_channel, id) {published.push(id);}}, '../../Service': {},
    '../../abi/addresses': addresses,
    '../../prismaClient': {prisma},
    '../../utils/rpcProvider': rpc,
    '../../utils/networkId': {getNetworkId: () => '1'},
    '../../utils/indexerHealth': {recordIndexerProgress() {}},
    '../../utils/packActions': {unpackActions: () => [{senderId: 1, cawonce: 1, text: ''}]},
    '../../utils/trace': {span: (_name, _attrs, run) => run()},
    '../../tools/delay': mockRetry,
    'node:timers/promises': {setTimeout: mockRetry},
    smltxt: {},
    './utils': {convertBigIntsToStrings: data => data},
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
  return {service, timers, scanCalls, retry, reads, writes, published, stats: () => ({heads, polls, marked, disconnects, retryStarts})};
}

const logs = ({ address, fromBlock }) => address === 'mock-sig' && fromBlock === 90
  ? ['first', 'second'].map((transactionHash, index) => ({
      address, blockNumber: 90 + index, index: 0, transactionHash, topics: [],
    }))
  : [];

for (const kind of ['tx', 'receipt']) {
  test('a failed ' + kind + ' lookup retries without replaying the first event', async () => {
    const h = setup({ getLogs: logs, failLookup: kind + ':second' });
    const started = h.service.started;
    started.catch(() => {});
    await flush();
    const windows = h.scanCalls.length;
    const waits = h.stats().retryStarts;
    h.retry.resolve();
    await started;
    await flush();
    assert.equal(waits, 1);
    assert.equal(h.scanCalls.length, windows);
    assert.deepEqual(h.writes, ['first', 'second']);
    assert.deepEqual(h.published, ['1', '2']);
    assert.equal(h.reads.filter(key => key === kind + ':second').length, 2);
    assert.equal(h.stats().marked, 1);
    assert.ok(h.stats().polls > 0);
    assert.equal(h.timers.size, 1);
    await h.service.stop();
  });
}

test('persistent lookup failure stops after one retry and does not mark history complete', async () => {
  const h = setup({ getLogs: logs, failLookup: 'tx:second', failAlways: true });
  const rejected = assert.rejects(h.service.started, /Could not fetch\/parse packedActions/);
  rejected.catch(() => {});
  await flush();
  h.retry.resolve();
  await rejected;
  assert.equal(h.reads.filter(key => key === 'tx:second').length, 2);
  assert.deepEqual(h.writes, ['first']);
  assert.equal(h.stats().marked, 0);
  assert.equal(h.timers.size, 0);
  await h.service.stop();
});

{
  test('#515 stops during the lookup backoff without a second request or live polling', async () => {
    const h = setup({ getLogs: logs, failLookup: 'receipt:second' });
    await flush();
    assert.equal(h.stats().retryStarts, 1);
    await h.service.stop();
    await h.service.started;
    assert.deepEqual(h.writes, ['first']);
    assert.equal(h.reads.filter(key => key === 'receipt:second').length, 1);
    assert.equal(h.stats().disconnects, 1);
    assert.equal(h.stats().marked, 0);
    assert.equal(h.stats().polls, 0);
    assert.equal(h.timers.size, 0);
  });
}
