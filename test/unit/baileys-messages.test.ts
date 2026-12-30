import { proto } from 'baileys';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const downloadMediaMessage = vi.hoisted(() => vi.fn(async () => Buffer.from('media-bytes')));

vi.mock('baileys', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, downloadMediaMessage };
});

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { ChannelStartupService } from '@api/services/channel.service';

const remoteJid = ['5511', '900000001'].join('') + '@s.whatsapp.net';

// A service with only what the tested methods touch; the methods themselves come from the real prototype.
function fakeService(proto: object) {
  const service = Object.create(proto);
  Object.assign(service, {
    // `instance` first: the instanceId setter writes into it.
    instance: { name: 'baileys-test' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    client: { updateMediaMessage: vi.fn() },
    sendMessageWithTyping: vi.fn(async () => ({})),
    prismaRepository: {
      message: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
    },
  });
  return service;
}

beforeEach(() => downloadMediaMessage.mockClear());

describe('BaileysStartupService.getBase64FromMediaMessage', () => {
  it('reads an iOS audio whose ephemeralMessage wrapper has no inner message', async () => {
    const service = fakeService(BaileysStartupService.prototype);
    const message = {
      key: { id: 'AUDIO1', remoteJid, fromMe: false },
      message: { ephemeralMessage: {}, audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 3 } },
    };

    const media = await service.getBase64FromMediaMessage({ message });

    expect(downloadMediaMessage).toHaveBeenCalled();
    expect(media).toEqual(expect.objectContaining({ mediaType: 'audioMessage', base64: expect.any(String) }));
  });

  it('downloads a captioned document received as a protobuf instance', async () => {
    const service = fakeService(BaileysStartupService.prototype);
    const message = {
      key: { id: 'DOC1', remoteJid, fromMe: false },
      message: proto.Message.fromObject({
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              mimetype: 'application/pdf',
              fileName: 'invoice.pdf',
              caption: 'invoice',
              mediaKey: new Uint8Array(32),
            },
          },
        },
      }),
    };

    const media = await service.getBase64FromMediaMessage({ message });

    expect(downloadMediaMessage).toHaveBeenCalled();
    expect(media).toEqual(expect.objectContaining({ mediaType: 'documentMessage', fileName: 'invoice.pdf' }));
  });

  it('still skips a message that holds only messageContextInfo', async () => {
    const service = fakeService(BaileysStartupService.prototype);
    const message = {
      key: { id: 'CTX1', remoteJid, fromMe: false },
      message: proto.Message.fromObject({ messageContextInfo: { messageSecret: Buffer.alloc(32) } }),
    };

    expect(await service.getBase64FromMediaMessage({ message })).toBeNull();
    expect(downloadMediaMessage).not.toHaveBeenCalled();
  });
});

describe('BaileysStartupService.prepareMessage', () => {
  it('stores a disappearing message as its inner type', () => {
    const service = fakeService(BaileysStartupService.prototype);
    const raw = service.prepareMessage({
      key: { id: 'EPH1', remoteJid, fromMe: false },
      message: { ephemeralMessage: { message: { conversation: 'oi' } } },
      messageTimestamp: 1_700_000_000,
    });

    expect(raw.messageType).toBe('conversation');
    expect(raw.message.conversation).toBe('oi');
  });

  it('keeps the message secret of a disappearing poll when it sits on the outer envelope', () => {
    const service = fakeService(BaileysStartupService.prototype);
    const raw = service.prepareMessage({
      key: { id: 'EPH2', remoteJid, fromMe: false },
      message: {
        messageContextInfo: { messageSecret: 'c2VjcmV0' },
        ephemeralMessage: { message: { pollCreationMessage: { name: 'Almoço?', options: [{ optionName: 'Sim' }] } } },
      },
      messageTimestamp: 1_700_000_000,
    });

    expect(raw.messageType).toBe('pollCreationMessage');
    expect(raw.contextInfo).toEqual(expect.objectContaining({ messageSecret: 'c2VjcmV0' }));
  });

  it('keeps a regular message as it is', () => {
    const service = fakeService(BaileysStartupService.prototype);
    const raw = service.prepareMessage({
      key: { id: 'TXT1', remoteJid, fromMe: false },
      message: { conversation: 'oi' },
      messageTimestamp: 1_700_000_000,
    });

    expect(raw.messageType).toBe('conversation');
    expect(raw.message).toEqual({ conversation: 'oi' });
  });

  it('keeps the quote of a text reply in the top-level contextInfo', () => {
    const service = fakeService(BaileysStartupService.prototype);
    const quotedAuthor = ['5511', '900000002', '@', 's.whatsapp.net'].join('');
    const raw = service.prepareMessage({
      key: { id: 'REPLY1', remoteJid, fromMe: false },
      message: {
        messageContextInfo: { messageSecret: 'c2VjcmV0' },
        extendedTextMessage: {
          text: 'sim, pode ser',
          contextInfo: {
            stanzaId: 'QUOTED1',
            participant: quotedAuthor,
            quotedMessage: { extendedTextMessage: { text: 'amanhã às 10?' } },
            externalAdReply: { title: 'ad', thumbnailUrl: 'https://cdn.example.com/ad.jpg' },
          },
        },
      },
      messageTimestamp: 1_700_000_000,
    });

    expect(raw.messageType).toBe('conversation');
    expect(raw.message.conversation).toBe('sim, pode ser');
    expect(raw.contextInfo).toEqual({
      messageSecret: 'c2VjcmV0',
      stanzaId: 'QUOTED1',
      quotedMessage: { conversation: 'amanhã às 10?' },
    });
  });
});

