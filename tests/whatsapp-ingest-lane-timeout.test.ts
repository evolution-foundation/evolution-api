import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Task 67: bounded chat lanes. Small limits so the tests are fast; set before the
// modules that read them are loaded.
process.env.WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS = '1000';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test('waitForChatwootDelivery returns the ack when it comes in time', async () => {
  const { waitForChatwootDelivery } = await import('../src/api/integrations/channel/whatsapp/whatsapp-ingest-delivery');
  const calls: string[] = [];
  const ack = await waitForChatwootDelivery(Promise.resolve({ id: 7 }), 1_000, {
    onFailure: () => calls.push('failure'),
    onTimeout: () => calls.push('timeout'),
    onLate: () => calls.push('late'),
  });
  assert.deepEqual(ack, { id: 7 });
  assert.deepEqual(calls, []);
  assert.equal(await waitForChatwootDelivery(null, 1_000, { onFailure() {}, onTimeout() {}, onLate() {} }), null);
});

test('waitForChatwootDelivery gives up after the limit; a late ack still reaches onLate', async () => {
  const { waitForChatwootDelivery } = await import('../src/api/integrations/channel/whatsapp/whatsapp-ingest-delivery');
  const calls: string[] = [];
  let resolve!: (value: { id: number }) => void;
  const delivery = new Promise<{ id: number }>((r) => (resolve = r));
  const started = Date.now();
  const ack = await waitForChatwootDelivery(delivery, 30, {
    onFailure: () => calls.push('failure'),
    onTimeout: () => calls.push('timeout'),
    onLate: (value) => calls.push(`late:${value.id}`),
  });
  assert.equal(ack, null);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(calls, ['timeout']);
  resolve({ id: 42 });
  await tick();
  assert.deepEqual(calls, ['timeout', 'late:42']);
});

test('waitForChatwootDelivery treats a failed delivery as no ack', async () => {
  const { waitForChatwootDelivery } = await import('../src/api/integrations/channel/whatsapp/whatsapp-ingest-delivery');
  const calls: string[] = [];
  const ack = await waitForChatwootDelivery(Promise.reject(new Error('InboundRouteNotReady')), 1_000, {
    onFailure: (error) => calls.push(`failure:${(error as Error).message}`),
    onTimeout: () => calls.push('timeout'),
    onLate: () => calls.push('late'),
  });
  assert.equal(ack, null);
  assert.deepEqual(calls, ['failure:InboundRouteNotReady']);
});

test('a hung delivery no longer holds the chat lane: the next message of the chat is stored', async () => {
  const { waitForChatwootDelivery } = await import('../src/api/integrations/channel/whatsapp/whatsapp-ingest-delivery');
  const { KeyedSerialRunner } = await import('../src/utils/keyed-serial-runner');
  const runner = new KeyedSerialRunner({ timeoutMs: 2_000 });
  const rows: { id: string; chatwootMessageId: number | null }[] = [];
  const lane = (id: string, delivery: Promise<any>) =>
    runner.run('inst|120363000000000000@g.us', async () => {
      const raw: { id: string; chatwootMessageId: number | null } = { id, chatwootMessageId: null };
      let row: (typeof rows)[number] | null = null;
      const ack = await waitForChatwootDelivery(delivery, 30, {
        onFailure() {},
        onTimeout() {},
        onLate: (late) => {
          if (row) row.chatwootMessageId = late.id;
          else raw.chatwootMessageId = late.id;
        },
      });
      if (ack?.id) raw.chatwootMessageId = ack.id;
      row = { ...raw };
      rows.push(row);
    });
  let releaseVideo!: (ack: { id: number }) => void;
  void lane('video', new Promise((resolve) => (releaseVideo = resolve)));
  void lane('text', Promise.resolve({ id: 2 }));
  assert.equal(await runner.drain(1_000), true);
  assert.deepEqual(rows, [
    { id: 'video', chatwootMessageId: null },
    { id: 'text', chatwootMessageId: 2 },
  ]);
  // The video's Chatwoot ack comes later: its ids are filled in, no second row.
  releaseVideo({ id: 1 });
  await tick();
  assert.deepEqual(rows, [
    { id: 'video', chatwootMessageId: 1 },
    { id: 'text', chatwootMessageId: 2 },
  ]);
});

