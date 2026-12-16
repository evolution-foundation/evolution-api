import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { PrismaClient } from '@prisma/client';
import EventEmitter2 from 'eventemitter2';
import { Client } from 'pg';

// Reads of one chat arrive in parallel: receipts in the socket's event queue, own
// replies in the chat's ingest lane. Their updates overlap, and two overlapping
// multi-row updates deadlock when PostgreSQL visits the rows in different orders.
const uri = process.env.OWNER_READ_POSTGRES_URL;
process.env.DATABASE_PROVIDER ??= 'postgresql';
process.env.DATABASE_CONNECTION_URI ??= 'postgresql://x:x@127.0.0.1:1/x';

const CHAT = '10000000001@s.whatsapp.net';
const ROWS = 4_000;
const ROUNDS = 15;

test('parallel reads of one chat do not deadlock', { skip: !uri }, async () => {
  const { BaileysStartupService } = await import('../src/api/integrations/channel/whatsapp/whatsapp.baileys.service');
  const { ownerReadRunner } = await import('../src/api/integrations/channel/whatsapp/whatsapp-ingest-runner');
  const schema = `owner_read_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: uri });
  await admin.connect();
  // One connection goes by the index and one by the table: two legal plans, two lock orders.
  const client = (options: string) => {
    const url = new URL(uri!);
    url.searchParams.set('options', `-c search_path=${schema} ${options}`);
    return new PrismaClient({ datasources: { db: { url: url.toString() } } });
  };
  const databases = [
    client('-c enable_seqscan=off -c enable_bitmapscan=off'),
    client('-c enable_indexscan=off -c enable_bitmapscan=off'),
  ];
  const cache: any = { get: async (): Promise<null> => null, set: async () => undefined };
  const settings: any = { CHATWOOT: { ENABLED: false }, LOG: { LEVEL: [], COLOR: false, BAILEYS: 'error' } };
  const config: any = { get: (name: string) => settings[name] ?? {} };
  const services = databases.map((db) => {
    const service: any = new BaileysStartupService(
      config,
      new EventEmitter2(),
      db as any,
      cache,
      cache,
      cache,
      {} as any,
    );
    service.instance.id = 'synthetic-instance';
    service.updateChatUnreadMessages = async () => 0;
    return service;
  });

  // `parallel` removes the lane, to show that the lane is what prevents the deadlock.
  const round = async (parallel: boolean) => {
    const failures: string[] = [];
    const run = ownerReadRunner.run;
    const onError = (ownerReadRunner as any).options.onError;
    (ownerReadRunner as any).options.onError = (_key: string, error: any) => failures.push(String(error?.message));
    if (parallel)
      ownerReadRunner.run = async (key, task) => {
        await task({ stage: () => undefined, timedOut: false }).catch((error: any) =>
          failures.push(String(error.message)),
        );
      };
    try {
      await admin.query(`UPDATE "${schema}"."Message" SET status = 'DELIVERY_ACK'`);
      const named = {
        id: `row-${ROWS}`,
        key: { id: `WA-${ROWS}`, remoteJid: CHAT, fromMe: false },
        messageTimestamp: ROWS,
        chatwootMessageId: null as number | null,
        chatwootConversationId: null as number | null,
      };
      await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          index % 4 < 2
            ? services[index % 2].applyOwnerRead([named], CHAT, ROWS)
            : services[index % 2].applyOwnReplyRead(CHAT, ROWS),
        ),
      );
      const left = await admin.query(
        `SELECT count(*)::int AS n FROM "${schema}"."Message" WHERE status <> 'READ' AND (key->>'fromMe')::boolean = false`,
      );
      return { deadlocks: failures.filter((text) => text.includes('40P01')).length, failures, left: left.rows[0].n };
    } finally {
      ownerReadRunner.run = run;
      (ownerReadRunner as any).options.onError = onError;
    }
  };

  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`CREATE TABLE "${schema}"."Message" (id text PRIMARY KEY, "instanceId" text NOT NULL, key jsonb NOT NULL,
      "messageTimestamp" integer NOT NULL, status varchar(30), "chatwootMessageId" integer, "chatwootConversationId" integer);
      CREATE INDEX ON "${schema}"."Message" ("instanceId", (key->>'remoteJid'), status, "messageTimestamp")
      WHERE ((key->>'fromMe')::boolean = false)`);
    // Newest first in the table, oldest first in the index.
    await admin.query(
      `INSERT INTO "${schema}"."Message" (id, "instanceId", key, "messageTimestamp", status)
      SELECT 'row-' || n, 'synthetic-instance', jsonb_build_object('id', 'WA-' || n, 'remoteJid', $1::text, 'fromMe', false), n, 'DELIVERY_ACK'
      FROM generate_series($2::int, 1, -1) n`,
      [CHAT, ROWS],
    );

    let unprotected = 0;
    for (let i = 0; i < ROUNDS && !unprotected; i += 1) unprotected += (await round(true)).deadlocks;
    assert.ok(unprotected > 0, 'without the lane these reads deadlock');

    for (let i = 0; i < ROUNDS; i += 1) {
      const result = await round(false);
      assert.deepEqual(result.failures, []);
      assert.equal(result.left, 0);
    }
  } finally {
    await Promise.all(databases.map((db) => db.$disconnect()));
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
