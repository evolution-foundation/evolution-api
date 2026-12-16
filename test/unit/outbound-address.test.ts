import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { ProxyController } from '@api/controllers/proxy.controller';
import { SendMessageController } from '@api/controllers/sendMessage.controller';
import { ConfigService, configService } from '@config/env.config';
import {
  assertPublicMediaUrl,
  isInternalAddress,
  publicHttpAgents,
  resolvePublicHost,
} from '@utils/outboundAddress';
import axios from 'axios';

let cleanups: Array<() => unknown> = [];

const badRequest = { status: 400 };

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function startListener() {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok');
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

describe('isInternalAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.0.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
  ])('flags %s', (address) => {
    expect(isInternalAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', 'example.com'])('accepts %s', (address) => {
    expect(isInternalAddress(address)).toBe(false);
  });
});

describe('resolvePublicHost', () => {
  it('rejects internal literals, bracketed IPv6 and names that resolve to loopback', async () => {
    await expect(resolvePublicHost('169.254.169.254')).rejects.toMatchObject(badRequest);
    await expect(resolvePublicHost('[::1]')).rejects.toMatchObject(badRequest);
    await expect(resolvePublicHost('localhost')).rejects.toMatchObject(badRequest);
  });

  it('returns public literals unchanged', async () => {
    await expect(resolvePublicHost('8.8.8.8')).resolves.toBe('8.8.8.8');
  });

  it('lets internal hosts through when the private network is allowed', async () => {
    allowPrivateNetwork();
    await expect(resolvePublicHost('127.0.0.1')).resolves.toBe('127.0.0.1');
  });

  it('reads the opt-in from the environment', () => {
    expect(new ConfigService().get('OUTBOUND').ALLOW_PRIVATE_NETWORK).toBe(false);
    vi.stubEnv('OUTBOUND_ALLOW_PRIVATE_NETWORK', 'true');
    expect(new ConfigService().get('OUTBOUND').ALLOW_PRIVATE_NETWORK).toBe(true);
  });
});

describe('assertPublicMediaUrl', () => {
  it('rejects urls on internal hosts and ignores base64 payloads', async () => {
    await expect(assertPublicMediaUrl('http://169.254.169.254/latest/meta-data/')).rejects.toMatchObject(badRequest);
    await expect(assertPublicMediaUrl('HTTP://127.0.0.1:8080/a.png')).rejects.toMatchObject(badRequest);
    await expect(assertPublicMediaUrl('iVBORw0KGgo=')).resolves.toBeUndefined();
    await expect(assertPublicMediaUrl(undefined)).resolves.toBeUndefined();
  });
});

describe('publicHttpAgents', () => {
  it('refuses to connect to internal addresses, by literal or by name', async () => {
    const listener = await startListener();

    await expect(axios.get(`http://127.0.0.1:${listener.port}/`, publicHttpAgents())).rejects.toThrow(
      /private or internal/,
    );
    await expect(axios.get(`http://localhost:${listener.port}/`, publicHttpAgents())).rejects.toThrow(
      /private or internal/,
    );
    expect(listener.connections()).toBe(0);
  });

  it('keeps the default agents when the private network is allowed', async () => {
    allowPrivateNetwork();
    const listener = await startListener();

    const response = await axios.get(`http://127.0.0.1:${listener.port}/`, publicHttpAgents());

    expect(response.data).toBe('ok');
    expect(listener.connections()).toBe(1);
  });
});

describe('proxy validation', () => {
  it('does not open a connection to an internal proxy host', async () => {
    const listener = await startListener();
    const controller = new ProxyController({} as never, { waInstances: { demo: {} } } as never);

    await expect(
      controller.createProxy(
        { instanceName: 'demo' },
        { enabled: true, host: '127.0.0.1', port: String(listener.port), protocol: 'http' },
      ),
    ).rejects.toMatchObject(badRequest);
    expect(listener.connections()).toBe(0);
  });
});

describe('send message controller', () => {
  it('rejects internal media urls before the channel downloads them', async () => {
    const mediaMessage = vi.fn();
    const controller = new SendMessageController({ waInstances: { demo: { mediaMessage } } } as never);

    await expect(
      controller.sendMedia(
        { instanceName: 'demo' },
        { number: '5511999999999', mediatype: 'image', media: 'http://169.254.169.254/latest/meta-data/' } as never,
      ),
    ).rejects.toMatchObject(badRequest);
    expect(mediaMessage).not.toHaveBeenCalled();
  });
});
