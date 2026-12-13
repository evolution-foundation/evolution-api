import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { InstanceController } from '@api/controllers/instance.controller';

const GLOBAL_KEY = 'global-key';
const rows = () => [{ id: 'instance-id', name: 'tokens', token: 'instance-token', number: null }];

function controller(expose: boolean) {
  return Object.assign(Object.create(InstanceController.prototype), {
    configService: {
      get: (key: string) =>
        key === 'AUTHENTICATION' ? { API_KEY: { KEY: GLOBAL_KEY }, EXPOSE_IN_FETCH_INSTANCES: expose } : {},
    },
    prismaRepository: { instance: { findMany: vi.fn(async () => rows()) } },
    waMonitor: { instanceInfo: vi.fn(async () => rows()), instanceInfoById: vi.fn(async () => rows()) },
  });
}

describe('InstanceController.fetchInstances', () => {
  it.each([
    ['the global key', {}, GLOBAL_KEY],
    ['the global key and an instance id', { instanceId: 'instance-id' }, GLOBAL_KEY],
    ['the instance token', {}, 'instance-token'],
  ])('leaves the token out with %s when exposure is off', async (_case, query, key) => {
    const result = await controller(false).fetchInstances(query, key);

    expect(result).toHaveLength(1);
    expect(result[0]).not.toHaveProperty('token');
    expect(result[0]).toEqual(expect.objectContaining({ name: 'tokens' }));
  });

  it('returns the token when exposure is on', async () => {
    const result = await controller(true).fetchInstances({}, GLOBAL_KEY);

    expect(result[0]).toEqual(expect.objectContaining({ token: 'instance-token' }));
  });
});
