/* eslint-disable */
// Task 67 recovery: native Message rows that a stuck WhatsApp ingest lane never wrote.
//
// From 2026-12-14 ~08:57Z a group video's Chatwoot delivery never settled in 12
// instances (Baileys media download hang). Its chat lane waited for it forever, so
// every later message of that chat in those instances reached Chatwoot (the ledger
// row is confirmed) but never got its native Message row. A restart drops the
// stuck in-memory tasks; this script writes the missing rows afterwards.
//
// Source: the durable inbound ledger (ChatwootInboundDelivery). Its payload is the
// frozen messageRaw the lane would have inserted (key, pushName, status, message,
// contextInfo, messageType, messageTimestamp, instanceId, source), with the
// persisted byte encoding; a confirmed row's result carries the Chatwoot ids.
// Only live rows count (message time within LIVE_SKEW_MIN of admission), so
// stored-history imports are never turned into native rows.
//
// Optional (PEER_COPY=1): chat messages that never entered this instance's ledger
// (non-durable types) are copied from another instance's native row of the same
// key: received copies only (fromMe=false), instanceId swapped, Chatwoot and
// session fields cleared.
//
// Not restored: S3 media copies (Media rows / mediaUrl; media stays downloadable
// from the message itself while WhatsApp keeps it), unread counters, webhooks.
//
// Run inside evo-api, from /evolution (so @prisma/client resolves):
//   docker cp task67-recover-native-rows.js evo-api:/evolution/
//   docker exec -w /evolution evo-api node task67-recover-native-rows.js            # dry run
//   docker exec -w /evolution -e MODE=apply evo-api node task67-recover-native-rows.js
// Env: SINCE (ISO, default 2026-12-14T08:30:00Z), UNTIL (ISO, default now - 10 min),
//      INSTANCES (comma names), PEER (one remoteJid), LIVE_SKEW_MIN (default 60),
//      PEER_COPY=1, MODE=dry-run|apply. Output: aggregates only.

const { PrismaClient } = require('@prisma/client');

