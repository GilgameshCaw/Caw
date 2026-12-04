'use strict';

const assert = require('node:assert/strict');
const {join, resolve} = require('node:path');
const test = require('node:test');
const {loadSource} = require('./loadSource.cjs');

const source = join(process.env.CAW_TEST_ROOT ?? resolve(__dirname, '../../..'), 'client/src/utils/txQueueFailure.ts');

function setup(batchId = null) {
  const initial = {queue: 'processing', post: 'PENDING', scheduled: 'published'};
  const persisted = {...initial};
  const notifications = [];
  let failScheduled = false;
  const {markTxQueueFailed} = loadSource(source, {
    '../services/CountManager': {countManager: {}},
    './decompressActionText': {},
    './sanitizeFailureReason': {sanitizeFailureReason: () => 'Send failed'},
    '../services/NotificationService': {
      async createNotificationWithGroup(_db, message) {
        notifications.push({group: message.groupKey, queueStatus: persisted.queue, postStatus: persisted.post});
      },
    },
  });
  function database(state) {
    return {
      txQueue: {
        async findUnique() {return {batchId};},
        async update({data}) {state.queue = data.status; return {batchId};},
      },
      caw: {async updateMany({data}) {state.post = data.status; return {count: 1};}},
      scheduledCaw: {async updateMany({data}) {
        if (failScheduled) throw new Error('mock scheduled update failed');
        state.scheduled = data.status;
        return {count: 1};
      }},
      async $queryRaw() {},
      notification: {async findFirst() {return notifications.length ? {id: 1} : null;}},
    };
  }
  const db = {
    ...database(persisted),
    async $transaction(fn) {
      const pending = {...persisted};
      const result = await fn(database(pending));
      Object.assign(persisted, pending);
      return result;
    },
  };
  return {
    initial, persisted, notifications,
    failScheduledUpdate(value) {failScheduled = value;},
    run(reason = 'mock permanent failure') {
      return markTxQueueFailed(db, 1, reason, 8, {actionType: 0, cawonce: 0});
    },
  };
}

test('a failed optimistic update leaves all state eligible for a later retry', async () => {
  const s = setup();
  s.failScheduledUpdate(true);
  let failure;
  try { await s.run(); } catch (error) { failure = error; }
  assert.deepEqual(s.persisted, s.initial, 'queue and post must roll back with scheduled update');
  assert.match(failure?.message ?? '', /mock scheduled update failed/);
  assert.equal(s.notifications.length, 0);
  s.failScheduledUpdate(false);
  await s.run();
  assert.deepEqual(s.persisted, {queue: 'failed', post: 'FAILED', scheduled: 'failed'});
  assert.equal(s.notifications.length, 1);
});

test('notification happens after the queue and post changes are committed', async () => {
  const s = setup(7);
  await s.run();
  await s.run();
  assert.deepEqual(s.notifications, [
    {group: 'action_failed_batch_7', queueStatus: 'failed', postStatus: 'FAILED'},
  ]);
});

test('already-used cawonce keeps its notification suppression', async () => {
  const s = setup();
  await s.run('Cawonce already used');
  assert.deepEqual(s.persisted, {queue: 'failed', post: 'FAILED', scheduled: 'failed'});
  assert.equal(s.notifications.length, 0);
});
