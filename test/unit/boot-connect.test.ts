import { ConfigService } from '@config/env.config';
import { bootConnectDelay, limitConcurrency } from '@utils/bootConnect';
import { afterEach, describe, expect, it as test, vi } from 'vitest';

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
    (error) => expect(error).toBeUndefined(),
  );

  expect(started).toEqual([0, 1, 2]);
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

  expect(attempts).toEqual([0, 1]);
  release[0].resolve();
  await started[2].promise;
  expect(errors).toEqual([failure]);
  expect(attempts).toEqual([0, 1, 2]);
  release[2].resolve();
  await started[3].promise;
  release[3].resolve();
  release[1].resolve();
  await batch;
  expect(attempts).toEqual(items);
  expect(peak).toBe(2);
  expect(pending).toBe(0);
});

test('zero jitter never adds a delay', () => {
  expect(bootConnectDelay(0, 0.99999)).toBe(0);
});

test('jitter ranges from zero through the configured ceiling', () => {
  expect(bootConnectDelay(100, 0)).toBe(0);
  expect(bootConnectDelay(100, 0.5)).toBe(50);
  expect(bootConnectDelay(100, 0.99999)).toBe(100);
  expect(bootConnectDelay(Number.MAX_SAFE_INTEGER, 1 - Number.EPSILON)).toBe(2_147_483_647);
});

describe('BOOT_CONNECT_* settings', () => {
  afterEach(() => vi.unstubAllEnvs());

  test('keep every instance connecting at once, without delay, unless configured', () => {
    vi.stubEnv('BOOT_CONNECT_CONCURRENCY', '');
    vi.stubEnv('BOOT_CONNECT_JITTER_MS', '');
    expect(new ConfigService().get('BOOT')).toEqual({ CONNECT_CONCURRENCY: 0, CONNECT_JITTER_MS: 0 });
  });

  test('read a concurrency limit and a jitter ceiling', () => {
    vi.stubEnv('BOOT_CONNECT_CONCURRENCY', '5');
    vi.stubEnv('BOOT_CONNECT_JITTER_MS', '2000');
    expect(new ConfigService().get('BOOT')).toEqual({ CONNECT_CONCURRENCY: 5, CONNECT_JITTER_MS: 2000 });
  });
});
