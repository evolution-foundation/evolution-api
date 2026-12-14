import { once } from 'node:events';
import { get } from 'node:http';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { ConfigService, configService } from '@config/env.config';
import { makeProxyAgent, makeProxyAgentUndici } from '@utils/makeProxyAgent';
import { request } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';

const loopback = '127.0.0.1';
const destination = `http://${loopback}/`;
const shortTimeout = 120;

let cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function startProxy(onConnection: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  server.listen(0, loopback);
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function configureTimeout(timeout: number) {
  vi.spyOn(configService, 'get').mockReturnValue({ CONNECT_TIMEOUT_MS: timeout });
}

const clients = {
  node: (proxyUrl: string) => {
    const agent = makeProxyAgent(proxyUrl);
    cleanups.push(() => agent.destroy());
    return new Promise<number>((resolve, reject) => {
      const req = get(destination, { agent }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      });
      req.on('error', reject);
      cleanups.push(() => void req.destroy());
    });
  },
  undici: async (proxyUrl: string) => {
    const dispatcher = makeProxyAgentUndici(proxyUrl);
    cleanups.push(() => dispatcher.destroy());
    const response = await request(destination, { dispatcher });
    await response.body.dump();
    return response.statusCode;
  },
};

describe('PROXY_CONNECT_TIMEOUT_MS', () => {
  it('is off unless configured, so existing proxies keep their behavior', () => {
    vi.stubEnv('PROXY_CONNECT_TIMEOUT_MS', '');
    expect(new ConfigService().get('PROXY').CONNECT_TIMEOUT_MS).toBe(0);
  });

  it('reads a configured deadline and ignores an invalid one', () => {
    vi.stubEnv('PROXY_CONNECT_TIMEOUT_MS', '15000');
    expect(new ConfigService().get('PROXY').CONNECT_TIMEOUT_MS).toBe(15000);
    vi.stubEnv('PROXY_CONNECT_TIMEOUT_MS', '-1');
    expect(new ConfigService().get('PROXY').CONNECT_TIMEOUT_MS).toBe(0);
  });
});

describe.each([
  ['node', ['http', 'socks', 'socks5']],
  ['undici', ['http', 'socks4', 'socks5']],
] as const)('%s proxy agent', (client, protocols) => {
  it.each(protocols)(
    'closes a stalled %s tunnel near the configured deadline',
    async (protocol) => {
      configureTimeout(shortTimeout);
      let received: Buffer | undefined;
      let notifyClosed: () => void;
      const closed = new Promise<void>((resolve) => (notifyClosed = resolve));
      const port = await startProxy((socket) => {
        socket.once('data', (data) => (received = data));
        socket.once('close', notifyClosed);
      });
      const start = performance.now();

      await expect(clients[client](`${protocol}://${loopback}:${port}`)).rejects.toThrow(/abort|timed?\s*out|timeout/i);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(shortTimeout - 10);
      expect(elapsed).toBeLessThan(shortTimeout + 750);
      expect(received?.length).toBeGreaterThan(0);
      if (protocol === 'http') expect(received.toString()).toMatch(/^CONNECT /);
      await closed;
    },
    2000,
  );

  it.each([shortTimeout, 0])(
    'completes a healthy HTTP tunnel with timeout %i',
    async (timeout) => {
      configureTimeout(timeout);
      const port = await startProxy((socket) => {
        let headers = '';
        const onData = (data: Buffer) => {
          headers += data.toString();
          if (!headers.includes('\r\n\r\n')) return;

          socket.off('data', onData);
          socket.once('data', async () => {
            await delay(shortTimeout * 2);
            socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
          });
          const respond = () => socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (timeout) respond();
          else void delay(shortTimeout * 2).then(respond);
        };
        socket.on('data', onData);
      });

      expect(await clients[client](`http://${loopback}:${port}`)).toBe(204);
    },
    2000,
  );

  it('keeps a healthy SOCKS5 tunnel open after the deadline', async () => {
    configureTimeout(shortTimeout);
    const port = await startProxy((socket) => {
      socket.once('data', () => {
        socket.once('data', () => {
          socket.once('data', async () => {
            await delay(shortTimeout * 2);
            socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
          });
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        });
        socket.write(Buffer.from([5, 0]));
      });
    });

    expect(await clients[client](`socks5://${loopback}:${port}`)).toBe(204);
  }, 2000);
});
