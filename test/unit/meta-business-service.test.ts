import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';
import { Events } from '@api/types/wa.types';

const number = ['5511', '900000001'].join('');
const remoteJid = `${number}@s.whatsapp.net`;

// A service with only what the tested methods touch; the methods themselves come from the real prototype.
function fakeService(stored: Record<string, any> = {}) {
  const service = Object.create(BusinessStartupService.prototype);
  Object.assign(service, {
    // `instance` first: the instanceId setter writes into it.
    instance: { name: 'meta-test' },
    instanceId: 'instance-id',
    phoneNumber: number,
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    configService: { get: (key: string) => (key === 'CHATWOOT' ? { ENABLED: false } : {}) },
    sendDataWebhook: vi.fn(),
    post: vi.fn().mockResolvedValue({ messages: [{ id: 'wamid.sent' }] }),
    getIdMedia: vi.fn().mockResolvedValue('media-id'),
    prismaRepository: {
      message: {
        findFirst: vi.fn(async ({ where }) => stored[where.key.equals] ?? null),
        create: vi.fn(),
      },
      messageUpdate: { create: vi.fn() },
    },
  });
  return service;
}

const storedMessage = (id: string) => ({ id: `db-${id}`, key: { id, remoteJid, fromMe: true } });
const status = (id: string, extra: Record<string, any> = {}) => ({
  id,
  status: 'read',
  recipient_id: number,
  ...extra,
});

function updatedIds(service: any, event = Events.MESSAGES_UPDATE) {
  return service.sendDataWebhook.mock.calls.filter(([e]) => e === event).map(([, data]) => data.keyId ?? data.id);
}

describe('BusinessStartupService.messageHandle, status batches', () => {
  it('keeps going after a status for a message that is not in the database', async () => {
    const service = fakeService({ 'wamid.known': storedMessage('wamid.known') });
    await service.messageHandle({ statuses: [status('wamid.foreign'), status('wamid.known')] }, {}, {});
    expect(updatedIds(service)).toEqual(['wamid.known']);
  });

  it('keeps going after an ignored group status', async () => {
    const service = fakeService({ 'wamid.known': storedMessage('wamid.known') });
    const group = status('wamid.group', { recipient_id: ['120363', '000000001@g.us'].join('') });
    await service.messageHandle({ statuses: [group, status('wamid.known')] }, {}, { groups_ignore: true });
    expect(updatedIds(service)).toEqual(['wamid.known']);
  });

  it('keeps going after a deleted message', async () => {
    const service = fakeService({ 'wamid.a': storedMessage('wamid.a'), 'wamid.b': storedMessage('wamid.b') });
    const deleted = { id: 'wamid.a', recipient_id: number, message: null, status: undefined };
    await service.messageHandle({ statuses: [deleted, status('wamid.b')] }, {}, {});
    expect(updatedIds(service, Events.MESSAGES_DELETE)).toEqual(['wamid.a']);
    expect(updatedIds(service)).toEqual(['wamid.b']);
  });
});

describe('BusinessStartupService.audioWhatsapp', () => {
  it('sends audio from a URL without a file extension, as Chatwoot attachments are served', async () => {
    const service = fakeService();
    const audio = 'https://chatwoot.example.com/rails/active_storage/blobs/redirect/eyJfcmFpbHMiOnt9/audio';

    await service.audioWhatsapp({ number, audio });

    expect(service.post).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'audio', audio: { link: audio } }),
      'messages',
    );
  });

  it('uploads Ogg/Opus base64 voice notes as audio/ogg with the opus codec, not audio/mpeg', async () => {
    const service = fakeService();
    const oggOpus = Buffer.concat([
      Buffer.from('OggS', 'latin1'),
      Buffer.from([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 19]),
      Buffer.from('OpusHead', 'latin1'),
      Buffer.alloc(43),
    ]);

    const media = await service.processAudio(oggOpus.toString('base64'), number, undefined);

    const uploaded = service.getIdMedia.mock.calls[0][0];
    expect(uploaded.mimetype).toBe('audio/ogg; codecs=opus');
    expect(uploaded.fileName).toMatch(/\.ogg$/);
    expect(media).toEqual(expect.objectContaining({ id: 'media-id', type: 'id', mimetype: 'audio/ogg; codecs=opus' }));
  });

  it('keeps base64 MP3 uploads as audio/mpeg', async () => {
    const service = fakeService();
    const mp3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(54)]);

    const media = await service.processAudio(mp3.toString('base64'), number, undefined);

    expect(service.getIdMedia.mock.calls[0][0]).toEqual(
      expect.objectContaining({ mimetype: 'audio/mpeg', fileName: expect.stringMatching(/\.mp3$/) }),
    );
    expect(media.mimetype).toBe('audio/mpeg');
  });
});

