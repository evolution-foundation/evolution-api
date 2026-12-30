import type { WAMessage } from 'baileys';
import { EventEmitter2 } from 'eventemitter2';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const s3 = vi.hoisted(() => ({
  uploadFile: vi.fn(async (): Promise<unknown> => ({ etag: 'etag' })),
  getObjectUrl: vi.fn(async () => 'https://s3.example/bucket/object'),
}));

const chatbotEmit = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@api/integrations/storage/s3/libs/minio.server', () => s3);
vi.mock('@api/server.module', () => ({ chatbotController: { emit: chatbotEmit }, waMonitor: {}, eventManager: {} }));
vi.mock('@utils/sendTelemetry', () => ({ sendTelemetry: vi.fn() }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { Events } from '@api/types/wa.types';

type ServiceConstructorArgs = ConstructorParameters<typeof BaileysStartupService>;
type S3Config = { ENABLE: boolean; SAVE_VIDEO: boolean };
type Payload = { key: { id?: string | null }; message: Record<string, unknown> };
type Downloaded = { buffer: Buffer; mediaType: string; fileName: string; size: { fileLength: { low: number } } };

interface UploadAccess {
  uploadReceivedMediaToS3: (message: WAMessage, messageRaw: Payload, storedMessageId?: string) => Promise<void>;
  getBase64FromMediaMessage: Mock<() => Promise<Downloaded | null>>;
  logger: { error: Mock };
  prismaRepository: { media: { create: Mock }; message: { update: Mock } };
}

interface HandlerAccess {
  localSettings: Record<string, boolean>;
  localWebhook: Record<string, boolean>;
  localChatwoot: Record<string, boolean>;
  client: Record<string, Mock>;
  logger: Record<string, Mock>;
  sendDataWebhook: Mock<(event: string, data: Payload) => void>;
  updateChatUnreadMessages: Mock;
  updateMessagesReadedByTimestamp: Mock;
  getBase64FromMediaMessage: Mock<() => Promise<Downloaded | null>>;
  prismaRepository: { media: { create: Mock } };
  whatsappNumber: Mock;
  sendMessage: Mock<() => Promise<WAMessage>>;
  sendMessageWithTyping: (number: string, message: Record<string, unknown>) => Promise<Payload>;
  messageHandle: {
    'messages.upsert': (
      payload: { messages: WAMessage[]; type: 'notify' },
      settings: { groupsIgnore: boolean },
    ) => Promise<void>;
  };
}

const remoteJid = ['5511', '900000001'].join('') + '@s.whatsapp.net';

const audio: WAMessage = {
  key: { id: 'AUDIO-1', remoteJid, fromMe: false },
  message: { audioMessage: { url: 'https://mmg.whatsapp.net/a', mediaKey: Buffer.alloc(32), mimetype: 'audio/ogg' } },
};

const video: WAMessage = {
  key: { id: 'VIDEO-1', remoteJid, fromMe: false },
  message: { videoMessage: { url: 'https://mmg.whatsapp.net/v', mediaKey: Buffer.alloc(32), mimetype: 'video/mp4' } },
};

const downloaded = (fileName = 'AUDIO-1.ogg'): Downloaded => ({
  buffer: Buffer.from('ogg'),
  mediaType: 'audio',
  fileName,
  size: { fileLength: { low: 3 } },
});

const raw = (message: WAMessage): Payload => ({ key: message.key, message: { ...message.message } });

function fakeService(s3Config: S3Config = { ENABLE: true, SAVE_VIDEO: true }): UploadAccess {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { id: 'instance-id', name: 'baileys-test' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    configService: { get: vi.fn((key: string) => (key === 'S3' ? s3Config : {})) },
    getBase64FromMediaMessage: vi.fn(async () => downloaded()),
    prismaRepository: {
      media: { create: vi.fn(async () => ({})) },
      message: { update: vi.fn(async () => ({})) },
    },
  });
  return service;
}

function handlerService(s3Config: S3Config = { ENABLE: true, SAVE_VIDEO: true }, storeMessages = false) {
  const config: Record<string, unknown> = {
    DATABASE: { SAVE_DATA: { NEW_MESSAGE: storeMessages, CONTACTS: false, CHATS: false, HISTORICAL: false } },
    S3: s3Config,
    CHATWOOT: { ENABLED: false },
    OPENAI: { ENABLED: false },
    LOG: { BAILEYS: 'error', LEVEL: ['ERROR'], COLOR: false },
  };
  const configStub = { get: vi.fn((key: string) => config[key] ?? {}) } as unknown as ServiceConstructorArgs[0];
  const prismaStub = {
    message: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: `db-${data.keyId ?? 'msg'}`,
        ...data,
      })),
      update: vi.fn(async () => ({})),
      findFirst: vi.fn(async () => null),
    },
    media: { create: vi.fn(async () => ({})) },
    contact: { findFirst: vi.fn(async () => null), upsert: vi.fn(async () => ({})) },
    chat: { findFirst: vi.fn(async () => null), updateMany: vi.fn(async () => ({})) },
  } as unknown as ServiceConstructorArgs[2];
  const cacheStub = {
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    has: vi.fn(async () => false),
  } as unknown as ServiceConstructorArgs[3];

  const service = new BaileysStartupService(
    configStub,
    new EventEmitter2(),
    prismaStub,
    cacheStub,
    cacheStub,
    cacheStub,
    {} as ServiceConstructorArgs[6],
  );
  service.instance.id = 'instance-id';
  service.instance.name = 'baileys-test';
  service.instance.wuid = ['5511', '900000099'].join('') + '@s.whatsapp.net';

  const internal = service as unknown as HandlerAccess;
  internal.localSettings = { readMessages: false, readStatus: false, groupsIgnore: false };
  internal.localWebhook = { enabled: false, webhookBase64: false };
  internal.localChatwoot = { enabled: false };
  internal.client = { updateMediaMessage: vi.fn(), readMessages: vi.fn() };
  internal.logger = { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() };
  internal.sendDataWebhook = vi.fn();
  internal.updateChatUnreadMessages = vi.fn(async () => undefined);
  internal.updateMessagesReadedByTimestamp = vi.fn(async () => undefined);
  internal.getBase64FromMediaMessage = vi.fn(async () => downloaded());
  return internal;
}