const MODE = (process.env.MODE || 'dry-run').trim();
if (MODE !== 'dry-run' && MODE !== 'apply') throw new Error('MODE must be dry-run or apply');
const SINCE = new Date(process.env.SINCE || '2026-12-14T08:30:00Z');
const UNTIL = new Date(process.env.UNTIL || Date.now() - 10 * 60 * 1000);
const INSTANCES = (process.env.INSTANCES || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PEER = (process.env.PEER || '').trim() || null;
const LIVE_SKEW_S = Math.max(1, Number(process.env.LIVE_SKEW_MIN || 60)) * 60;
const PEER_COPY = process.env.PEER_COPY === '1';
if (!(SINCE < UNTIL)) throw new Error('SINCE must be before UNTIL');

const SOURCES = new Set(['ios', 'android', 'web', 'unknown', 'desktop']);
const prisma = new PrismaClient();

const count = (map, key) => map.set(key, (map.get(key) || 0) + 1);
const print = (title, map) => {
  console.log(title);
  for (const [key, n] of [...map.entries()].sort((a, b) => b[1] - a[1])) console.log('  ' + String(key).padEnd(34) + n);
};

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// The native row the ingest lane would have created for this ledger payload.
function nativeRowFromLedger(row) {
  const p = row.payload || {};
  const key = p.key;
  if (!key || typeof key.id !== 'string' || typeof key.remoteJid !== 'string' || typeof key.fromMe !== 'boolean')
    return { error: 'no_key' };
  if (p.instanceId && p.instanceId !== row.instanceId) return { error: 'instance_mismatch' };
  if (typeof p.messageType !== 'string' || !p.message || typeof p.message !== 'object') return { error: 'no_message' };
  const ts = Number(p.messageTimestamp);
  if (!Number.isSafeInteger(ts) || ts <= 0) return { error: 'no_timestamp' };
  const result = row.result && typeof row.result === 'object' ? row.result : {};
  const ids =
    positiveInt(result.id) && positiveInt(result.inbox_id) && positiveInt(result.conversation_id)
      ? {
          chatwootMessageId: result.id,
          chatwootInboxId: result.inbox_id,
          chatwootConversationId: result.conversation_id,
          chatwootContactInboxSourceId:
            typeof result.contact_inbox_source_id === 'string' ? result.contact_inbox_source_id.slice(0, 100) : null,
        }
      : {};
  return {
    data: {
      key,
      pushName: typeof p.pushName === 'string' ? p.pushName.slice(0, 100) : null,
      participant: typeof p.participant === 'string' ? p.participant.slice(0, 100) : null,
      messageType: p.messageType.slice(0, 100),
      message: p.message,
      contextInfo: p.contextInfo ?? undefined,
      source: SOURCES.has(p.source) ? p.source : 'unknown',
      messageTimestamp: ts,
      status: typeof p.status === 'string' ? p.status.slice(0, 30) : null,
      instanceId: row.instanceId,
      ...ids,
    },
  };
}

async function nativeRowExists(instanceId, keyId) {
  // Any row of this WhatsApp key id in the instance (any chat/direction): never a second one.
  const rows = await prisma.$queryRaw`
    SELECT 1 FROM "Message" WHERE "instanceId" = ${instanceId} AND (key ->> 'id') = ${keyId} LIMIT 1`;
  return rows.length > 0;
}

async function main() {
  const instances = await prisma.instance.findMany({ select: { id: true, name: true, ownerJid: true } });
  const byId = new Map(instances.map((i) => [i.id, i]));
  const wanted = INSTANCES.length ? new Set(instances.filter((i) => INSTANCES.includes(i.name)).map((i) => i.id)) : null;
  if (wanted && wanted.size !== INSTANCES.length) throw new Error('unknown instance name in INSTANCES');

  // Ledger rows of the window that have no native row of their key in their instance.
  const ledger = await prisma.$queryRaw`
    SELECT d.id, d."instanceId", d.peer, d.state, d.payload, d.result, d."createdAt"
    FROM "ChatwootInboundDelivery" d
    WHERE d."createdAt" >= ${SINCE} AND d."createdAt" < ${UNTIL}
      AND NOT EXISTS (
        SELECT 1 FROM "Message" m
        WHERE m."instanceId" = d."instanceId" AND (m.key ->> 'id') = (d.payload -> 'key' ->> 'id'))
    ORDER BY d."createdAt"`;

  const perInstance = new Map();
  const perType = new Map();
  const perState = new Map();
  const skipped = new Map();
  const plan = [];
  for (const row of ledger) {
    if (wanted && !wanted.has(row.instanceId)) continue;
    if (PEER && row.peer !== PEER) continue;
    const createdS = new Date(row.createdAt).getTime() / 1000;
    const ts = Number(row.payload?.messageTimestamp);
    if (!(Math.abs(createdS - ts) <= LIVE_SKEW_S)) {
      count(skipped, 'history_or_old_row');
      continue;
    }
    const built = nativeRowFromLedger(row);
    if (built.error) {
      count(skipped, built.error);
      continue;
    }
    const name = byId.get(row.instanceId)?.name || row.instanceId.slice(0, 8);
    count(perInstance, name);
    count(perType, built.data.messageType);
    count(perState, row.state + (built.data.chatwootMessageId ? ' +cw_ids' : ' no_cw_ids'));
    plan.push(built.data);
  }

  console.log(
    JSON.stringify({
      mode: MODE,
      since: SINCE.toISOString(),
      until: UNTIL.toISOString(),
      instances: wanted ? INSTANCES : 'all',
      peer: PEER ? 'one' : 'all',
      ledgerRowsWithoutNative: ledger.length,
      toCreateFromLedger: plan.length,
      distinctChats: new Set(plan.map((d) => d.instanceId + '|' + d.key.remoteJid)).size,
      oldestMessage: plan.length ? new Date(Math.min(...plan.map((d) => d.messageTimestamp)) * 1000).toISOString() : null,
      newestMessage: plan.length ? new Date(Math.max(...plan.map((d) => d.messageTimestamp)) * 1000).toISOString() : null,
    }),
  );
  print('per instance:', perInstance);
  print('per message type:', perType);
  print('per ledger state:', perState);
  print('skipped:', skipped);

  // Optional: received chat messages missing here but stored by another instance,
  // limited to the chats the ledger shows this instance was receiving.
  const peerPlan = [];
  if (PEER_COPY && plan.length) {
    const chats = new Map();
    for (const d of plan) {
      const k = d.instanceId + '|' + d.key.remoteJid;
      if (!chats.has(k)) chats.set(k, { instanceId: d.instanceId, remoteJid: d.key.remoteJid });
    }
    const sinceS = Math.floor(SINCE.getTime() / 1000);
    const untilS = Math.floor(UNTIL.getTime() / 1000);
    const peerTypes = new Map();
    for (const { instanceId, remoteJid } of chats.values()) {
      const own = byId.get(instanceId);
      const candidates = await prisma.$queryRaw`
        SELECT DISTINCT ON (m.key ->> 'id') m.key, m."pushName", m.participant, m."messageType", m.message,
               m."contextInfo", m.source, m."messageTimestamp", m.status
        FROM "Message" m
        WHERE m."instanceId" <> ${instanceId} AND (m.key ->> 'remoteJid') = ${remoteJid}
          AND (m.key ->> 'fromMe') = 'false' AND m."messageTimestamp" BETWEEN ${sinceS} AND ${untilS}
          AND NOT EXISTS (SELECT 1 FROM "Message" x WHERE x."instanceId" = ${instanceId} AND (x.key ->> 'id') = (m.key ->> 'id'))
        ORDER BY m.key ->> 'id', m."messageTimestamp"`;
      for (const c of candidates) {
        if (plan.some((d) => d.instanceId === instanceId && d.key.id === c.key.id)) continue;
        // Our own message seen from another instance is not a received copy here.
        const author = String(c.key.participant || c.participant || '');
        if (own?.ownerJid && author && author.split('@')[0] === String(own.ownerJid).split('@')[0]) continue;
        count(peerTypes, c.messageType);
        peerPlan.push({
          key: c.key,
          pushName: c.pushName,
          participant: c.participant,
          messageType: c.messageType,
          message: c.message,
          contextInfo: c.contextInfo ?? undefined,
          source: c.source,
          messageTimestamp: c.messageTimestamp,
          status: c.status,
          instanceId,
        });
      }
    }
    console.log(JSON.stringify({ peerCopyCandidates: peerPlan.length }));
    print('peer copy per message type:', peerTypes);
  }

  if (MODE !== 'apply') {
    console.log('dry run: nothing written');
    return;
  }
  let created = 0;
  let existed = 0;
  const all = [...plan, ...peerPlan].sort((a, b) => a.messageTimestamp - b.messageTimestamp);
  for (const data of all) {
    if (await nativeRowExists(data.instanceId, data.key.id)) {
      existed++;
      continue;
    }
    await prisma.message.create({ data });
    created++;
  }
  console.log(JSON.stringify({ applied: true, created, alreadyPresent: existed }));
}

main()
  .catch((error) => {
    console.error('failed:', error && error.message ? error.message.slice(0, 300) : 'error');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
