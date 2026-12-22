import type { WAMessage } from 'baileys';
import { EventEmitter2 } from 'eventemitter2';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const downloadMediaMessage = vi.hoisted(() => vi.fn(async () => Buffer.from('media-bytes')));
const uploadFile = vi.hoisted(() => vi.fn(async () => undefined));
const getObjectUrl = vi.hoisted(() => vi.fn(async () => 'https://s3.example.test/object'));
const chatbotEmit = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('baileys')>();
  return { ...actual, downloadMediaMessage };
});

vi.mock('@api/integrations/storage/s3/libs/minio.server', () => ({
  uploadFile,
  getObjectUrl,
}));

vi.mock('@api/server.module', () => ({
  chatbotController: { emit: chatbotEmit },
  waMonitor: {},
  eventManager: {},
}));

vi.mock('@utils/sendTelemetry', () => ({
  sendTelemetry: vi.fn(),
}));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { Events } from '@api/types/wa.types';

type ServiceConstructorArgs = ConstructorParameters<typeof BaileysStartupService>;

interface WebhookPayload {
  key: { id?: string | null; remoteJid?: string | null; fromMe?: boolean | null };
  message?: { base64?: string };
}

type SendDataWebhookFn = (event: string, data: WebhookPayload) => void;

interface BaileysServiceTestAccess {
  localSettings: { readMessages: boolean; readStatus: boolean; groupsIgnore: boolean };
  localWebhook: { enabled: boolean; webhookBase64: boolean };
  localChatwoot: { enabled: boolean };
  client: {
    updateMediaMessage: Mock;
    readMessages: Mock;
    sendPresenceUpdate?: Mock;
  };
  sendDataWebhook: Mock<SendDataWebhookFn>;
  updateChatUnreadMessages: Mock;
  updateMessagesReadedByTimestamp: Mock;
  logger: { log: Mock; error: Mock; verbose: Mock; warn: Mock; info: Mock };
  messageHandle: {
    'messages.upsert': (
      payload: { messages: WAMessage[]; type: 'notify' | 'append' },
      settings: { groupsIgnore: boolean },
    ) => Promise<void>;
  };
  whatsappNumber: Mock;
  sendMessage: Mock;
  sendMessageWithTyping: (jid: string, content: { image: Buffer }) => Promise<WAMessage>;
}

const remoteJid = ['5511', '900000001'].join('') + '@s.whatsapp.net';

function createConfigStub(
  s3Overrides: { ENABLE?: boolean; SAVE_VIDEO?: boolean } = {},
): ServiceConstructorArgs[0] {
  const map: Record<string, unknown> = {
    DATABASE: { SAVE_DATA: { NEW_MESSAGE: true, CONTACTS: false, CHATS: false, HISTORICAL: false } },
    S3: { ENABLE: true, SAVE_VIDEO: true, ...s3Overrides },
    CHATWOOT: { ENABLED: false },
    OPENAI: { ENABLED: false },
    LOG: { BAILEYS: 'error', LEVEL: ['ERROR'], COLOR: false },
    BAILEYS: { RECONNECT: {} },
    WEBHOOK: { GLOBAL: { ENABLED: false } },
    RABBITMQ: { ENABLED: false },
    SQS: { ENABLED: false },
    KAFKA: { ENABLED: false },
    NATS: { ENABLED: false },
    PUSHER: { ENABLED: false },
    WEBSOCKET: { ENABLED: false },
    TELEMETRY: { ENABLED: false },
  };
  return {
    get: vi.fn((key: string) => map[key] ?? {}),
  } as unknown as ServiceConstructorArgs[0];
}

function createService(s3Overrides: { ENABLE?: boolean; SAVE_VIDEO?: boolean } = {}) {
  const configStub = createConfigStub(s3Overrides);
  const prismaStub = {
    message: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'db-msg-1', ...data })),
      update: vi.fn(async () => ({})),
      findFirst: vi.fn(async () => null),
    },
    media: {
      create: vi.fn(async () => ({})),
    },
    contact: {
      findFirst: vi.fn(async () => ({ id: 'c1', remoteJid, pushName: 'Alice' })),
      upsert: vi.fn(async () => ({})),
    },
    chat: {
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({})),
    },
  } as unknown as ServiceConstructorArgs[2];

  const cacheStub = {
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    has: vi.fn(async () => false),
  } as unknown as ServiceConstructorArgs[3];

  const baileysCacheStub = {} as unknown as ServiceConstructorArgs[6];

  const service = new BaileysStartupService(
    configStub,
    new EventEmitter2(),
    prismaStub,
    cacheStub,
    cacheStub,
    cacheStub,
    baileysCacheStub,
  );

  service.instance.id = 'instance-id';
  service.instance.name = 'baileys-test';
  service.instance.wuid = ['5511', '900000099'].join('') + '@s.whatsapp.net';

  const internal = service as unknown as BaileysServiceTestAccess;
  internal.localSettings = { readMessages: false, readStatus: false, groupsIgnore: false };
  internal.localWebhook = { enabled: true, webhookBase64: true };
  internal.localChatwoot = { enabled: false };
  internal.client = { updateMediaMessage: vi.fn(), readMessages: vi.fn() };
  internal.sendDataWebhook = vi.fn<SendDataWebhookFn>();
  internal.updateChatUnreadMessages = vi.fn(async () => undefined);
  internal.updateMessagesReadedByTimestamp = vi.fn(async () => undefined);
  internal.logger = { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() };

  return { service, internal };
}

