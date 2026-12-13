-- Single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside the
-- implicit transaction Postgres opens for a multi-statement query.
-- Expression index, not representable in the Prisma schema.
-- Serves the unread count and the read-status update per chat, which filter by
-- instanceId and key->>'remoteJid' and were scanning the whole table.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Message_instanceId_remoteJid_idx" ON "Message"("instanceId", (("key"->>'remoteJid')));