describe('sticker animation', () => {
  // Minimal RIFF/WEBP headers, no real image. An animated WebP is an extended (VP8X) file with the
  // animation flag (0x02) set; the static one carries the bytes 'ANIM' inside its image data.
  const webp = (...chunks: Buffer[]) =>
    Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), ...chunks, Buffer.alloc(16)]);
  const vp8x = (flags: number) =>
    Buffer.concat([Buffer.from('VP8X'), Buffer.from([10, 0, 0, 0, flags]), Buffer.alloc(9)]);
  const animatedWebp = webp(vp8x(0x02), Buffer.from('ANIM'), Buffer.alloc(10));
  const staticWebp = webp(Buffer.from('VP8 '), Buffer.from([8, 0, 0, 0]), Buffer.from('xANIMxxx'));
  const staticExtendedWebp = webp(vp8x(0x10), Buffer.from('VP8 '), Buffer.from([8, 0, 0, 0]), Buffer.from('xANIMxxx'));
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16)]);

  it('recognises an animated GIF or WebP sent as base64, which has no file name to look at', () => {
    const service = fakeService(BaileysStartupService.prototype);
    expect(service.isAnimated(gif.toString('base64'), gif)).toBe(true);
    expect(service.isAnimated(animatedWebp.toString('base64'), animatedWebp)).toBe(true);
    expect(service.isAnimated(staticWebp.toString('base64'), staticWebp)).toBe(false);
  });

  it('does not take the bytes ANIM inside a still image for an animation', () => {
    const service = fakeService(BaileysStartupService.prototype);
    expect(service.isAnimated('sticker.webp', staticWebp)).toBe(false);
    expect(service.isAnimated('sticker.webp', staticExtendedWebp)).toBe(false);
    expect(service.isAnimated('sticker.webp', animatedWebp)).toBe(true);
  });

  it('marks an animated sticker as animated when sending it', async () => {
    const service = fakeService(BaileysStartupService.prototype);
    await service.mediaSticker({
      number: remoteJid,
      sticker: animatedWebp.toString('base64'),
      notConvertSticker: true,
    });

    expect(service.sendMessageWithTyping.mock.calls[0][1]).toEqual(expect.objectContaining({ isAnimated: true }));
  });

  it('does not mark a static sticker as animated', async () => {
    const service = fakeService(BaileysStartupService.prototype);
    await service.mediaSticker({ number: remoteJid, sticker: staticWebp.toString('base64'), notConvertSticker: true });

    expect(service.sendMessageWithTyping.mock.calls[0][1]).not.toHaveProperty('isAnimated');
  });
});

describe.each([
  ['BaileysStartupService', BaileysStartupService.prototype],
  ['ChannelStartupService', ChannelStartupService.prototype],
])('%s.fetchMessages', (_name, prototype) => {
  const fromMeFilter = (calls: any[][]) => calls[0][0].where.AND.find((f: any) => f?.key?.path?.[0] === 'fromMe');

  it.each([false, true])('filters by key.fromMe = %s', async (fromMe) => {
    const service = fakeService(prototype);
    await service.fetchMessages({ where: { key: { fromMe } } });

    const repository = service.prismaRepository.message;
    expect(fromMeFilter(repository.count.mock.calls)).toEqual({ key: { path: ['fromMe'], equals: fromMe } });
    expect(fromMeFilter(repository.findMany.mock.calls)).toEqual({ key: { path: ['fromMe'], equals: fromMe } });
  });

  it('does not filter by fromMe when it is not given', async () => {
    const service = fakeService(prototype);
    await service.fetchMessages({ where: { key: {} } });

    expect(fromMeFilter(service.prismaRepository.message.findMany.mock.calls)).toBeUndefined();
  });
});
