import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('link-preview-js', () => ({ getLinkPreview: vi.fn(async () => undefined) }));

vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { configService } from '@config/env.config';
import { generateWAMessageContent, prepareWAMessageMedia } from 'baileys';
import { getLinkPreview } from 'link-preview-js';
import sharp from 'sharp';

let cleanups: Array<() => unknown> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  vi.mocked(getLinkPreview).mockReset();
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

async function startMediaServer(size = 4096, body = Buffer.alloc(size, 1)) {
  let delivered = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.write(
      `HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: image/png\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    socket.end(body, () => (delivered += 1));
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
  const url = 'https://example.com/page';
  const text = `see ${url}.`;
  const page = { url, title: 'Example', description: 'Example page', images: [] as string[] };

  async function sendText(data: Record<string, unknown> = {}, baileys: Record<string, unknown> = {}) {
    const service = fakeService();
    service.whatsappNumber = async () => [{ exists: true, jid: jid(1) }];
    service.configService = { get: (key: string) => (key === 'BAILEYS' ? baileys : { ENABLED: false, SAVE_DATA: {} }) };
    service.localWebhook = { enabled: false };
    service.prepareMessage = (msg: unknown) => msg;
    service.sendDataWebhook = vi.fn();
    service.client.sendMessage = vi.fn(async () => ({ key: { fromMe: true } }));

    await service.textMessage({ number: jid(1), text, ...data }, true);
    return service.client.sendMessage.mock.calls[0][1];
  }

  async function render(content: any) {
    const getUrlInfo = vi.fn();
    const message = await generateWAMessageContent(content, { upload: vi.fn(), getUrlInfo });
    expect(getUrlInfo).not.toHaveBeenCalled();
    return message.extendedTextMessage;
  }

  it('sends the page preview in the native format', async () => {
    vi.mocked(getLinkPreview).mockResolvedValueOnce(page as any);

    const content = await sendText();

    expect(content.contextInfo?.externalAdReply).toBeUndefined();
    expect(await render(content)).toMatchObject({
      text,
      matchedText: url,
      title: 'Example',
      description: 'Example page',
    });
  });

  it('uses the page image as the preview thumbnail', async () => {
    allowPrivateNetwork();
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } })
      .png()
      .toBuffer();
    const media = await startMediaServer(0, png);
    vi.mocked(getLinkPreview).mockResolvedValueOnce({ ...page, images: [media.url] } as any);

    const content = await sendText();

    expect(content.linkPreview.jpegThumbnail?.length).toBeGreaterThan(0);
    expect(content.linkPreview.highQualityThumbnail?.directPath).toBe('/x');
  });

  it('does not download a preview image from an internal address', async () => {
    const listener = await startListener();
    vi.mocked(getLinkPreview).mockResolvedValueOnce({
      ...page,
      images: [`http://127.0.0.1:${listener.port}/x.png`],
    } as any);

    const content = await sendText();

    expect(content.linkPreview).toMatchObject({ title: 'Example' });
    expect(content.linkPreview.jpegThumbnail).toBeUndefined();
    expect(listener.connections()).toBe(0);
  });

  it('refuses page hosts that point to the internal network', async () => {
    await sendText();

    const { resolveDNSHost } = vi.mocked(getLinkPreview).mock.calls[0][1] as any;
    await expect(resolveDNSHost('http://169.254.169.254/latest/meta-data/')).rejects.toMatchObject({ status: 400 });
    await expect(resolveDNSHost('http://localhost/')).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    { configured: undefined, sent: 'googlebot' },
    { configured: 'WhatsApp/2.23.20.0', sent: 'WhatsApp/2.23.20.0' },
  ])('fetches the page with the configured User-Agent ($configured)', async ({ configured, sent }) => {
    await sendText({}, { LINK_PREVIEW_USER_AGENT: configured });

    expect(vi.mocked(getLinkPreview).mock.calls[0][1]).toMatchObject({
      headers: { 'user-agent': sent },
      resolveDNSHost: expect.any(Function),
    });
  });

  it('sends the text without a preview when the page has none', async () => {
    const content = await sendText();

    expect(content.linkPreview).toBe(false);
    expect((await render(content)).title).toBeFalsy();
  });

  it('sends the text without a preview when the page fetch fails', async () => {
    vi.mocked(getLinkPreview).mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'));

    const content = await sendText();

    expect(content.text).toBe(text);
    expect(content.linkPreview).toBe(false);
    expect((await render(content)).title).toBeFalsy();
  });

  it('does not fetch the page when the preview is disabled', async () => {
    const content = await sendText({ linkPreview: false });

    expect(getLinkPreview).not.toHaveBeenCalled();
    expect(content.linkPreview).toBe(false);
  });

  describe('custom card', () => {
    const picture = () =>
      sharp({ create: { width: 8, height: 8, channels: 3, background: '#993366' } })
        .png()
        .toBuffer();

    it('sends the card with a base64 picture instead of the page preview', async () => {
      const base64 = (await picture()).toString('base64');

      const content = await sendText({
        linkPreview: {
          title: 'Card',
          description: 'From the request',
          thumbnailBase64: `data:image/png;base64,${base64}`,
          canonicalUrl: 'https://example.com/landing',
        },
      });

      expect(getLinkPreview).not.toHaveBeenCalled();
      expect(content.contextInfo?.externalAdReply).toBeUndefined();
      expect(content.linkPreview).toMatchObject({
        'matched-text': url,
        'canonical-url': 'https://example.com/landing',
        title: 'Card',
        description: 'From the request',
      });
      expect(content.linkPreview.jpegThumbnail?.length).toBeGreaterThan(0);
      expect(content.linkPreview.highQualityThumbnail?.directPath).toBe('/x');
      expect(await render(content)).toMatchObject({ text, matchedText: url, title: 'Card' });
    });

    it('downloads the picture of the card from its URL', async () => {
      allowPrivateNetwork();
      const media = await startMediaServer(0, await picture());

      const content = await sendText({ linkPreview: { title: 'Card', thumbnailUrl: media.url } });

      expect(getLinkPreview).not.toHaveBeenCalled();
      expect(content.linkPreview).toMatchObject({ 'matched-text': url, 'canonical-url': url, title: 'Card' });
      expect(content.linkPreview.jpegThumbnail?.length).toBeGreaterThan(0);
      expect(media.delivered()).toBe(1);
    });

    it('sends the card without the picture when its URL is an internal address', async () => {
      const listener = await startListener();

      const content = await sendText({
        linkPreview: { title: 'Card', thumbnailUrl: `http://127.0.0.1:${listener.port}/x.png` },
      });

      expect(content.linkPreview).toMatchObject({ 'matched-text': url, title: 'Card' });
      expect(content.linkPreview.jpegThumbnail).toBeUndefined();
      expect(listener.connections()).toBe(0);
    });

    it.each(['thumbnailUrl', 'thumbnailBase64'])(
      'sends the card without the picture when the picture is larger than 5 MB (%s)',
      async (field) => {
        allowPrivateNetwork();
        const large = await sharp({
          create: {
            width: 1400,
            height: 1400,
            channels: 3,
            background: '#000',
            noise: { type: 'gaussian', mean: 128, sigma: 60 },
          },
        })
          .png()
          .toBuffer();
        expect(large.length).toBeGreaterThan(5 * 1024 * 1024);
        const thumbnail = field === 'thumbnailUrl' ? (await startMediaServer(0, large)).url : large.toString('base64');

        const content = await sendText({ linkPreview: { title: 'Card', [field]: thumbnail } });

        expect(content.linkPreview).toMatchObject({ 'matched-text': url, title: 'Card' });
        expect(content.linkPreview.jpegThumbnail).toBeUndefined();
        expect(content.linkPreview.highQualityThumbnail).toBeUndefined();
      },
    );

    it('stops downloading the picture once it passes 5 MB', async () => {
      allowPrivateNetwork();
      const total = 64 * 1024 * 1024;
      let sent = 0;
      const server = createServer((socket) => {
        socket.on('error', () => socket.destroy());
        socket.write('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: image/png\r\n\r\n');
        const chunk = Buffer.alloc(64 * 1024, 1);
        const pump = () => {
          while (sent < total && !socket.destroyed) {
            sent += chunk.length;
            if (!socket.write(chunk)) return void socket.once('drain', pump);
          }
          socket.end();
        };
        pump();
      });
      server.listen(0, '127.0.0.1');
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      await once(server, 'listening');

      const content = await sendText({
        linkPreview: {
          title: 'Card',
          thumbnailUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.png`,
        },
      });

      expect(content.linkPreview).toMatchObject({ title: 'Card' });
      expect(content.linkPreview.highQualityThumbnail).toBeUndefined();
      expect(sent).toBeLessThan(total / 2);
    });

    it('sends the card without the picture when the picture is not an image', async () => {
      const content = await sendText({
        linkPreview: { title: 'Card', thumbnailBase64: Buffer.from('not an image').toString('base64') },
      });

      expect(content.linkPreview).toMatchObject({ 'matched-text': url, title: 'Card' });
      expect(content.linkPreview.jpegThumbnail).toBeUndefined();
      expect(content.linkPreview.highQualityThumbnail).toBeUndefined();
    });
  });
});
