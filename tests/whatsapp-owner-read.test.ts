import assert from 'node:assert/strict';
import test from 'node:test';

import EventEmitter2 from 'eventemitter2';

// Staff read a chat on the phone, and Chatwoot must hear about exactly what they read.
// Runs the real Baileys event handler, messages.upsert, messages.update and the bus
// outcome; only the database, Redis and the HTTP call to Chatwoot are in memory.

const PHONE = '10000000001@s.whatsapp.net';
const LID = '20000000000001@lid';
const OTHER = '10000000002@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';
const READ = 4;
const MINUTE = 60_000;

process.env.DATABASE_PROVIDER ??= 'postgresql';
process.env.DATABASE_CONNECTION_URI ??= 'postgresql://x:x@127.0.0.1:1/x';

async function harness() {
  const { BaileysStartupService } = await import('../src/api/integrations/channel/whatsapp/whatsapp.baileys.service');
  const { chatbotController } = await import('../src/api/server.module');
  (chatbotController as any).emit = async () => undefined; // other bots are not part of this
  const clock = { now: 1_790_000_000_000 };
  const rows: any[] = [];
  const ledger = new Map<string, any>();
  const reads: any[] = [];
  const cursors: string[] = [];
  const sql: string[] = [];

  const entries = new Map<string, { value: any; until: number }>();
  const cache: any = {
    get: async (key: string) => {
      const entry = entries.get(key);
      return entry && entry.until > clock.now ? entry.value : null;
    },
    set: async (key: string, value: any, ttl = 3600) => void entries.set(key, { value, until: clock.now + ttl * 1000 }),
    delete: async (key: string) => void entries.delete(key),
  };

  // Every row of the same WhatsApp key: what the JSON path filters of the handlers select.
  const byKey = (where: any) => {
    const wanted = Object.fromEntries((where.AND ?? []).map((part: any) => [part.key.path[0], part.key.equals]));
    return rows.filter((row) => Object.entries(wanted).every(([field, value]) => row.key[field] === value));
  };
  const message = {
    create: async ({ data }: any) => {
      const row = { id: `row-${rows.length + 1}`, chatwootMessageId: null, chatwootConversationId: null, ...data };
      rows.push(structuredClone(row));
      return row;
    },
    findMany: async ({ where }: any) => byKey(where),
    findFirst: async ({ where }: any) => byKey(where)[0] ?? null,
    update: async ({ where, data }: any) =>
      Object.assign(
        rows.find((row) => row.id === where.id),
        data,
      ),
    updateMany: async ({ where, data }: any) => {
      rows.filter((row) => row.id === where.id).forEach((row) => Object.assign(row, data));
      return { count: 1 };
    },
  };
  const none = { findFirst: async (): Promise<any> => null, findUnique: async (): Promise<any> => null };
  const prisma: any = {
    message,
    messageUpdate: { createMany: async () => ({}) },
    chat: none,
    contact: { ...none, upsert: async () => ({}) },
    chatwootInboundDelivery: { findUnique: async ({ where }: any) => ledger.get(where.id) ?? null },
    $executeRaw: async (
      text: TemplateStringsArray,
      status: string,
      _instance: string,
      jid: string,
      until: number,
      ...rest: any[]
    ) => {
      sql.push(text.join('?'));
      const named: string[] = rest[1];
      const hit = rows.filter(
        (row) =>
          row.key.remoteJid === jid &&
          !row.key.fromMe &&
          (row.messageTimestamp < until || (row.messageTimestamp === until && named.includes(row.id))) &&
          (!row.status || row.status === 'DELIVERY_ACK'),
      );
      hit.forEach((row) => (row.status = status));
      return hit.length;
    },
    $queryRaw: async (parts: TemplateStringsArray, ...values: any[]) => {
      const text = parts.join('?');
      sql.push(text);
      if (text.includes('SELECT id, status'))
        return structuredClone(rows.filter((row) => [values[1]].flat().includes(row.key.id)));
      if (text.includes('SELECT "chatwootMessageId", "chatwootConversationId"'))
        return rows
          .filter(
            (row) =>
              row.key.remoteJid === values[1] &&
              !row.key.fromMe &&
              row.messageTimestamp < values[2] &&
              row.chatwootMessageId !== null,
          )
          .sort((a, b) => b.messageTimestamp - a.messageTimestamp || b.chatwootMessageId - a.chatwootMessageId)
          .slice(0, 1);
      return [];
    },
  };
  const settings: any = {
    CHATWOOT: { ENABLED: true, READ_STATE_INGRESS_TOKEN: 'synthetic' },
    DATABASE: { SAVE_DATA: { NEW_MESSAGE: true, HISTORIC: true, MESSAGE_UPDATE: true, CHATS: false, CONTACTS: false } },
    OPENAI: { ENABLED: false },
    S3: { ENABLE: false },
    LOG: { LEVEL: [], COLOR: false, BAILEYS: 'error' },
  };
  const config: any = { get: (name: string) => settings[name] ?? {} };

  const wa: any = new BaileysStartupService(config, new EventEmitter2(), prisma, cache, cache, cache, {} as any);
  wa.instance.id = 'synthetic-instance';
  wa.instance.name = 'synthetic';
  wa.localChatwoot.enabled = true;
  wa.findSettings = async () => ({});
  wa.sendDataWebhook = () => undefined;
  wa.peekCachedProfilePictureUrl = async () => null;
  const quiet = () => undefined;
  for (const service of [wa, wa.chatwootService])
    Object.defineProperty(service, 'logger', {
      value: { log: quiet, info: quiet, warn: quiet, error: quiet, verbose: quiet, debug: quiet },
    });
  const cw = wa.chatwootService;
  cw.inboundStore = { confirmPublished: async () => true };
  cw.externalRead = async (_instance: any, params: any) => {
    reads.push(params.messageId);
    cursors.push(params.sourceCursor);
    return { owners_updated: 1 };
  };
  // Bus mode, as in production: the ledger row is published and the Chatwoot ids come later.
  cw.admitWhatsappEvent = async (_event: string, _instance: any, body: any) => {
    ledger.set(body.key.id, {
      id: body.key.id,
      instanceId: 'synthetic-instance',
      sourceId: `WAID:${body.key.id}`,
      peer: body.key.remoteJid,
      fromMe: body.key.fromMe,
      payload: {},
    });
    return { delivery: Promise.resolve(undefined) };
  };

  let emit!: (events: any) => Promise<void>;
  wa.client = { ev: { process: (handler: any) => (emit = handler) } };
  wa.eventHandler(1);
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const at = Math.floor(clock.now / 1000);

  return {
    clock,
    wa,
    at,
    rows,
    reads,
    sql,
    // The time in each cursor: Chatwoot's automatic-reply check goes by it.
    cursorTimes: () => cursors.map((cursor) => Number(cursor.split(':').at(-2)) - at),
    status: (id: string) => rows.find((row) => row.key.id === id).status,
    async receive(remoteJid: string, options: { id?: string; alt?: string; seconds?: number; fromMe?: boolean } = {}) {
      const { id = 'SYNTHETIC-1', alt, seconds = 0, fromMe = false } = options;
      const key = { id, remoteJid, fromMe, ...(alt ? { remoteJidAlt: alt } : {}) };
      await emit({
        'messages.upsert': {
          type: 'notify',
          messages: [{ key, message: { conversation: 'x' }, messageTimestamp: at + seconds }],
        },
      });
      await settle();
    },
    async chatwootStored(id = 'SYNTHETIC-1', messageId = 70) {
      await cw.applyBusOutcome('ingested', {
        kind: 'message',
        event_id: id,
        message_id: messageId,
        inbox_id: 3,
        conversation_id: 9,
      });
    },
    // The shape Baileys handleReceipt emits when another own device reads a direct chat.
    async readOnPhone(remoteJid: string, ids = ['SYNTHETIC-1']) {
      const messageTimestamp = Math.floor(clock.now / 1000);
      await emit({
        'messages.update': ids.map((id) => ({
          key: { id, remoteJid, fromMe: false, participant: undefined as string | undefined },
          update: { status: READ, messageTimestamp },
        })),
      });
      await settle();
    },
    // The same for a group: one entry per named message, with the time of the read.
    async readGroupOnPhone(remoteJid: string, ids: string[]) {
      const readTimestamp = Math.floor(clock.now / 1000);
      await emit({
        'message-receipt.update': ids.map((id) => ({
          key: { id, remoteJid, fromMe: false, participant: PHONE },
          receipt: { userJid: PHONE, readTimestamp },
        })),
      });
      await settle();
    },
  };
}

