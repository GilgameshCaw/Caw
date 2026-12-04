const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { format } = require('node:util');
const { join } = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const ts = require('typescript');

const source = process.env.CAW_TEST_SUPERVISOR ?? join(__dirname, '../../src/runServices.ts');

async function startupFailureLog(error) {
  const { outputText } = ts.transpileModule(readFileSync(source, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const mod = { exports: {} };
  let finishLogging;
  const logged = new Promise(resolve => { finishLogging = resolve; });
  const testConsole = { error: (...args) => finishLogging(format(...args)) };
  const mockRequire = name => {
    if (name === 'node:process') return { on() {} };
    if (name === 'zod') return require('zod');
    if (name === './tools/delay') return () => new Promise(() => {});
    if (name.startsWith('./services/')) {
      return new Proxy({}, {
        get: (_, serviceExport) => ({
          name: serviceExport,
          validateConfig: () => [],
          start: () => ({ started: Promise.reject(error), stop: async () => {} }),
        }),
      });
    }
    throw new Error('Unexpected supervisor import: ' + name);
  };
  compileFunction(outputText, ['require', 'exports', 'module', 'console'], { filename: source })(
    mockRequire, mod.exports, mod, testConsole,
  );
  mod.exports.default([{ service: 'actionProcessorService', instance: 'ActionProcessor' }]);
  return logged;
}

test('the startup retry log retains the Redis authentication diagnosis without AUTH arguments', async () => {
  const error = Object.assign(new Error('ERR invalid credentials for fixture_user'), {
    command: { name: 'auth', args: ['fixture_user', 'fixture_password'] },
  });
  const log = await startupFailureLog(error);
  assert.doesNotMatch(log, /fixture_user|fixture_password/);
  assert.match(log, /Starting ActionProcessor failed, retrying in 1000ms/);
  assert.match(log, /Redis authentication failed/);
});

test('a Redis authentication rejection without command metadata is also redacted', async () => {
  const log = await startupFailureLog(new Error('NOAUTH Authentication required for fixture_user'));
  assert.doesNotMatch(log, /fixture_user/);
  assert.match(log, /Redis authentication failed/);
});

test('unrelated startup errors retain their diagnostic details', async () => {
  const log = await startupFailureLog(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
  assert.match(log, /connection refused/);
  assert.match(log, /ECONNREFUSED/);
});

test('real Redis authentication rejection is redacted by the supervisor', {
  skip: !process.env.CAW_TEST_REDIS_SOCKET,
}, async () => {
  const Redis = require('ioredis');
  const subscriber = new Redis({
    path: process.env.CAW_TEST_REDIS_SOCKET,
    username: 'fixture_user',
    password: 'fixture_password',
    lazyConnect: true,
    retryStrategy: () => null,
  });
  subscriber.on('error', () => {});
  try {
    const error = await subscriber.subscribe('raws').then(
      () => assert.fail('Redis unexpectedly accepted the invalid password'),
      reason => reason,
    );
    assert.match(error.message, /^WRONGPASS/);
    const log = await startupFailureLog(error);
    assert.doesNotMatch(log, /fixture_user|fixture_password/);
    assert.match(log, /Redis authentication failed/);
  } finally {
    subscriber.disconnect();
  }
});
