import assert from 'node:assert/strict';
import test from 'node:test';

import { KeyedSerialRunner } from '../src/utils/keyed-serial-runner';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('tasks of one key run in order; other keys do not wait for them', async () => {
  const runner = new KeyedSerialRunner();
  const log: string[] = [];
  let releaseSlow!: () => void;
  const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
  void runner.run('chat-a', async () => {
    log.push('a1:start');
    await slow;
    log.push('a1:end');
  });
  void runner.run('chat-a', async () => {
    log.push('a2');
  });
  void runner.run('chat-b', async () => {
    log.push('b1');
  });
  await tick();
  await tick();
  assert.deepEqual(log, ['a1:start', 'b1']);
  releaseSlow();
  assert.equal(await runner.drain(1_000), true);
  assert.deepEqual(log, ['a1:start', 'b1', 'a1:end', 'a2']);
  assert.equal(runner.size, 0);
});

test('a failing task is reported and does not stop the next task of its key', async () => {
  const errors: string[] = [];
  const runner = new KeyedSerialRunner((key, error) => errors.push(`${key}:${(error as Error).message}`));
  const log: string[] = [];
  void runner.run('chat', async () => {
    throw new Error('boom');
  });
  void runner.run('chat', async () => {
    log.push('next');
  });
  assert.equal(await runner.drain(1_000), true);
  assert.deepEqual(errors, ['chat:boom']);
  assert.deepEqual(log, ['next']);
});

test('drain gives up after its timeout and reports unfinished work', async () => {
  const runner = new KeyedSerialRunner();
  let release!: () => void;
  void runner.run('chat', () => new Promise<void>((resolve) => (release = resolve)));
  assert.equal(await runner.drain(20), false);
  assert.equal(runner.size, 1);
  release();
  assert.equal(await runner.drain(1_000), true);
});

test('a task that never settles is timed out and the next task of its key runs (task 67)', async () => {
  const timeouts: { key: string; stage: string; elapsedMs: number }[] = [];
  const late: { stage: string; failed: boolean }[] = [];
  const runner = new KeyedSerialRunner({
    timeoutMs: 40,
    onTimeout: (info) => timeouts.push(info),
    onLateSettle: (info) => late.push({ stage: info.stage, failed: info.failed }),
  });
  const log: string[] = [];
  let release!: () => void;
  let sawTimedOut = false;
  void runner.run('inst|group', async (lane) => {
    lane.stage('chatwoot_delivery');
    await new Promise<void>((resolve) => (release = resolve));
    sawTimedOut = lane.timedOut;
    log.push('hung:resumed');
  });
  void runner.run('inst|group', async (lane) => {
    log.push(`next:timedOut=${lane.timedOut}`);
  });
  assert.equal(await runner.drain(1_000), true);
  assert.deepEqual(log, ['next:timedOut=false']);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].key, 'inst|group');
  assert.equal(timeouts[0].stage, 'chatwoot_delivery');
  assert.ok(timeouts[0].elapsedMs >= 30);

  // The late task still finishes, knows it was timed out, and is reported once.
  release();
  await tick();
  await tick();
  assert.equal(sawTimedOut, true);
  assert.deepEqual(log, ['next:timedOut=false', 'hung:resumed']);
  assert.deepEqual(late, [{ stage: 'chatwoot_delivery', failed: false }]);
});

test('a late task that fails is reported as failed, never as an unhandled rejection', async () => {
  const errors: string[] = [];
  const late: boolean[] = [];
  const runner = new KeyedSerialRunner({
    timeoutMs: 20,
    onError: (_key, error) => errors.push((error as Error).message),
    onLateSettle: (info) => late.push(info.failed),
  });
  let fail!: (error: Error) => void;
  void runner.run('k', () => new Promise<void>((_resolve, reject) => (fail = reject)));
  assert.equal(await runner.drain(1_000), true);
  fail(new Error('late boom'));
  await tick();
  await tick();
  assert.deepEqual(late, [true]);
  assert.deepEqual(errors, ['late boom']);
});

test('a task that finishes in time is not reported and its errors still reach onError', async () => {
  const timeouts: unknown[] = [];
  const errors: string[] = [];
  const runner = new KeyedSerialRunner({
    timeoutMs: 1_000,
    onTimeout: (info) => timeouts.push(info),
    onError: (_key, error) => errors.push((error as Error).message),
  });
  void runner.run('k', async () => {});
  void runner.run('k', async () => {
    throw new Error('boom');
  });
  assert.equal(await runner.drain(1_000), true);
  assert.deepEqual(timeouts, []);
  assert.deepEqual(errors, ['boom']);
});

test('stalled() lists lanes whose running task is old, with its stage and queued work', async () => {
  const runner = new KeyedSerialRunner();
  let release!: () => void;
  void runner.run('inst-a|chat', async (lane) => {
    lane.stage('native_media');
    await new Promise<void>((resolve) => (release = resolve));
  });
  void runner.run('inst-a|chat', async () => {});
  void runner.run('inst-a|chat', async () => {});
  void runner.run('inst-b|chat', async () => {});
  await tick();
  await tick();
  const stalls = runner.stalled(0, Date.now() + 5_000);
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].key, 'inst-a|chat');
  assert.equal(stalls[0].stage, 'native_media');
  assert.equal(stalls[0].queued, 2);
  assert.ok(stalls[0].ageMs >= 5_000);
  assert.deepEqual(runner.stalled(60_000), []);
  release();
  assert.equal(await runner.drain(1_000), true);
  assert.deepEqual(runner.stalled(0), []);
});
