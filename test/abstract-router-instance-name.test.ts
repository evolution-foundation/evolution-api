// Load the route index first, as src/main.ts does: abstract.router -> @exceptions -> routes/index.router
// has a cycle that only resolves when the index is evaluated before RouterBroker.
import '@api/routes/index.router';
import { RouterBroker } from '@api/abstract/abstract.router';
import { InstanceDto } from '@api/dto/instance.dto';
import { describe, expect, it } from 'vitest';

class TestRouter extends RouterBroker {}

type FakeRequestInit = {
  path: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
};

// Simulates the parts of an Express request that dataValidate reads.
function fakeRequest({ path, params = {}, query = {}, body }: FakeRequestInit) {
  // Raw query string, as clients send it: slashes are not percent-encoded, so originalUrl keeps them.
  const search = Object.entries(query).map(([key, value]) => `${key}=${value}`).join('&');
  return {
    params,
    query,
    body,
    path,
    originalUrl: search ? `${path}?${search}` : path,
  } as any;
}

// Runs dataValidate with no schema and returns the instance the execute() callback received.
async function resolveInstance(request: any): Promise<InstanceDto> {
  const router = new TestRouter();
  let received: InstanceDto | undefined;
  await router.dataValidate<InstanceDto>({
    request,
    schema: null,
    ClassRef: InstanceDto,
    execute: async (instance) => {
      received = { ...instance };
      return null;
    },
  });
  return received;
}

describe('RouterBroker.dataValidate instanceName input', () => {
  describe('POST /instance/create (no :instanceName in path)', () => {
    it('keeps the instanceName sent in the body', async () => {
      const instance = await resolveInstance(
        fakeRequest({ path: '/instance/create', body: { instanceName: 'new-instance' } }),
      );

      expect(instance.instanceName).toBe('new-instance');
    });

    it('still drops a caller-supplied instanceId', async () => {
      const instance = await resolveInstance(
        fakeRequest({ path: '/instance/create', body: { instanceName: 'new-instance', instanceId: 'attacker-id' } }),
      );

      expect(instance.instanceId).toBeUndefined();
    });
  });

  describe('GET /instance/fetchInstances (no :instanceName in path)', () => {
    it('keeps the instanceName filter sent in the query string', async () => {
      const instance = await resolveInstance(
        fakeRequest({ path: '/instance/fetchInstances', query: { instanceName: 'wanted' } }),
      );

      expect(instance.instanceName).toBe('wanted');
    });
  });

  describe('routes with :instanceName in path (cross-instance bypass from #2549)', () => {
    it('does not let a query instanceName replace the authenticated instance', async () => {
      const instance = await resolveInstance(
        fakeRequest({
          path: '/chat/findMessages/my-instance',
          params: { instanceName: 'my-instance' },
          query: { instanceName: 'victim-instance' },
          body: {},
        }),
      );

      expect(instance.instanceName).toBe('my-instance');
    });

    it('does not let a body instanceName replace the authenticated instance', async () => {
      const instance = await resolveInstance(
        fakeRequest({
          path: '/message/sendText/my-instance',
          params: { instanceName: 'my-instance' },
          body: { instanceName: 'victim-instance' },
        }),
      );

      expect(instance.instanceName).toBe('my-instance');
    });

    it('does not let a body instanceName replace the authenticated instance when the URL merely mentions /instance/create', async () => {
      const instance = await resolveInstance(
        fakeRequest({
          path: '/chat/findMessages/my-instance',
          params: { instanceName: 'my-instance' },
          query: { ref: '/instance/create' },
          body: { instanceName: 'victim-instance' },
        }),
      );

      expect(instance.instanceName).toBe('my-instance');
    });

    it('does not let a query instanceName replace the authenticated instance when the URL merely mentions /instance/fetchInstances', async () => {
      const instance = await resolveInstance(
        fakeRequest({
          path: '/chat/findMessages/my-instance',
          params: { instanceName: 'my-instance' },
          query: { instanceName: 'victim-instance', ref: '/instance/fetchInstances' },
        }),
      );

      expect(instance.instanceName).toBe('my-instance');
    });
  });
});
