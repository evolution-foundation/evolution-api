import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { configService } from '@config/env.config';
import { generateWAMessageContent, getUrlInfo, prepareWAMessageMedia } from 'baileys';
import { getLinkPreview } from 'link-preview-js';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('link-preview-js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('link-preview-js')>()),
  getLinkPreview: vi.fn(async () => ({
    title: 'Example',
    images: ['https://example.com/thumbnail.jpg'],
    videos: [],
  })),
}));

vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

let cleanups: Array<() => unknown> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  vi.mocked(getLinkPreview).mockClear();
});

async function startListener() {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.end(
      'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/pdf\r\nContent-Length: 6\r\n\r\nsecret',
    );
  });
  server.listen(0, '127.0.0.1');
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, connections: () => connections };
}

function allowPrivateNetwork() {
  const get = configService.get.bind(configService);
  vi.spyOn(configService, 'get').mockImplementation((key) =>
    key === 'OUTBOUND' ? { ALLOW_PRIVATE_NETWORK: true } : get(key),
  );
}

async function startMediaServer(size = 4096) {
  let delivered = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.write(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: image/png\r\nContent-Length: ${size}\r\n\r\n`);
    socket.end(Buffer.alloc(size, 1), () => (delivered += 1));
  });
  server.listen(0, '127.0.0.1');
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/media`, delivered: () => delivered };
}

const jid = (n: number) => ['5511', String(900000000 + n)].join('') + '@s.whatsapp.net';

function fakeService() {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { name: 'outbound-test' },
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    localSettings: {},
    client: { waUploadToServer: vi.fn(async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' })) },
  });
  return service;
}

describe('Baileys media downloads', () => {
  it('does not let Baileys download a document from an internal address', async () => {
    const listener = await startListener();
    const service = fakeService();

    await expect(
      service.prepareMediaMessage({
        mediatype: 'document',
        media: `http://127.0.0.1:${listener.port}/latest/meta-data/`,
        fileName: 'meta.pdf',
      }),
    ).rejects.toThrow();
    expect(listener.connections()).toBe(0);
  });

  it('does not download a status image from an internal address', async () => {
    const listener = await startListener();
    const service = fakeService();

    await expect(
      service.formatStatusMessage({
        type: 'image',
        content: `http://localhost:${listener.port}/x.png`,
        statusJidList: [['5511', '900000001'].join('') + '@s.whatsapp.net'],
      }),
    ).rejects.toThrow(/private or internal/);
    expect(listener.connections()).toBe(0);
  });
});

describe('media downloaded before sending', () => {
  it('sends the same status media to every batch of recipients', async () => {
    allowPrivateNetwork();
    const media = await startMediaServer();
    const service = fakeService();
    const upload = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' });
    const sentLengths: number[] = [];
    service.client.sendMessage = vi.fn(async (_jid: string, content: any) => {
      const prepared: any = await prepareWAMessageMedia({ image: content.image } as any, { upload } as any);
      sentLengths.push(Number(prepared.imageMessage.fileLength));
      return { key: { id: 'status-id' } };
    });

    const status = await service.formatStatusMessage({
      type: 'image',
      content: media.url,
      statusJidList: Array.from({ length: 25 }, (_, i) => jid(i)),
    });
    await service.sendMessage('status@broadcast', { status });

    expect(sentLengths).toEqual([4096, 4096, 4096]);
  });

  it('finishes the download even when the send fails', async () => {
    allowPrivateNetwork();
    const media = await startMediaServer(8 * 1024 * 1024);
    const service = fakeService();
    service.sendMessageWithTyping = vi.fn(async () => {
      throw new Error('number does not exist');
    });

    await expect(service.audioWhatsapp({ number: jid(1), audio: media.url, encoding: false })).rejects.toThrow(
      'number does not exist',
    );
    await vi.waitFor(() => expect(media.delivered()).toBe(1), { timeout: 2000 });
  });
});

describe('link preview', () => {
  const url = 'https://example.com/login#sample';
  const text = `Sign in\n\n${url}`;

  async function sendText(linkPreview?: boolean, fromIntegration = true) {
    const service = fakeService();
    service.whatsappNumber = async () => [{ exists: true, jid: jid(1) }];
    service.configService = { get: () => ({ ENABLED: false, SAVE_DATA: {} }) };
    service.localWebhook = { enabled: false };
    service.prepareMessage = (msg: unknown) => msg;
    service.sendDataWebhook = vi.fn();
    service.client.sendMessage = vi.fn(async () => ({ key: { fromMe: true } }));

    await service.textMessage({ number: jid(1), text, linkPreview }, fromIntegration);
    return service.client.sendMessage.mock.calls[0][1];
  }

  it.each([
    { linkPreview: undefined, fromIntegration: true },
    { linkPreview: true, fromIntegration: false },
  ])(
    'uses native previews without ad metadata (linkPreview: $linkPreview)',
    async ({ linkPreview, fromIntegration }) => {
      const thumbnail = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      const content = await sendText(linkPreview, fromIntegration);
      const message = await generateWAMessageContent(content, {
        upload: vi.fn(),
        getUrlInfo: async (link) => ({
          'matched-text': link,
          'canonical-url': link,
          title: 'Example',
          jpegThumbnail: thumbnail,
        }),
      });

      expect(message.extendedTextMessage).toMatchObject({
        text,
        matchedText: url,
        title: 'Example',
        jpegThumbnail: thumbnail,
      });
      expect(message.extendedTextMessage?.contextInfo?.externalAdReply).toBeFalsy();
      expect(getLinkPreview).not.toHaveBeenCalled();
    },
  );

  it('preserves the original text if the page has no preview metadata', async () => {
    const content = await sendText();
    const message = await generateWAMessageContent(content, { upload: vi.fn(), getUrlInfo: async () => undefined });

    expect(message.extendedTextMessage?.text).toBe(text);
    expect(message.extendedTextMessage?.contextInfo?.externalAdReply).toBeFalsy();
  });

  it('preserves the original text without a preview when the URL lookup rejects', async () => {
    const content = await sendText();
    const lookup = vi.fn().mockRejectedValue(new Error('HTTP 503 Service Unavailable'));
    const message = await generateWAMessageContent(content, { upload: vi.fn(), getUrlInfo: lookup });

    expect(lookup).toHaveBeenCalledWith(url);
    const result = message.extendedTextMessage;
    expect(result?.text).toBe(text);
    expect(result?.matchedText).toBeFalsy();
    expect(result?.title).toBeFalsy();
    expect(result?.description).toBeFalsy();
    expect(result?.jpegThumbnail).toBeFalsy();
    expect(result?.contextInfo?.externalAdReply).toBeFalsy();
  });

  it('does not fetch a preview when explicitly disabled', async () => {
    const content = await sendText(false);
    const lookup = vi.fn();
    const message = await generateWAMessageContent(content, { upload: vi.fn(), getUrlInfo: lookup });

    expect(getLinkPreview).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(message.extendedTextMessage?.text).toBe(text);
    expect(message.extendedTextMessage?.contextInfo?.externalAdReply).toBeFalsy();
  });

  it('refuses hosts that point to the internal network', async () => {
    const listener = await startListener();
    for (const host of ['127.0.0.1', 'localhost', '169.254.169.254']) {
      await expect(getUrlInfo(`http://${host}:${listener.port}/`)).rejects.toMatchObject({
        output: { statusCode: 403 },
      });
    }
    expect(listener.connections()).toBe(0);
  });
});
