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
      contact: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})), updateMany: vi.fn() },
    },
    localSettings: {},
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

describe('BusinessStartupService.messageHandle, invalid and failed statuses', () => {
  it('skips a status without a status value and keeps going', async () => {
    const service = fakeService({ 'wamid.a': storedMessage('wamid.a'), 'wamid.b': storedMessage('wamid.b') });
    const broken = { id: 'wamid.a', recipient_id: number };

    await service.messageHandle({ statuses: [broken, status('wamid.b')] }, {}, {});

    expect(updatedIds(service)).toEqual(['wamid.b']);
  });

  it('sends the Meta errors of a failed status in the webhook, without storing them', async () => {
    const service = fakeService({ 'wamid.a': storedMessage('wamid.a') });
    const errors = [{ code: 131026, title: 'Message undeliverable' }];

    await service.messageHandle({ statuses: [status('wamid.a', { status: 'failed', errors })] }, {}, {});

    const [, event] = service.sendDataWebhook.mock.calls.find(([e]) => e === Events.MESSAGES_UPDATE);
    expect(event).toEqual(expect.objectContaining({ keyId: 'wamid.a', status: 'FAILED', errors }));
    expect(service.prismaRepository.messageUpdate.create.mock.calls[0][0].data).not.toHaveProperty('errors');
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

describe('BusinessStartupService, business-scoped user IDs (BSUID)', () => {
  const bsuid = 'US.13491208655302741918';

  // A user who adopted a username: Meta identifies them by BSUID and may leave out `from` and `wa_id`.
  const fromUsernameUser = (text: string) => ({
    metadata: { display_phone_number: '15550000000', phone_number_id: '123456789012345' },
    contacts: [{ profile: { name: 'Maria', username: 'maria.s' }, user_id: bsuid }],
    messages: [{ from_user_id: bsuid, id: 'wamid.in', timestamp: '1700000000', type: 'text', text: { body: text } }],
  });

  it('keeps a message from a user identified only by BSUID, with the BSUID as remoteJid', async () => {
    const service = fakeService();

    await service.messageHandle(fromUsernameUser('hi'), { SAVE_DATA: { NEW_MESSAGE: true } }, {});

    expect(service.sendDataWebhook).toHaveBeenCalledWith(
      Events.MESSAGES_UPSERT,
      expect.objectContaining({
        key: expect.objectContaining({ id: 'wamid.in', remoteJid: bsuid, fromMe: false }),
        message: expect.objectContaining({ conversation: 'hi' }),
      }),
    );
  });

  it('replies to a BSUID in recipient, whole, and not as digits in to', async () => {
    const service = fakeService();

    await service.textMessage({ number: bsuid, text: 'hello' });

    const [payload] = service.post.mock.calls[0];
    expect(payload).toEqual(expect.objectContaining({ recipient_type: 'individual', recipient: bsuid, type: 'text' }));
    expect(payload).not.toHaveProperty('to');
  });

  it('still sends to a phone number in to', async () => {
    const service = fakeService();

    await service.textMessage({ number, text: 'hello' });

    const [payload] = service.post.mock.calls[0];
    expect(payload).toEqual(expect.objectContaining({ to: number, type: 'text' }));
    expect(payload).not.toHaveProperty('recipient');
  });

  it("files a message without `from` under the contact's phone number when Meta sends it in wa_id", async () => {
    const service = fakeService();
    const received = fromUsernameUser('hi');
    received.contacts[0] = { ...received.contacts[0], wa_id: number } as any;

    await service.messageHandle(received, { SAVE_DATA: { NEW_MESSAGE: true } }, {});

    expect(service.sendDataWebhook).toHaveBeenCalledWith(
      Events.MESSAGES_UPSERT,
      expect.objectContaining({ key: expect.objectContaining({ remoteJid }) }),
    );
  });

  it('updates the status of a message sent to a BSUID, which names only recipient_user_id', async () => {
    const service = fakeService({
      'wamid.out': { id: 'db-out', key: { id: 'wamid.out', remoteJid: bsuid, fromMe: true } },
    });
    service.phoneNumber = undefined;

    await service.messageHandle({ statuses: [{ id: 'wamid.out', status: 'read', recipient_user_id: bsuid }] }, {}, {});

    expect(updatedIds(service)).toEqual(['wamid.out']);
  });
});
