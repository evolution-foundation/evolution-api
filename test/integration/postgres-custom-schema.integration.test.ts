import { execSync } from 'node:child_process';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DATABASE_URI } from './env';

vi.mock('@api/server.module', () => ({ waMonitor: {}, chatbotController: {}, eventManager: {} }));

// The migrations and the app both take the schema from the connection URI, as in .env.example.
const SCHEMA = 'evolution-custom';
const uri = new URL(DATABASE_URI);
uri.searchParams.set('schema', SCHEMA);

const db = new Client({ connectionString: DATABASE_URI });
const instanceId = 'custom-schema-instance';
const remoteJid = '5511900000001@s.whatsapp.net';

describe('tables in a schema other than public', () => {
  let prisma: any;
  let baileys: any;
  let chatwoot: any;

  beforeAll(async () => {
    await db.connect();
    await db.query(`DROP SCHEMA IF EXISTS ${db.escapeIdentifier(SCHEMA)} CASCADE`);

    vi.stubEnv('DATABASE_PROVIDER', 'postgresql');
    vi.stubEnv('DATABASE_CONNECTION_URI', uri.toString());
    // Storing the Chatwoot ids also writes to this database when a local .env sets it.
    vi.stubEnv('CHATWOOT_IMPORT_DATABASE_CONNECTION_URI', '');
    execSync('npm run db:deploy', { env: process.env, stdio: 'inherit' });

    const { ConfigService } = await import('@config/env.config');
    const { PrismaRepository } = await import('@api/repository/repository.service');
    const { BaileysStartupService } = await import('@api/integrations/channel/whatsapp/whatsapp.baileys.service');
    const { ChatwootService } = await import('@api/integrations/chatbot/chatwoot/services/chatwoot.service');

    const config = new ConfigService();
    prisma = new PrismaRepository(config);
    baileys = new BaileysStartupService(config, {} as any, prisma, {} as any, {} as any, {} as any, {} as any);
    baileys.setInstance({ instanceName: instanceId, instanceId });
    chatwoot = new ChatwootService({} as any, config, prisma, {} as any);

    await prisma.instance.create({ data: { id: instanceId, name: instanceId, connectionStatus: 'close' } });
    await prisma.contact.create({ data: { instanceId, remoteJid, pushName: 'Ana' } });
    await prisma.chat.create({ data: { instanceId, remoteJid, name: 'Ana' } });
    await prisma.message.createMany({
      data: ['MSG-1', 'MSG-2'].map((id, index) => ({
        instanceId,
        key: { id, remoteJid, fromMe: false },
        messageType: 'conversation',
        message: { conversation: id },
        messageTimestamp: 1700000000 + index,
        source: 'android',
        status: 'DELIVERY_ACK',
      })),
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await db.query(`DROP SCHEMA IF EXISTS ${db.escapeIdentifier(SCHEMA)} CASCADE`);
    await db.end();
    vi.unstubAllEnvs();
  });

  it('lists the chats with their contact and last message', async () => {
    const chats = await baileys.fetchChats({});
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ remoteJid, pushName: 'Ana', lastMessage: { key: { id: 'MSG-2' } } });
  });

  it('finds a stored message by its key', async () => {
    await expect(baileys.getMessage({ id: 'MSG-1' }, true)).resolves.toMatchObject({ key: { id: 'MSG-1' } });
  });

  it('counts the unread messages and marks them as read up to a timestamp', async () => {
    await expect(baileys.updateChatUnreadMessages(remoteJid)).resolves.toBe(2);
    await expect(baileys.updateMessagesReadedByTimestamp(remoteJid, 1700000000)).resolves.toBe(1);
    await expect(baileys.updateChatUnreadMessages(remoteJid)).resolves.toBe(1);
  });

  it('adds a label to a chat, once, and removes it', async () => {
    const labels = async () => (await prisma.chat.findFirst({ where: { instanceId, remoteJid } })).labels;

    await baileys.addLabel('7', instanceId, remoteJid);
    await baileys.addLabel('7', instanceId, remoteJid);
    expect(await labels()).toEqual(['7']);

    await baileys.removeLabel('7', instanceId, remoteJid);
    expect(await labels()).toEqual([]);
  });

  it('stores the Chatwoot ids of a message and reads it back', async () => {
    const instance = { instanceName: instanceId, instanceId };
    await chatwoot.updateChatwootMessageId({ key: { id: 'MSG-1' } }, { messageId: 55, conversationId: 3 }, instance);
    await expect(chatwoot.getMessageByKeyId(instance, 'MSG-1')).resolves.toMatchObject({
      chatwootMessageId: 55,
      chatwootConversationId: 3,
    });
  });
});
