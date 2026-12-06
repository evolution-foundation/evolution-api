import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bootConnectDelay, limitConcurrency } from '../../src/utils/bootConnect';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('zero concurrency starts every task before any task settles', async () => {
  const release = deferred();
  const started: number[] = [];
  const batch = limitConcurrency(
    [0, 1, 2],
    0,
    async (item) => {
      started.push(item);
      await release.promise;
    },
    (error) => assert.ifError(error),
  );

  assert.deepEqual(started, [0, 1, 2]);
  release.resolve();
  await batch;
});

test('limits pending tasks and continues after a task fails', async () => {
  const items = [0, 1, 2, 3];
  const started = items.map(() => deferred());
  const release = items.map(() => deferred());
  const attempts: number[] = [];
  const errors: unknown[] = [];
  const failure = new Error('Connection failed');
  let pending = 0;
  let peak = 0;
  const batch = limitConcurrency(
    items,
    2,
    async (item) => {
      attempts.push(item);
      peak = Math.max(peak, ++pending);
      started[item].resolve();
      await release[item].promise;
      pending--;
      if (item === 0) throw failure;
    },
    (error) => errors.push(error),
  );

  assert.deepEqual(attempts, [0, 1]);
  release[0].resolve();
  await started[2].promise;
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(attempts, [0, 1, 2]);
  release[2].resolve();
  await started[3].promise;
  release[3].resolve();
  release[1].resolve();
  await batch;
  assert.deepEqual(attempts, items);
  assert.equal(peak, 2);
  assert.equal(pending, 0);
});

test('zero jitter never adds a delay', () => {
  assert.equal(bootConnectDelay(0, 0.99999), 0);
});

test('jitter ranges from zero through the configured ceiling', () => {
  assert.equal(bootConnectDelay(100, 0), 0);
  assert.equal(bootConnectDelay(100, 0.5), 50);
  assert.equal(bootConnectDelay(100, 0.99999), 100);
  assert.equal(bootConnectDelay(Number.MAX_SAFE_INTEGER, 1 - Number.EPSILON), 2_147_483_647);
});