test('control: a phone read 6 minutes after the message reaches Chatwoot', async () => {
  const h = await harness();
  await h.receive(PHONE);
  await h.chatwootStored();
  assert.equal(h.rows[0].chatwootMessageId, 70);
  h.clock.now += 6 * MINUTE;
  await h.readOnPhone(PHONE);
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.rows[0].status, 'READ');
});

test('control: a LID read of a message stored under the same LID reaches Chatwoot', async () => {
  const h = await harness();
  await h.receive(LID, { alt: PHONE });
  await h.chatwootStored();
  h.clock.now += 6 * MINUTE;
  await h.readOnPhone(LID);
  assert.deepEqual(h.reads, [70]);
});

test('a phone read 1 minute after the message reaches Chatwoot', async () => {
  const h = await harness();
  await h.receive(PHONE);
  await h.chatwootStored();
  h.clock.now += MINUTE;
  await h.readOnPhone(PHONE);
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.rows[0].status, 'READ');
});

test('a phone read under the LID reaches Chatwoot when the message is stored under the phone id', async () => {
  const h = await harness();
  await h.receive(PHONE, { alt: LID });
  await h.chatwootStored();
  h.clock.now += 6 * MINUTE;
  await h.readOnPhone(LID);
  assert.deepEqual(h.reads, [70]);
});

