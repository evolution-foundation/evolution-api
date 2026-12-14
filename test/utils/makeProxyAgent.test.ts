import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ConfigService, configService } from '@config/env.config';
import { request } from 'undici';

import { makeProxyAgent, makeProxyAgentUndici } from '../../src/utils/makeProxyAgent';

const loopback = '127.0.0.1';
const destination = `http://${loopback}/`;
const shortTimeout = 120;

async function startProxy(t: TestContext, onConnection: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  server.listen(0, loopback);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function configureTimeout(t: TestContext, timeout: number) {
  t.mock.method(configService, 'get', () => ({ CONNECT_TIMEOUT_MS: timeout }));
}

const clients = {
  node: (t: TestContext, proxyUrl: string) => {
    const agent = makeProxyAgent(proxyUrl);
    t.after(() => agent.destroy());
    return new Promise<number>((resolve, reject) => {
      const req = get(destination, { agent }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      });
      req.on('error', reject);
      t.after(() => void req.destroy());
    });
  },
  undici: async (t: TestContext, proxyUrl: string) => {
    const dispatcher = makeProxyAgentUndici(proxyUrl);
    t.after(() => dispatcher.destroy());
    const response = await request(destination, { dispatcher });
    await response.body.dump();
    return response.statusCode;
  },
};

test('reads the proxy timeout and preserves an explicit zero', (t) => {
  const original = process.env.PROXY_CONNECT_TIMEOUT_MS;
  t.after(() => {
    if (original === undefined) delete process.env.PROXY_CONNECT_TIMEOUT_MS;
    else process.env.PROXY_CONNECT_TIMEOUT_MS = original;
  });

  delete process.env.PROXY_CONNECT_TIMEOUT_MS;
  assert.equal(new ConfigService().get('PROXY').CONNECT_TIMEOUT_MS, 30000);
  process.env.PROXY_CONNECT_TIMEOUT_MS = '0';
  assert.equal(new ConfigService().get('PROXY').CONNECT_TIMEOUT_MS, 0);
});

for (const [client, protocols] of [
  ['node', ['http', 'socks', 'socks5']],
  ['undici', ['http', 'socks4', 'socks5']],
] as const) {
  for (const protocol of protocols) {
    test(`${client} closes a stalled ${protocol} tunnel near the configured deadline`, { timeout: 2000 }, async (t) => {
      configureTimeout(t, shortTimeout);
      let received: Buffer | undefined;
      let notifyClosed: () => void;
      const closed = new Promise<void>((resolve) => (notifyClosed = resolve));
      const port = await startProxy(t, (socket) => {
        socket.once('data', (data) => (received = data));
        socket.once('close', notifyClosed);
      });
      const start = performance.now();

      await assert.rejects(clients[client](t, `${protocol}://${loopback}:${port}`), /abort|timed?\s*out|timeout/i);
      const elapsed = performance.now() - start;
      assert.ok(elapsed >= shortTimeout - 10 && elapsed < shortTimeout + 750, `Elapsed ${elapsed} ms`);
      assert.ok(received?.length);
      if (protocol === 'http') assert.match(received.toString(), /^CONNECT /);
      await closed;
    });
  }

  for (const timeout of [shortTimeout, 0]) {
    test(`${client} completes a healthy HTTP tunnel with timeout ${timeout}`, { timeout: 2000 }, async (t) => {
      configureTimeout(t, timeout);
      const port = await startProxy(t, (socket) => {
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

      assert.equal(await clients[client](t, `http://${loopback}:${port}`), 204);
    });
  }

  test(`${client} keeps a healthy SOCKS5 tunnel open after the deadline`, { timeout: 2000 }, async (t) => {
    configureTimeout(t, shortTimeout);
    const port = await startProxy(t, (socket) => {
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

    assert.equal(await clients[client](t, `socks5://${loopback}:${port}`), 204);
  });
}