const webhooksOf = (internal: HandlerAccess, name: Events) =>
  internal.sendDataWebhook.mock.calls.filter(([event]) => event === name).map(([, data]) => data);

const upsertWebhooks = (internal: HandlerAccess) => webhooksOf(internal, Events.MESSAGES_UPSERT);

beforeEach(() => {
  s3.uploadFile.mockClear();
  s3.getObjectUrl.mockClear();
  chatbotEmit.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('BaileysStartupService.uploadReceivedMediaToS3', () => {
  it('sends the mediaUrl in the webhook payload when the message is not stored', async () => {
    const service = fakeService();
    const messageRaw = raw(audio);

    await service.uploadReceivedMediaToS3(audio, messageRaw);

    expect(s3.uploadFile).toHaveBeenCalledOnce();
    expect(messageRaw.message.mediaUrl).toBe('https://s3.example/bucket/object');
    expect(service.prismaRepository.media.create).not.toHaveBeenCalled();
    expect(service.prismaRepository.message.update).not.toHaveBeenCalled();
  });

  it('links the media to the stored message and saves the mediaUrl on it', async () => {
    const service = fakeService();
    const messageRaw = raw(audio);

    await service.uploadReceivedMediaToS3(audio, messageRaw, 'message-id');

    expect(service.prismaRepository.media.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ messageId: 'message-id', instanceId: 'instance-id', type: 'audio' }),
    });
    expect(service.prismaRepository.message.update).toHaveBeenCalledWith({
      where: { id: 'message-id' },
      data: expect.objectContaining({
        message: expect.objectContaining({ mediaUrl: 'https://s3.example/bucket/object' }),
      }),
    });
  });

  it('keeps the object key inside the instance folder when the file name has path segments', async () => {
    const service = fakeService();
    service.getBase64FromMediaMessage.mockResolvedValueOnce(downloaded('../../../../other/file.pdf'));

    await service.uploadReceivedMediaToS3(audio, raw(audio));

    expect(s3.uploadFile.mock.calls[0][0]).toBe(
      ['instance-id', remoteJid, 'AUDIO-1', 'audio', '.._.._.._.._other_file.pdf'].join('/'),
    );
  });

  it('does not let a dot segment climb out of its place in the object key', async () => {
    const service = fakeService();
    const message: WAMessage = { ...audio, key: { ...audio.key, id: '..' } };
    service.getBase64FromMediaMessage.mockResolvedValueOnce(downloaded('..'));

    await service.uploadReceivedMediaToS3(message, raw(message));

    expect(s3.uploadFile.mock.calls[0][0]).toBe(['instance-id', remoteJid, '_', 'audio', '_'].join('/'));
  });

  it('uses the same object key when the same message is delivered again', async () => {
    vi.useFakeTimers();
    const service = fakeService();

    await service.uploadReceivedMediaToS3(audio, raw(audio));
    vi.advanceTimersByTime(1_000);
    await service.uploadReceivedMediaToS3(audio, raw(audio));

    expect(s3.uploadFile.mock.calls[0][0]).toBe(s3.uploadFile.mock.calls[1][0]);
  });

  it('publishes no mediaUrl when the S3 client reports a failed upload', async () => {
    const service = fakeService();
    const messageRaw = raw(audio);
    s3.uploadFile.mockResolvedValueOnce(new Error('bucket down'));

    await service.uploadReceivedMediaToS3(audio, messageRaw, 'message-id');

    expect(s3.getObjectUrl).not.toHaveBeenCalled();
    expect(service.prismaRepository.media.create).not.toHaveBeenCalled();
    expect(messageRaw.message).not.toHaveProperty('mediaUrl');
    expect(service.logger.error).toHaveBeenCalled();
  });

  it('saves the media row even when the object URL cannot be generated', async () => {
    const service = fakeService();
    const messageRaw = raw(audio);
    s3.getObjectUrl.mockRejectedValueOnce(new Error('cannot sign'));

    await service.uploadReceivedMediaToS3(audio, messageRaw, 'message-id');

    expect(service.prismaRepository.media.create).toHaveBeenCalledOnce();
    expect(messageRaw.message).not.toHaveProperty('mediaUrl');
  });

  it('publishes no mediaUrl when the media row cannot be saved', async () => {
    const service = fakeService();
    const messageRaw = raw(audio);
    service.prismaRepository.media.create.mockRejectedValueOnce(new Error('db down'));

    await service.uploadReceivedMediaToS3(audio, messageRaw, 'message-id');

    expect(service.prismaRepository.message.update).not.toHaveBeenCalled();
    expect(messageRaw.message).not.toHaveProperty('mediaUrl');
  });

  it('stops waiting for a stalled upload and lets the caller go on', async () => {
    vi.useFakeTimers();
    const service = fakeService();
    const messageRaw = raw(audio);
    s3.uploadFile.mockReturnValueOnce(new Promise(() => undefined));

    const pending = service.uploadReceivedMediaToS3(audio, messageRaw);
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(pending).resolves.toBeUndefined();
    expect(messageRaw.message).not.toHaveProperty('mediaUrl');
    expect(service.logger.error).toHaveBeenCalled();
  });

  it('keeps fields added after a timeout out of the stored message', async () => {
    vi.useFakeTimers();
    const service = fakeService();
    const messageRaw = raw(audio);
    let finishUpload: (value: unknown) => void = () => undefined;
    s3.uploadFile.mockReturnValueOnce(new Promise((resolve) => (finishUpload = resolve)));

    const pending = service.uploadReceivedMediaToS3(audio, messageRaw, 'message-id');
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    messageRaw.message.base64 = 'webhook-only';
    finishUpload({ etag: 'etag' });
    await vi.runAllTimersAsync();

    const [{ data }] = service.prismaRepository.message.update.mock.calls[0];
    expect(data.message).not.toHaveProperty('base64');
    expect(data.message.mediaUrl).toBe('https://s3.example/bucket/object');
  });

  it('logs an upload that fails after the timeout', async () => {
    vi.useFakeTimers();
    const service = fakeService();
    let failUpload: (error: Error) => void = () => undefined;
    s3.uploadFile.mockReturnValueOnce(new Promise((_, reject) => (failUpload = reject)));

    const pending = service.uploadReceivedMediaToS3(audio, raw(audio), 'message-id');
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    failUpload(new Error('bucket down'));
    await vi.runAllTimersAsync();

    expect(service.logger.error).toHaveBeenCalledTimes(2);
    expect(service.logger.error.mock.calls[1][0]).toContain('bucket down');
  });

  it('skips a video when S3_SAVE_VIDEO is off and lets the caller go on', async () => {
    const service = fakeService({ ENABLE: true, SAVE_VIDEO: false });
    const messageRaw = raw(video);

    await expect(service.uploadReceivedMediaToS3(video, messageRaw)).resolves.toBeUndefined();

    expect(service.getBase64FromMediaMessage).not.toHaveBeenCalled();
    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(messageRaw.message).not.toHaveProperty('mediaUrl');
  });

  it('skips the upload when the media cannot be downloaded', async () => {
    const service = fakeService();
    service.getBase64FromMediaMessage.mockResolvedValueOnce(null);

    await expect(service.uploadReceivedMediaToS3(audio, raw(audio))).resolves.toBeUndefined();

    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  it('logs a failed upload instead of throwing it at the caller', async () => {
    const service = fakeService();
    s3.uploadFile.mockRejectedValueOnce(new Error('bucket down'));

    await expect(service.uploadReceivedMediaToS3(audio, raw(audio), 'message-id')).resolves.toBeUndefined();

    expect(service.logger.error).toHaveBeenCalled();
    expect(service.prismaRepository.media.create).not.toHaveBeenCalled();
  });
});

describe('messages.upsert with S3 enabled', () => {
  const followUp: WAMessage = {
    key: { id: 'TEXT-2', remoteJid, fromMe: false },
    messageTimestamp: 1_700_000_001,
    message: { conversation: 'after the media' },
  };

  it('sends the mediaUrl in the MESSAGES_UPSERT webhook when messages are not stored', async () => {
    const internal = handlerService();

    await internal.messageHandle['messages.upsert']({ messages: [audio], type: 'notify' }, { groupsIgnore: false });

    const [webhook] = upsertWebhooks(internal);
    expect(webhook.key.id).toBe('AUDIO-1');
    expect(webhook.message.mediaUrl).toBe('https://s3.example/bucket/object');
  });

  it('still emits the webhook and handles the next message when the media cannot be downloaded', async () => {
    const internal = handlerService({ ENABLE: true, SAVE_VIDEO: true }, true);
    internal.getBase64FromMediaMessage.mockResolvedValueOnce(null);

    await internal.messageHandle['messages.upsert'](
      { messages: [audio, followUp], type: 'notify' },
      { groupsIgnore: false },
    );

    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(upsertWebhooks(internal).map((webhook) => webhook.key.id)).toEqual(['AUDIO-1', 'TEXT-2']);
    expect(chatbotEmit).toHaveBeenCalledTimes(2);
  });

  it('still emits the webhook and handles the next message when a video is skipped', async () => {
    const internal = handlerService({ ENABLE: true, SAVE_VIDEO: false }, true);

    await internal.messageHandle['messages.upsert'](
      { messages: [video, followUp], type: 'notify' },
      { groupsIgnore: false },
    );

    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(upsertWebhooks(internal).map((webhook) => webhook.key.id)).toEqual(['VIDEO-1', 'TEXT-2']);
  });
});

describe('sendMessageWithTyping with S3 enabled', () => {
  const sentImage: WAMessage = {
    key: { id: 'OUT-IMAGE-1', remoteJid, fromMe: true },
    messageTimestamp: 1_700_000_002,
    message: { imageMessage: { url: 'https://mmg.whatsapp.net/i', mediaKey: Buffer.alloc(32), mimetype: 'image/png' } },
  };

  const sentVideo: WAMessage = {
    key: { id: 'OUT-VIDEO-1', remoteJid, fromMe: true },
    messageTimestamp: 1_700_000_003,
    message: { videoMessage: { url: 'https://mmg.whatsapp.net/v', mediaKey: Buffer.alloc(32), mimetype: 'video/mp4' } },
  };

  const send = (internal: HandlerAccess, sent: WAMessage) => {
    internal.whatsappNumber = vi.fn(async () => [{ exists: true, jid: remoteJid }]);
    internal.sendMessage = vi.fn(async () => sent);
    return internal.sendMessageWithTyping(remoteJid, { image: Buffer.from('png') });
  };

  it('returns the sent message and emits SEND_MESSAGE when the media cannot be downloaded', async () => {
    const internal = handlerService({ ENABLE: true, SAVE_VIDEO: true }, true);
    internal.getBase64FromMediaMessage.mockResolvedValueOnce(null);

    const result = await send(internal, sentImage);

    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(result?.key.id).toBe('OUT-IMAGE-1');
    expect(webhooksOf(internal, Events.SEND_MESSAGE).map((webhook) => webhook.key.id)).toEqual(['OUT-IMAGE-1']);
  });

  it('returns the sent message and emits SEND_MESSAGE when a video is skipped', async () => {
    const internal = handlerService({ ENABLE: true, SAVE_VIDEO: false }, true);

    const result = await send(internal, sentVideo);

    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(result?.key.id).toBe('OUT-VIDEO-1');
    expect(webhooksOf(internal, Events.SEND_MESSAGE).map((webhook) => webhook.key.id)).toEqual(['OUT-VIDEO-1']);
  });

  it('sends the mediaUrl in the SEND_MESSAGE webhook and links the media to the stored message', async () => {
    const internal = handlerService({ ENABLE: true, SAVE_VIDEO: true }, true);
    internal.getBase64FromMediaMessage.mockResolvedValueOnce(downloaded('OUT-IMAGE-1.png'));

    const result = await send(internal, sentImage);

    const [webhook] = webhooksOf(internal, Events.SEND_MESSAGE);
    expect(webhook.message.mediaUrl).toBe('https://s3.example/bucket/object');
    expect(result?.message.mediaUrl).toBe('https://s3.example/bucket/object');
    expect(internal.prismaRepository.media.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ messageId: 'db-msg' }),
    });
  });
});