test('a phone read under the phone id reaches Chatwoot when the message is stored under the LID', async () => {
  const h = await harness();
  await h.receive(LID); // no alternate id stored: only the LID-phone mapping links the two
  await h.chatwootStored();
  h.wa.client.signalRepository = {
    lidMapping: { getPNForLID: async () => PHONE.replace('@', ':0@') }, // the shape Baileys returns
  };
  h.clock.now += MINUTE;
  await h.readOnPhone(PHONE);
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.status('SYNTHETIC-1'), 'READ');
});

test('a read naming an id stored only in another chat changes nothing', async () => {
  const h = await harness();
  await h.receive(PHONE);
  await h.chatwootStored();
  h.wa.client.signalRepository = { lidMapping: { getPNForLID: async (): Promise<null> => null } };
  h.clock.now += MINUTE;
  await h.readOnPhone(OTHER);
  await h.readOnPhone(LID);
  assert.deepEqual(h.reads, []);
  assert.equal(h.status('SYNTHETIC-1'), 'DELIVERY_ACK');
});

test('the same id in two chats: the read goes to the chat the phone named', async () => {
  const h = await harness();
  await h.receive(OTHER);
  await h.chatwootStored('SYNTHETIC-1', 60);
  await h.receive(PHONE, { alt: LID });
  h.rows[1].chatwootMessageId = 70;
  h.rows[1].chatwootConversationId = 10;
  h.clock.now += MINUTE;
  await h.readOnPhone(LID);
  assert.deepEqual(h.reads, [70]);
  assert.deepEqual(
    h.rows.map((row) => row.status),
    ['DELIVERY_ACK', 'READ'],
  );
});

test('direct chat: a second message of the same second, not named in the receipt, stays unread', async () => {
  const h = await harness();
  await h.receive(PHONE, { id: 'A' });
  await h.receive(PHONE, { id: 'B' });
  await h.chatwootStored('A', 70);
  await h.chatwootStored('B', 71);
  h.clock.now += 6 * MINUTE;
  await h.readOnPhone(PHONE, ['A']);
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.status('B'), 'DELIVERY_ACK');
  // Its own read, a moment later, still arrives.
  h.clock.now += MINUTE;
  await h.readOnPhone(PHONE, ['B']);
  assert.deepEqual(h.reads, [70, 71]);
  assert.equal(h.status('B'), 'READ');
});

test('group: a message sent before the read but not named in the receipt stays unread', async () => {
  const h = await harness();
  await h.receive(GROUP, { id: 'A' });
  await h.receive(GROUP, { id: 'B', seconds: 60 });
  await h.chatwootStored('A', 70);
  await h.chatwootStored('B', 71);
  h.clock.now += 2 * MINUTE;
  await h.readGroupOnPhone(GROUP, ['A']);
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.status('B'), 'DELIVERY_ACK');
});

test('group: a read naming several messages sends the newest one, once, and covers older ones', async () => {
  const h = await harness();
  for (const [index, id] of ['A', 'B', 'C'].entries()) {
    await h.receive(GROUP, { id, seconds: index });
    await h.chatwootStored(id, 70 + index);
  }
  h.clock.now += MINUTE;
  await h.readGroupOnPhone(GROUP, ['C', 'B']);
  assert.deepEqual(h.reads, [72]);
  assert.deepEqual(
    h.rows.map((row) => row.status),
    ['READ', 'READ', 'READ'],
  );
});

test('group: a read naming only messages EVO never stored keeps the old rule, up to the time of the read', async () => {
  const h = await harness();
  await h.receive(GROUP, { id: 'A' });
  await h.receive(GROUP, { id: 'LATER', seconds: 90 });
  await h.chatwootStored('A', 70);
  await h.chatwootStored('LATER', 71);
  h.clock.now += MINUTE;
  await h.readGroupOnPhone(GROUP, ['NOT-STORED']);
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.status('A'), 'READ');
  assert.equal(h.status('LATER'), 'DELIVERY_ACK');
});

