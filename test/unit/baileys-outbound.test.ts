import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('baileys')>();
  return { ...actual, getUrlInfo: vi.fn(actual.getUrlInfo) };
});

vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { configService } from '@config/env.config';
import { generateWAMessageContent, getUrlInfo, prepareWAMessageMedia, type WAUrlInfo } from 'baileys';

let cleanups: Array<() => unknown> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  vi.mocked(getUrlInfo).mockClear();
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

describe('Baileys status recipients', () => {
  const me = jid(99);
  const lid = '12345@lid';

  async function sendStatus(recipients: string[], allContacts = false, senderLid: string | null = '12345:3@lid') {
    const service = fakeService();
    service.client.user = { id: me.replace('@', ':3@'), lid: senderLid ?? undefined };
    service.client.sendMessage = vi.fn().mockResolvedValue({ key: { id: 'status-id' } });
    service.prismaRepository = {
      contact: {
        findMany: async () => [
          ...recipients.map((remoteJid) => ({ remoteJid, pushName: 'Contact' })),
          { remoteJid: jid(98), pushName: null },
        ],
      },
    };
    const status = await service.formatStatusMessage({
      type: 'text',
      content: 'Hello',
      backgroundColor: '#008000',
      font: 1,
      allContacts,
      statusJidList: allContacts ? undefined : recipients,
    });
    await service.sendMessage('status@broadcast', { status });
    return service.client.sendMessage.mock.calls.map(([, , options]) => options.statusJidList) as string[][];
  }

  it('includes the sender once across batches without changing the requested list', async () => {
    const recipients = Array.from({ length: 25 }, (_, i) => jid(i));
    const original = [...recipients];
    const batches = await sendStatus(recipients);
    expect(recipients).toEqual(original);
    expect(batches.map((batch) => batch.length)).toEqual([10, 10, 6]);
    expect(batches.flat().sort()).toEqual([...original, me].sort());
  });

  it('includes the sender alongside named contacts for allContacts', async () => {
    expect((await sendStatus([jid(1)], true)).flat().sort()).toEqual([jid(1), me].sort());
  });

  it.each([me, lid])('normalizes an existing sender %s without adding another copy', async (address) => {
    expect(await sendStatus([jid(1), address.replace('@', ':3@')])).toEqual([[jid(1), address]]);
  });

  it('keeps just one sender when both addresses are listed', async () => {
    expect(await sendStatus([me, jid(1), lid])).toEqual([[me, jid(1)]]);
  });

  it('includes the phone JID when the account has no LID', async () => {
    expect(await sendStatus([jid(1)], false, null)).toEqual([[jid(1), me]]);
  });

  it('recognizes the sender and another contact supplied as phone numbers', async () => {
    expect(await sendStatus([jid(1).split('@')[0], me.split('@')[0]])).toEqual([[jid(1), me]]);
  });

  it('rejects when the batch containing the sender fails after a full batch', async () => {
    const service = fakeService();
    service.client.user = { id: me };
    const failure = new Error('sender batch failed');
    service.client.sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ key: { id: 'status-id' } })
      .mockRejectedValueOnce(failure);
    const status = {
      content: { text: 'Hello' },
      option: { statusJidList: Array.from({ length: 10 }, (_, i) => jid(i)) },
    };

    await expect(service.sendMessage('status@broadcast', { status })).rejects.toBe(failure);
    expect(service.client.sendMessage.mock.calls[1][2]).toMatchObject({ messageId: 'status-id', statusJidList: [me] });
  });

  it('does not send only to the sender when no contacts qualify', async () => {
    expect(await sendStatus([], true)).toEqual([]);
  });
});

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
  const text = `see ${url}`;
  const preview: WAUrlInfo = {
    'canonical-url': url,
    'matched-text': url,
    title: 'Example',
    description: 'Example page',
    jpegThumbnail: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  };

  async function sendText(data: Record<string, unknown> = {}, baileys: Record<string, unknown> = {}) {
    const service = fakeService();
    service.whatsappNumber = async () => [{ exists: true, jid: jid(1) }];
    service.configService = { get: (key: string) => (key === 'BAILEYS' ? baileys : { ENABLED: false, SAVE_DATA: {} }) };
    service.localWebhook = { enabled: false };
    service.prepareMessage = (msg: unknown) => msg;
    service.sendDataWebhook = vi.fn();
    service.client.sendMessage = vi.fn(async () => ({ key: { fromMe: true } }));

    await service.textMessage({ number: jid(1), text, ...data }, true);
    return { content: service.client.sendMessage.mock.calls[0][1], service };
  }

  async function render(content: any) {
    const lookup = vi.fn();
    const message = await generateWAMessageContent(content, { upload: vi.fn(), getUrlInfo: lookup });
    expect(lookup).not.toHaveBeenCalled();
    return message.extendedTextMessage;
  }

  it('sends the preview Baileys builds in the native format', async () => {
    vi.mocked(getUrlInfo).mockResolvedValueOnce(preview);

    const { content, service } = await sendText();

    expect(getUrlInfo).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ uploadImage: service.client.waUploadToServer }),
    );
    expect(content.contextInfo?.externalAdReply).toBeUndefined();
    expect(await render(content)).toMatchObject({
      text,
      matchedText: url,
      title: 'Example',
      description: 'Example page',
      jpegThumbnail: preview.jpegThumbnail,
    });
  });

  it.each([
    { configured: undefined, sent: 'googlebot' },
    { configured: 'WhatsApp/2.23.20.0', sent: 'WhatsApp/2.23.20.0' },
  ])('fetches the page with the configured User-Agent ($configured)', async ({ configured, sent }) => {
    vi.mocked(getUrlInfo).mockResolvedValueOnce(preview);

    await sendText({}, { LINK_PREVIEW_USER_AGENT: configured });

    const [, options] = vi.mocked(getUrlInfo).mock.calls[0];
    expect(options?.fetchOpts).toMatchObject({ timeout: 3000, headers: { 'user-agent': sent } });
  });

  it('sends the text without a preview when the page has none', async () => {
    vi.mocked(getUrlInfo).mockResolvedValueOnce(undefined);

    const { content } = await sendText();

    expect(content.linkPreview).toBe(false);
    expect((await render(content)).title).toBeFalsy();
  });

  it('sends the text without a preview when the page fetch fails', async () => {
    vi.mocked(getUrlInfo).mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'));

    const { content } = await sendText();

    expect(content.text).toBe(text);
    expect(content.linkPreview).toBe(false);
    expect((await render(content)).title).toBeFalsy();
  });

  it('does not fetch the page when the preview is disabled', async () => {
    const { content } = await sendText({ linkPreview: false });

    expect(getUrlInfo).not.toHaveBeenCalled();
    expect(content.linkPreview).toBe(false);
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
