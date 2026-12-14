import assert from 'node:assert/strict';
import { test } from 'vitest';

import { createWaWebVersionResolver } from '../../src/utils/waWebVersionResolver';

const rateLimit = new Error('HTTP 429');
const missingRevision = { message: 'Could not find client revision in the fetched content' };

function fixture() {
  let time = 0;
  const entries = new Map<string, { value: unknown; expiresAt: number }>();
  const retained = new Map<string, unknown>();
  const logs: string[] = [];
  const embeddedVersion: [number, number, number] = [2, 1, 1];
  const cache = {
    async get(key: string) {
      const entry = entries.get(key);
      return entry && time < entry.expiresAt ? entry.value : undefined;
    },
    async set(key: string, value: unknown, ttl = 0) {
      entries.set(key, { value, expiresAt: time + ttl * 1000 });
    },
    async hGet(key: string, field: string) {
      return retained.get(`${key}:${field}`);
    },
    async hSet(key: string, field: string, value: unknown) {
      retained.set(`${key}:${field}`, value);
    },
  };

  return {
    cache,
    logs,
    advance(ms: number) {
      time += ms;
    },
    options: {
      getCache: () => cache,
      now: () => time,
      embeddedVersion,
      fetchFallback: async () => ({ version: embeddedVersion, isLatest: false }),
      logger: { info: (message: string) => logs.push(message) },
    },
  };
}

test('concurrent callers share a request with no revision and the result is logged once', async () => {
  const { options, logs } = fixture();
  let requests = 0;
  let fallbackRequests = 0;
  const resolve = createWaWebVersionResolver({
    ...options,
    async fetchSw() {
      requests++;
      return 'no revision';
    },
    async fetchFallback() {
      fallbackRequests++;
      return options.fetchFallback();
    },
  });

  const results = await Promise.all(Array.from({ length: 100 }, () => resolve({})));
  assert.equal(requests, 1);
  assert.equal(fallbackRequests, 1);
  assert.ok(results.every((result) => result.source === 'embedded'));
  assert.deepEqual(logs, ['Web version: 2.1.1 (source=embedded)']);
});

test('fresh results last one hour and a new resolver can recover the expired version', async () => {
  const { options, advance, logs } = fixture();
  const version = [2, 3000, 12345];
  const working = createWaWebVersionResolver({ ...options, fetchSw: async () => '{"client_revision": 12345}' });
  assert.deepEqual(await working({}), { version, isLatest: true, source: 'sw' });

  let requests = 0;
  const failing = createWaWebVersionResolver({
    ...options,
    async fetchSw() {
      requests++;
      throw rateLimit;
    },
  });
  advance(3_599_999);
  assert.deepEqual(await failing({}), { version, isLatest: true, source: 'cache' });
  assert.equal(requests, 0);

  advance(1);
  const restarted = createWaWebVersionResolver({
    ...options,
    fetchSw: async () => {
      throw rateLimit;
    },
  });
  assert.deepEqual(await restarted({}), { version, isLatest: false, source: 'last_good', error: rateLimit });
  assert.deepEqual(logs, [
    'Web version: 2.3000.12345 (source=sw)',
    'Web version: 2.3000.12345 (source=cache)',
    'Web version: 2.3000.12345 (source=last_good)',
  ]);
});

test('a cache entry written before retention was introduced is kept in memory', async () => {
  const { options, cache, advance } = fixture();
  const version = [2, 3000, 12345];
  await cache.set('whatsapp_web_version', { version, isLatest: true }, 3600);
  const resolve = createWaWebVersionResolver({ ...options, fetchSw: async () => 'no revision' });
  assert.equal((await resolve({}, cache)).source, 'cache');
  advance(3_600_000);
  assert.deepEqual(await resolve({}, cache), { version, isLatest: false, source: 'last_good', error: missingRevision });
});

test('repeated rate limits make one request per negative window and keep the last good version', async () => {
  const { options, advance } = fixture();
  const version = [2, 3000, 12345];
  let requests = 0;
  const resolve = createWaWebVersionResolver({
    ...options,
    negativeTtlSeconds: 900,
    async fetchSw() {
      requests++;
      if (requests === 1) {
        return '{"client_revision": 12345}';
      }
      throw rateLimit;
    },
  });

  assert.equal((await resolve({})).source, 'sw');
  advance(3_600_000);
  for (let count = 0; count < 100; count++) {
    assert.deepEqual(await resolve({}), { version, isLatest: false, source: 'last_good', error: rateLimit });
  }
  advance(899_999);
  assert.equal((await resolve({})).source, 'last_good');
  assert.equal(requests, 2);
  advance(1);
  assert.equal((await resolve({})).source, 'last_good');
  assert.equal(requests, 3);
});