test('the same receipt twice is one call', async () => {
  const h = await harness();
  await h.receive(PHONE);
  await h.chatwootStored();
  h.clock.now += MINUTE;
  await h.readOnPhone(PHONE);
  await h.readOnPhone(PHONE);
  assert.deepEqual(h.reads, [70]);
});

test('a read of ten messages is one update and one call, with no extra lookup', async () => {
  const h = await harness();
  const ids = Array.from({ length: 10 }, (_, index) => `M${index}`);
  for (const [index, id] of ids.entries()) {
    await h.receive(PHONE, { id, seconds: index });
    await h.chatwootStored(id, 70 + index);
  }
  h.clock.now += MINUTE;
  h.sql.length = 0;
  await h.readOnPhone(PHONE, ids);
  assert.deepEqual(h.reads, [79]);
  assert.equal(h.sql.filter((text) => text.includes('UPDATE "Message"')).length, 1);
  assert.equal(h.sql.filter((text) => text.includes('SELECT "chatwootMessageId"')).length, 0);
  assert.equal(h.sql.filter((text) => text.includes('SELECT id, status')).length, 10);
});

test('a read never lowers a played voice message', async () => {
  const h = await harness();
  await h.receive(PHONE);
  await h.chatwootStored();
  h.rows[0].status = 'PLAYED';
  h.clock.now += MINUTE;
  await h.readOnPhone(PHONE);
  assert.equal(h.status('SYNTHETIC-1'), 'PLAYED');
});

test('a read of a message Chatwoot has not confirmed yet names the older one, never a newer one', async () => {
  const h = await harness();
  await h.receive(PHONE, { id: 'A' });
  await h.receive(PHONE, { id: 'B', seconds: 5 });
  await h.receive(PHONE, { id: 'C', seconds: 5 });
  await h.chatwootStored('A', 70);
  await h.chatwootStored('C', 72);
  h.clock.now += MINUTE;
  await h.readOnPhone(PHONE, ['B']);
  assert.deepEqual(h.reads, [70]);
});

test('a reply from the phone covers messages of earlier seconds only', async () => {
  const h = await harness();
  await h.receive(PHONE, { id: 'A' });
  await h.receive(PHONE, { id: 'B', seconds: 20 });
  await h.chatwootStored('A', 70);
  await h.chatwootStored('B', 71);
  await h.receive(PHONE, { id: 'REPLY', seconds: 20, fromMe: true });
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.status('B'), 'DELIVERY_ACK');
});

// Chatwoot drops a read whose time lies next to an automatic reply (AutomatedReplyReadFilter).
test('an automatic reply keeps its own time, and a person reading later still counts', async () => {
  const h = await harness();
  await h.receive(PHONE);
  await h.chatwootStored();
  await h.receive(PHONE, { id: 'AUTO', seconds: 2, fromMe: true });
  assert.deepEqual(h.cursorTimes(), [2]); // two seconds after the message: Chatwoot drops it
  h.clock.now += 2 * MINUTE;
  await h.readOnPhone(PHONE); // EVO's row is READ since the automatic reply; Chatwoot's is not
  assert.deepEqual(h.reads, [70, 70]);
  assert.deepEqual(h.cursorTimes(), [2, 120]); // the time of the read, far from the reply
});

// A receipt WhatsApp sends together with the automatic reply must look like the reply itself.
for (const seconds of [1, 5, 19, 59]) {
  test(`an automatic reply after ${seconds} s and its own receipt reach Chatwoot as one read at the reply's time`, async () => {
    const h = await harness();
    await h.receive(PHONE);
    await h.chatwootStored();
    h.clock.now += seconds * 1000;
    await h.receive(PHONE, { id: 'AUTO', seconds, fromMe: true });
    await h.readOnPhone(PHONE);
    assert.deepEqual(h.reads, [70]);
    assert.deepEqual(h.cursorTimes(), [seconds]);
    h.clock.now += MINUTE;
    await h.readOnPhone(PHONE);
    assert.deepEqual(h.reads, [70, 70]);
    assert.deepEqual(h.cursorTimes(), [seconds, seconds + 60]);
  });
}

test('group: a read naming only a message Chatwoot does not have covers the older ones', async () => {
  const h = await harness();
  await h.receive(GROUP, { id: 'A' });
  await h.chatwootStored('A', 70);
  await h.receive(GROUP, { id: 'POLL', seconds: 5 }); // stored by EVO, never bound to Chatwoot
  await h.receive(GROUP, { id: 'B', seconds: 9 });
  await h.chatwootStored('B', 72);
  h.clock.now += MINUTE;
  await h.readGroupOnPhone(GROUP, ['POLL']);
  assert.deepEqual(h.reads, [70]);
  assert.equal(h.status('B'), 'DELIVERY_ACK');
});
