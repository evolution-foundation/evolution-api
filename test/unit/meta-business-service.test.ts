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

describe.each([
  { type: 'reply', displayText: 'Yes', id: 'yes' },
  { type: 'url', displayText: 'Visit', url: 'https://example.com' },
])('BusinessStartupService.buttonMessage, $type text', (button) => {
  it('sends the title, description and footer and keeps them in the conversation', async () => {
    const service = fakeService();
    const result = await service.buttonMessage({
      number,
      title: 'Order',
      description: 'Ready for pickup',
      footer: 'Our shop',
      buttons: [button],
    });

    expect(service.post.mock.calls[0][0].interactive).toMatchObject({
      header: { type: 'text', text: 'Order' },
      body: { text: 'Ready for pickup' },
      footer: { text: 'Our shop' },
    });
    expect(result.message.conversation).toContain('Order\nReady for pickup\nOur shop\n');
  });

  it.each(['', '!'])('limits the sent and stored footer to 60 characters (suffix "%s")', async (suffix) => {
    const service = fakeService();
    const footer = 'x'.repeat(59) + '🌱';
    const result = await service.buttonMessage({ number, title: 'Order', footer: footer + suffix, buttons: [button] });

    expect(service.post.mock.calls[0][0].interactive.footer.text).toBe(footer);
    expect(result.message.conversation).toContain(`Order\n${footer}\n`);
  });

  it.each([
    ['Order', 'x'.repeat(1024)],
    ['t'.repeat(61), 'x'.repeat(962)],
  ])('accepts a 1024-character body with title "%s"', async (title, description) => {
    const service = fakeService();
    await service.buttonMessage({ number, title, description, buttons: [button] });

    expect(service.post.mock.calls[0][0].interactive.body.text).toHaveLength(1024);
  });

  it.each([
    ['Order', 'x'.repeat(1025)],
    ['t'.repeat(61), 'x'.repeat(963)],
  ])('rejects a 1025-character body with title "%s" before sending', async (title, description) => {
    const service = fakeService();
    await expect(service.buttonMessage({ number, title, description, buttons: [button] })).rejects.toMatchObject({
      status: 400,
      message: [expect.stringContaining('1024')],
    });
    expect(service.post).not.toHaveBeenCalled();
    expect(service.prismaRepository.message.create).not.toHaveBeenCalled();
  });

  it.each([
    ['Order', '', 'Order'],
    ['', 'Ready', 'Ready'],
    ['x'.repeat(61), 'Ready', 'x'.repeat(61) + '\nReady'],
  ])('keeps the text in the body for title "%s" and description "%s"', async (title, description, text) => {
    const service = fakeService();
    await service.buttonMessage({ number, title, description, footer: '', buttons: [button] });

    const { interactive } = service.post.mock.calls[0][0];
    expect(interactive.body).toEqual({ text });
    expect(interactive).not.toHaveProperty('header');
    expect(interactive).not.toHaveProperty('footer');
  });
});

describe('BusinessStartupService.buttonMessage, link buttons', () => {
  it('sends a url button as an interactive cta_url message', async () => {
    const service = fakeService();
    const url = 'https://example.com/order/42';

    await service.buttonMessage({
      number,
      title: 'Your order',
      buttons: [{ type: 'url', displayText: 'Track order', url }],
    });

    expect(service.post).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          body: { text: 'Your order' },
          action: { name: 'cta_url', parameters: { display_text: 'Track order', url } },
        },
      }),
      'messages',
    );
  });

  it.each([
    ['without a display text', undefined],
    ['with a display text longer than 20 characters', 'Track your order right now'],
  ])('rejects a url button %s before calling Meta', async (_case, displayText) => {
    const service = fakeService();

    await expect(
      service.buttonMessage({
        number,
        title: 'Your order',
        buttons: [{ type: 'url', displayText, url: 'https://example.com/order/42' }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(service.post).not.toHaveBeenCalled();
  });

  it('keeps reply buttons as an interactive button message', async () => {
    const service = fakeService();

    await service.buttonMessage({
      number,
      title: 'Pick one',
      buttons: [
        { type: 'reply', displayText: 'Yes', id: 'yes' },
        { type: 'reply', displayText: 'No', id: 'no' },
      ],
    });

    const [content] = service.post.mock.calls[0];
    expect(content.interactive.type).toBe('button');
    expect(content.interactive.action.buttons).toEqual([
      { type: 'reply', reply: { title: 'Yes', id: 'yes' } },
      { type: 'reply', reply: { title: 'No', id: 'no' } },
    ]);
  });
});

describe('BusinessStartupService.markMessageAsRead', () => {
  const read = (id: string) => ({ id, fromMe: false, remoteJid });

  function readService(post = vi.fn().mockResolvedValue({ success: true })) {
    const service = fakeService();
    Object.assign(service.instance, { token: 'meta-access-token', number: 'phone-number-id' });
    service.post = post;
    return service;
  }

  it('sends a read status to Meta for each message', async () => {
    const service = readService();

    const result = await service.markMessageAsRead({ readMessages: [read('wamid.a'), read('wamid.b')] });

    expect(service.post.mock.calls).toEqual([
      [{ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.a' }, 'messages'],
      [{ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.b' }, 'messages'],
    ]);
    expect(result).toEqual({ message: 'Messages marked as read', read: 'success' });
  });

  it('fails with the Meta error message when Meta rejects the status', async () => {
    const post = vi.fn().mockResolvedValue({ message: 'Invalid parameter', type: 'OAuthException', code: 100 });
    const service = readService(post);

    await expect(service.markMessageAsRead({ readMessages: [read('wamid.a')] })).rejects.toMatchObject({
      status: 400,
      message: [expect.stringContaining('Invalid parameter')],
    });
  });

  it('rejects an empty list without calling Meta', async () => {
    const service = readService();

    await expect(service.markMessageAsRead({ readMessages: [] })).rejects.toMatchObject({ status: 400 });
    expect(service.post).not.toHaveBeenCalled();
  });
});