test('reportStalledIngestLanes logs one line per instance with a chat hash, never the JID', async () => {
  const { KeyedSerialRunner } = await import('../src/utils/keyed-serial-runner');
  const { reportStalledIngestLanes, ingestLaneLogFields } = await import(
    '../src/api/integrations/channel/whatsapp/whatsapp-ingest-runner'
  );
  const { Logger } = await import('../src/config/logger.config');
  const lines: string[] = [];
  const original = Logger.prototype.warn;
  Logger.prototype.warn = function (value: any) {
    lines.push(String(value));
  } as any;
  try {
    const runner = new KeyedSerialRunner();
    const holds: (() => void)[] = [];
    for (const key of ['inst-1|120363432643050682@g.us', 'inst-1|628111@s.whatsapp.net', 'inst-2|62822@s.whatsapp.net'])
      void runner.run(key, async (lane) => {
        lane.stage('chatwoot_delivery');
        await new Promise<void>((resolve) => holds.push(resolve));
      });
    await tick();
    await sleep(5);
    assert.equal(reportStalledIngestLanes(runner, 1), 2);
    const events = lines.map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((event) => [event.event, event.instanceId, event.stalledLanes, event.stage]).sort(),
      [
        ['whatsapp_ingest_lane_stalled', 'inst-1', 2, 'chatwoot_delivery'],
        ['whatsapp_ingest_lane_stalled', 'inst-2', 1, 'chatwoot_delivery'],
      ],
    );
    assert.ok(events.every((event) => event.oldestAgeMs >= 1 && /^[0-9a-f]{12}$/.test(event.chatHash)));
    assert.ok(!lines.some((line) => line.includes('@g.us') || line.includes('@s.whatsapp.net')));
    assert.equal(ingestLaneLogFields('inst-1|120363432643050682@g.us').instanceId, 'inst-1');
    for (const release of holds) release();
    assert.equal(await runner.drain(1_000), true);
  } finally {
    Logger.prototype.warn = original;
  }
});

test('getBase64FromMediaMessage is bounded: a download that never settles fails as a transient timeout', async () => {
  const { BaileysStartupService } = await import('../src/api/integrations/channel/whatsapp/whatsapp.baileys.service');
  const { mediaFailureKind } = await import('../src/api/integrations/chatbot/chatwoot/utils/chatwoot-media-unavailable');
  const logs: string[] = [];
  const wa: any = Object.create(BaileysStartupService.prototype);
  wa.instance = { id: 'synthetic-instance', name: 'synthetic' };
  wa.logger = { error: (line: string) => logs.push(String(line)) };
  wa.getBase64FromMediaMessageUnbounded = () => new Promise(() => {});
  const started = Date.now();
  const error = await wa.getBase64FromMediaMessage({ message: { messageType: 'videoMessage' } }).then(
    () => null,
    (e: Error) => e,
  );
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'WhatsappMediaDownloadTimedOut');
  assert.equal(mediaFailureKind(error), 'transient');
  assert.ok(Date.now() - started >= 900 && Date.now() - started < 5_000);
  const event = JSON.parse(logs[0]);
  assert.equal(event.event, 'whatsapp_media_download_timeout');
  assert.equal(event.messageType, 'videoMessage');
});

test('the upsert lane waits for Chatwoot with a bound and re-checks the key before a late insert', () => {
  const source = readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');
  const lane = source.slice(
    source.indexOf('void whatsappIngestRunner.run(`${this.instanceId}|${ingestKey}`, async (lane) => {'),
    source.indexOf("'messages.update': async"),
  );
  assert.ok(lane.length > 1_000);
  const wait = lane.indexOf('await waitForChatwootDelivery<any>(');
  const create = lane.indexOf('await this.prismaRepository.message.create({ data: messageData })');
  const lateCheck = lane.indexOf('lane.timedOut &&\n                (await this.hasNativeRowForKey(messageRaw))');
  assert.ok(wait > 0 && lateCheck > wait && create > lateCheck);
  assert.ok(!/await chatwootDelivery\b/.test(lane), 'the lane never awaits the raw delivery');
  assert.ok(lane.includes('WHATSAPP_INGEST_CHATWOOT_WAIT_MS'));
});
