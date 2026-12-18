// Load the route index first, as src/main.ts does: abstract.router -> @exceptions -> routes/index.router
// has a cycle that only resolves when the index is evaluated before RouterBroker.
import '@api/routes/index.router';
import { RouterBroker } from '@api/abstract/abstract.router';
import { InstanceDto } from '@api/dto/instance.dto';
import express, { Router } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Mounts routers the way routes/index.router does, so dataValidate sees real baseUrl, path and originalUrl.
class EchoRouter extends RouterBroker {
  public readonly router: Router = Router();

  constructor(routes: { method: 'get' | 'post'; path: string }[]) {
    super();
    for (const { method, path } of routes) {
      this.router[method](path, async (req, res) => {
        const instance = await this.dataValidate<InstanceDto>({
          request: req,
          schema: null,
          ClassRef: InstanceDto,
          execute: async (received) => ({ ...received }),
        });
        res.json(instance);
      });
    }
  }
}

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const echo = (routes: { method: 'get' | 'post'; path: string }[]) => new EchoRouter(routes);
  const instanceRoutes = echo([
    { method: 'post', path: '/create' },
    { method: 'get', path: '/fetchInstances' },
  ]);
  const chatRoutes = echo([{ method: 'post', path: instanceRoutes.routerPath('findMessages') }]);
  const messageRoutes = echo([{ method: 'post', path: instanceRoutes.routerPath('sendText') }]);

  const app = express();
  app.use(express.json());
  app.use('/instance', instanceRoutes.router);
  app.use('/chat', chatRoutes.router);
  app.use('/message', messageRoutes.router);

  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// Sends the path and query string as written, without percent-encoding the slashes in the query.
async function call(method: 'GET' | 'POST', pathAndQuery: string, body?: Record<string, unknown>): Promise<InstanceDto> {
  const response = await fetch(`${baseUrl}${pathAndQuery}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as InstanceDto;
}

describe('RouterBroker.dataValidate instanceName input', () => {
  describe('POST /instance/create (no :instanceName in path)', () => {
    it('keeps the instanceName sent in the body', async () => {
      const instance = await call('POST', '/instance/create', { instanceName: 'new-instance' });

      expect(instance.instanceName).toBe('new-instance');
    });

    it('keeps the instanceName with a trailing slash in the path', async () => {
      const instance = await call('POST', '/instance/create/', { instanceName: 'new-instance' });

      expect(instance.instanceName).toBe('new-instance');
    });

    it('still drops a caller-supplied instanceId', async () => {
      const instance = await call('POST', '/instance/create', { instanceName: 'new-instance', instanceId: 'attacker-id' });

      expect(instance.instanceId).toBeUndefined();
    });
  });

  describe('GET /instance/fetchInstances (no :instanceName in path)', () => {
    it('keeps the instanceName filter sent in the query string', async () => {
      const instance = await call('GET', '/instance/fetchInstances?instanceName=wanted');

      expect(instance.instanceName).toBe('wanted');
    });
  });

  describe('routes with :instanceName in path (cross-instance bypass from #2549)', () => {
    it('does not let a query instanceName replace the authenticated instance', async () => {
      const instance = await call('POST', '/chat/findMessages/my-instance?instanceName=victim-instance', {});

      expect(instance.instanceName).toBe('my-instance');
    });

    it('does not let a body instanceName replace the authenticated instance', async () => {
      const instance = await call('POST', '/message/sendText/my-instance', { instanceName: 'victim-instance' });

      expect(instance.instanceName).toBe('my-instance');
    });

    it('does not let a body instanceName replace the authenticated instance when the URL merely mentions /instance/create', async () => {
      const instance = await call('POST', '/message/sendText/my-instance?ref=/instance/create', {
        instanceName: 'victim-instance',
      });

      expect(instance.instanceName).toBe('my-instance');
    });

    it('does not let a query instanceName replace the authenticated instance when the URL merely mentions /instance/fetchInstances', async () => {
      const instance = await call(
        'POST',
        '/chat/findMessages/my-instance?instanceName=victim-instance&ref=/instance/fetchInstances',
        {},
      );

      expect(instance.instanceName).toBe('my-instance');
    });
  });
});