describe('BusinessStartupService, Chatwoot settings before the first message', () => {
  const settingsRow = {
    enabled: true,
    accountId: '1',
    token: 'token',
    url: 'http://chatwoot.local',
    nameInbox: 'meta',
  };
  const webhook = {
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { display_phone_number: '15550000000', phone_number_id: '123456789012345' },
              messages: [{ from: number, id: 'wamid.in', timestamp: '1700000000', type: 'text', text: { body: 'hi' } }],
            },
          },
        ],
      },
    ],
  };

  // The real loadChatwoot() runs and reads the settings row through this repository mock (null: no row).
  const withChatwoot = (row: Record<string, unknown> | null = settingsRow) => {
    const service = fakeService();
    service.configService = { get: (key: string) => (key === 'CHATWOOT' ? { ENABLED: true } : {}) };
    service.chatwootService = { eventWhatsapp: vi.fn(async () => undefined) };
    service.localChatwoot = {};
    service.prismaRepository.chatwoot = { findUnique: vi.fn(async () => row) };
    return service;
  };

  it('copies to Chatwoot a message sent before any webhook, only once the settings are read', async () => {
    const service = withChatwoot();
    let read!: () => void;
    service.prismaRepository.chatwoot.findUnique = vi.fn(
      () =>
        new Promise((resolve) => {
          read = () => resolve(settingsRow);
        }),
    );

    const sending = service.textMessage({ number, text: 'hello' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.prismaRepository.chatwoot.findUnique).toHaveBeenCalled();
    expect(service.chatwootService.eventWhatsapp).not.toHaveBeenCalled();

    read();
    await sending;
    expect(service.chatwootService.eventWhatsapp).toHaveBeenCalledWith(
      Events.SEND_MESSAGE,
      expect.anything(),
      expect.objectContaining({ key: expect.objectContaining({ fromMe: true }) }),
    );
  });

  it('reads the settings of an instance without a Chatwoot row only once', async () => {
    const service = withChatwoot(null);

    await service.textMessage({ number, text: 'one' });
    await service.textMessage({ number, text: 'two' });

    expect(service.prismaRepository.chatwoot.findUnique).toHaveBeenCalledTimes(1);
    expect(service.chatwootService.eventWhatsapp).not.toHaveBeenCalled();
  });

  it('reads the settings again on the next send when the read failed', async () => {
    const service = withChatwoot();
    service.prismaRepository.chatwoot.findUnique.mockRejectedValueOnce(new Error('database unavailable'));

    await service.textMessage({ number, text: 'one' });
    await service.textMessage({ number, text: 'two' });

    expect(service.prismaRepository.chatwoot.findUnique).toHaveBeenCalledTimes(2);
    expect(service.chatwootService.eventWhatsapp).toHaveBeenCalledTimes(1);
  });

  it('handles a webhook only once the Chatwoot settings are loaded', async () => {
    const service = withChatwoot();
    let loaded!: () => void;
    service.loadChatwoot = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          loaded = () => {
            service.localChatwoot.enabled = true;
            resolve();
          };
        }),
    );
    service.eventHandler = vi.fn(async () => undefined);

    const handling = service.connectToWhatsapp(webhook);
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.eventHandler).not.toHaveBeenCalled();

    loaded();
    await handling;
    expect(service.eventHandler).toHaveBeenCalled();
  });

  it('still handles a webhook when the Chatwoot settings cannot be read', async () => {
    const service = withChatwoot();
    service.loadChatwoot = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    service.eventHandler = vi.fn(async () => undefined);

    await service.connectToWhatsapp(webhook);

    expect(service.eventHandler).toHaveBeenCalled();
  });
});