test('the default retries the primary lookup on consecutive failures and an invalid pin is ignored', async () => {
  const { options } = fixture();
  let requests = 0;
  let fallbackRequests = 0;
  const resolve = createWaWebVersionResolver({
    ...options,
    manualVersion: '2.x.3',
    async fetchSw() {
      requests++;
      throw rateLimit;
    },
    async fetchFallback() {
      fallbackRequests++;
      return options.fetchFallback();
    },
  });

  assert.deepEqual(await resolve({}), { version: [2, 1, 1], isLatest: false, source: 'embedded', error: rateLimit });
  assert.equal((await resolve({})).source, 'embedded');
  assert.equal(requests, 2);
  assert.equal(fallbackRequests, 1);
});

test('a legacy numeric pin bypasses cache and network and logs its source', async () => {
  const { options, logs } = fixture();
  const resolve = createWaWebVersionResolver({
    ...options,
    manualVersion: '2..3',
    getCache: () => assert.fail('unexpected cache access'),
    fetchSw: async () => assert.fail('unexpected fetch'),
  });

  assert.deepEqual(await resolve({}), { version: [2, 0, 3], isLatest: false, isManual: true, source: 'pin' });
  assert.deepEqual(logs, ['Web version: 2.0.3 (source=pin)']);
});

test('the secondary lookup precedes retained data and its cache is consulted after the primary lookup', async () => {
  const { options, advance, logs } = fixture();
  const secondaryVersion = [2, 3000, 23456];
  const calls: string[] = [];
  let primaryWorks = true;
  let secondaryWorks = true;
  const resolve = createWaWebVersionResolver({
    ...options,
    async fetchSw() {
      calls.push('primary');
      if (primaryWorks) {
        return '{"client_revision": 12345}';
      }
      throw rateLimit;
    },
    async fetchFallback() {
      calls.push('secondary');
      return secondaryWorks ? { version: secondaryVersion, isLatest: true } : options.fetchFallback();
    },
  });

  assert.equal((await resolve({})).source, 'sw');
  assert.equal((await resolve({})).source, 'cache');
  primaryWorks = false;
  advance(3_600_000);
  assert.deepEqual(await resolve({}), {
    version: secondaryVersion,
    isLatest: false,
    source: 'fallback',
    error: rateLimit,
  });
  assert.equal(logs[logs.length - 1], 'Web version: 2.3000.23456 (source=fallback)');
  advance(3_599_999);
  assert.deepEqual(await resolve({}), {
    version: secondaryVersion,
    isLatest: false,
    source: 'cache',
    error: rateLimit,
  });
  secondaryWorks = false;
  advance(1);
  assert.deepEqual(await resolve({}), {
    version: secondaryVersion,
    isLatest: false,
    source: 'last_good',
    error: rateLimit,
  });
  assert.deepEqual(calls, ['primary', 'primary', 'secondary', 'primary', 'primary', 'secondary']);
});

test('the negative window covers both remote lookups with the shared cache disabled', async () => {
  const { options, advance } = fixture();
  const calls: string[] = [];
  const resolve = createWaWebVersionResolver({
    ...options,
    negativeTtlSeconds: 900,
    getCache: () => ({
      get: async () => undefined,
      set: async () => undefined,
      hGet: async () => undefined,
      hSet: async () => undefined,
    }),
    async fetchSw() {
      calls.push('primary');
      throw rateLimit;
    },
    async fetchFallback() {
      calls.push('secondary');
      return options.fetchFallback();
    },
  });

  assert.equal((await resolve({})).source, 'embedded');
  advance(899_999);
  assert.equal((await resolve({})).source, 'embedded');
  assert.deepEqual(calls, ['primary', 'secondary']);
  advance(1);
  assert.equal((await resolve({})).source, 'embedded');
  assert.deepEqual(calls, ['primary', 'secondary', 'primary', 'secondary']);
});

test('repeated lookups log only when the version or its source changes', async () => {
  const { options, logs } = fixture();
  const resolve = createWaWebVersionResolver({ ...options, fetchSw: async () => '{"client_revision": 12345}' });

  for (let i = 0; i < 5; i++) await resolve({});

  assert.deepEqual(logs, ['Web version: 2.3000.12345 (source=sw)', 'Web version: 2.3000.12345 (source=cache)']);
});