beforeEach(() => {
  downloadMediaMessage.mockClear();
  uploadFile.mockClear();
  getObjectUrl.mockClear();
  chatbotEmit.mockClear();
});

describe('BaileysStartupService S3 skip does not abort webhook dispatch (#2843)', () => {
  it('still emits MESSAGES_UPSERT and processes subsequent batch items when getBase64FromMediaMessage returns null', async () => {
    const { service, internal } = createService({ ENABLE: true, SAVE_VIDEO: true });
    vi.spyOn(service, 'getBase64FromMediaMessage').mockResolvedValue(null);

    const imageMsg: WAMessage = {
      key: { id: 'IMG-1', remoteJid, fromMe: false },
      pushName: 'Alice',
      messageTimestamp: 1_700_000_000,
      message: {
        imageMessage: {
          mimetype: 'image/png',
          url: 'https://mmg.whatsapp.net/o1/v/t24/f2/m233/test',
          mediaKey: Buffer.alloc(32),
        },
      },
    };
    const followUpText: WAMessage = {
      key: { id: 'TXT-2', remoteJid, fromMe: false },
      pushName: 'Alice',
      messageTimestamp: 1_700_000_001,
      message: { conversation: 'hello after image' },
    };

    await internal.messageHandle['messages.upsert'](
      { messages: [imageMsg, followUpText], type: 'notify' },
      { groupsIgnore: false },
    );

    expect(uploadFile).not.toHaveBeenCalled();

    const upsertCalls = internal.sendDataWebhook.mock.calls.filter(
      ([event]) => event === Events.MESSAGES_UPSERT,
    );
    expect(upsertCalls).toHaveLength(2);
    expect(upsertCalls[0][1].key.id).toBe('IMG-1');
    expect(upsertCalls[0][1].message?.base64).toBe(Buffer.from('media-bytes').toString('base64'));
    expect(upsertCalls[1][1].key.id).toBe('TXT-2');
    expect(chatbotEmit).toHaveBeenCalledTimes(2);
  });

  it('still emits MESSAGES_UPSERT when S3 SAVE_VIDEO is disabled for a video message', async () => {
    const { internal } = createService({ ENABLE: true, SAVE_VIDEO: false });

    const videoMsg: WAMessage = {
      key: { id: 'VID-1', remoteJid, fromMe: false },
      pushName: 'Alice',
      messageTimestamp: 1_700_000_002,
      message: {
        videoMessage: {
          mimetype: 'video/mp4',
          url: 'https://mmg.whatsapp.net/o1/v/t24/f2/m233/video',
          mediaKey: Buffer.alloc(32),
        },
      },
    };

    await internal.messageHandle['messages.upsert'](
      { messages: [videoMsg], type: 'notify' },
      { groupsIgnore: false },
    );

    expect(uploadFile).not.toHaveBeenCalled();
    const upsertCalls = internal.sendDataWebhook.mock.calls.filter(
      ([event]) => event === Events.MESSAGES_UPSERT,
    );
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0][1].key.id).toBe('VID-1');
  });

  it('still emits SEND_MESSAGE and returns messageRaw in sendMessageWithTyping when S3 media is null', async () => {
    const { service, internal } = createService({ ENABLE: true, SAVE_VIDEO: true });
    vi.spyOn(service, 'getBase64FromMediaMessage').mockResolvedValue(null);

    const sentMsg: WAMessage = {
      key: { id: 'OUT-IMG-1', remoteJid, fromMe: true },
      messageTimestamp: 1_700_000_003,
      message: {
        imageMessage: {
          mimetype: 'image/png',
          url: 'https://mmg.whatsapp.net/o1/v/t24/f2/m233/out',
          mediaKey: Buffer.alloc(32),
        },
      },
    };

    internal.whatsappNumber = vi.fn(async () => [{ exists: true, jid: remoteJid }]);
    internal.sendMessage = vi.fn(async () => sentMsg);
    internal.client.sendPresenceUpdate = vi.fn(async () => undefined);

    const result = await internal.sendMessageWithTyping(remoteJid, { image: Buffer.from('x') });

    expect(uploadFile).not.toHaveBeenCalled();
    expect(result).toBeDefined();
    expect(result.key.id).toBe('OUT-IMG-1');
    const sendCalls = internal.sendDataWebhook.mock.calls.filter(
      ([event]) => event === Events.SEND_MESSAGE,
    );
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0][1].key.id).toBe('OUT-IMG-1');
  });
});
