import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_RECONNECT_CONFIG, type ReconnectConfig, ReconnectPolicy } from '../../src/utils/reconnectPolicy.ts';

function fakeClockPolicy(options: Partial<ReconnectConfig> = {}, random = () => 0.5) {
  let now = 0;
  const policy = new ReconnectPolicy({ ...DEFAULT_RECONNECT_CONFIG, ...options }, () => now, random);

  return {
    policy,
    advance(ms: number) {
      now += ms;
    },
    close() {
      policy.disconnected();
      return policy.retry();
    },
  };
}

test('defaults retry every drop after 3000 ms with no attempt limit or circuit breaker', () => {
  const { advance, close } = fakeClockPolicy({}, () => assert.fail('Fixed delays do not use randomness'));

  for (let attempt = 1; attempt <= 1000; attempt++) {
    assert.deepEqual(close(), { kind: 'retry', attempt, delayMs: 3000 });
    advance(3000);
  }
});

test('exponential waits stay within jitter bounds and stop growing at the delay cap', () => {
  for (const [random, delays] of [
    [0, [2400, 4800, 9600, 10_000, 10_000]],
    [0.5, [3000, 6000, 9800, 10_000, 10_000]],
    [0.99999, [3600, 7200, 10_000, 10_000, 10_000]],
  ] as const) {
    const { advance, close } = fakeClockPolicy({ MAX_DELAY_MS: 10_000 }, () => random);
    delays.forEach((delayMs, index) => {
      assert.deepEqual(close(), { kind: 'retry', attempt: index + 1, delayMs });
      advance(delayMs);
    });
  }
});

test('a brief open keeps backoff while a stable open resets it despite repeated open updates', () => {
  const { policy, advance, close } = fakeClockPolicy({ MAX_DELAY_MS: 30_000, JITTER_PERCENT: 0, STABLE_MS: 1000 });

  assert.deepEqual(close(), { kind: 'retry', attempt: 1, delayMs: 3000 });
  advance(3000);
  policy.opened();
  advance(999);
  assert.deepEqual(close(), { kind: 'retry', attempt: 2, delayMs: 6000 });
  advance(6000);
  policy.opened();
  advance(999);
  policy.opened();
  advance(1);
  assert.deepEqual(close(), { kind: 'retry', attempt: 1, delayMs: 3000 });
});

test('a circuit opens on the Nth recent drop and stays open after the window passes', () => {
  const { policy, advance, close } = fakeClockPolicy({
    STABLE_MS: 5000,
    CIRCUIT_MAX_DROPS: 3,
    CIRCUIT_WINDOW_MS: 9000,
  });

  assert.equal(close().kind, 'retry');
  advance(9000);
  assert.equal(close().kind, 'retry');
  advance(3000);
  policy.opened();
  advance(1000);
  assert.equal(close().kind, 'retry');
  advance(3000);
  assert.deepEqual(close(), { kind: 'circuitOpen', drops: 3, newlyOpened: true });
  advance(9000);
  assert.deepEqual(close(), { kind: 'circuitOpen', drops: 3, newlyOpened: false });
  policy.opened();
  advance(5000);
  assert.deepEqual(close(), { kind: 'retry', attempt: 1, delayMs: 3000 });
});

test('a stable open clears previous drops even when they are still in the window', () => {
  const { policy, advance, close } = fakeClockPolicy({
    STABLE_MS: 1000,
    CIRCUIT_MAX_DROPS: 2,
    CIRCUIT_WINDOW_MS: 60_000,
  });

  assert.equal(close().kind, 'retry');
  advance(3000);
  policy.opened();
  advance(1000);
  assert.deepEqual(close(), { kind: 'retry', attempt: 1, delayMs: 3000 });
  assert.deepEqual(close(), { kind: 'circuitOpen', drops: 2, newlyOpened: true });
});

test('the optional attempt limit stops scheduling even when backoff and circuit breaker are off', () => {
  const { policy, advance, close } = fakeClockPolicy({ MAX_ATTEMPTS: 2, STABLE_MS: 1000 });

  assert.equal(close().kind, 'retry');
  advance(3000);
  assert.equal(close().kind, 'retry');
  advance(3000);
  assert.deepEqual(close(), { kind: 'attemptLimit', attempts: 2 });
  policy.opened();
  advance(1000);
  assert.deepEqual(close(), { kind: 'retry', attempt: 1, delayMs: 3000 });
});
