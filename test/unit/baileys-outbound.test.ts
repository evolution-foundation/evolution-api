import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

const linkPreviewOptions = vi.hoisted(() => [] as any[]);

vi.mock('link-preview-js', () => ({
  getLinkPreview: async (_url: string, options: unknown) => {
    linkPreviewOptions.push(options);
    return undefined;
  },
}));

vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { configService } from '@config/env.config';
import { prepareWAMessageMedia } from 'baileys';

let cleanups: Array<() => unknown> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  linkPreviewOptions.length = 0;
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

describe('document mimetype', () => {
  const send = async (file: Record<string, string>) => {
    const { message } = await fakeService().prepareMediaMessage({
      mediatype: 'document',
      media: Buffer.from('OFXHEADER:100').toString('base64'),
      ...file,
    });
    return message.documentMessage.mimetype;
  };

  it('keeps the given mimetype when the extension is not in the mime database', async () => {
    expect(await send({ fileName: 'statement.ofx', mimetype: 'application/x-ofx' })).toBe('application/x-ofx');
  });

  it('falls back to application/octet-stream when nothing tells the type', async () => {
    expect(await send({ fileName: 'statement.ofx' })).toBe('application/octet-stream');
  });

  it('sends a base64 document without a file name', async () => {
    expect(await send({})).toBe('application/octet-stream');
    expect(await send({ mimetype: 'application/x-ofx' })).toBe('application/x-ofx');
  });

  it('keeps the type Baileys prepared for an audio without a file name', async () => {
    const { message } = await fakeService().prepareMediaMessage({
      mediatype: 'audio',
      media: Buffer.from('audio').toString('base64'),
    });

    expect(message.audioMessage.mimetype).toMatch(/^audio\//);
  });

  it('still takes the type of a known extension from the file name', async () => {
    expect(await send({ fileName: 'report.pdf', mimetype: 'application/x-other' })).toBe('application/pdf');
    expect(await send({ fileName: 'clip.mp4' })).toBe('video/mp4');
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
  it('refuses hosts that point to the internal network', async () => {
    const service = fakeService();

    await service.generateLinkPreview('see http://example.com/page');

    const { resolveDNSHost } = linkPreviewOptions[0];
    await expect(resolveDNSHost('http://169.254.169.254/latest/meta-data/')).rejects.toMatchObject({ status: 400 });
    await expect(resolveDNSHost('http://localhost/')).rejects.toMatchObject({ status: 400 });
  });
});
