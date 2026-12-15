import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { InstanceController } from '@api/controllers/instance.controller';

const GLOBAL_KEY = 'global-key';
const rows = () => [
  {
    id: 'instance-id',
    name: 'tokens',
    token: 'instance-token',
    number: null,
    Chatwoot: { enabled: true, url: 'https://chatwoot.example', token: 'chatwoot-token' },
    Proxy: { enabled: true, host: 'proxy.example', port: '3128', username: 'user', password: 'proxy-password' },
    Setting: { rejectCall: false, wavoipToken: 'wavoip-token' },
    Websocket: null,
  },
];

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

const paths = [
  ['the global key', {}, GLOBAL_KEY],
  ['the global key and an instance id', { instanceId: 'instance-id' }, GLOBAL_KEY],
  ['the instance token', {}, 'instance-token'],
] as const;

describe('InstanceController.fetchInstances', () => {
  it.each(paths)('leaves the token out with %s when exposure is off', async (_case, query, key) => {
    const result = await controller(false).fetchInstances(query, key);

    expect(result).toHaveLength(1);
    expect(result[0]).not.toHaveProperty('token');
    expect(result[0]).toEqual(expect.objectContaining({ name: 'tokens' }));
  });

  it.each(paths)('leaves the integration secrets out with %s when exposure is off', async (_case, query, key) => {
    const [instance] = await controller(false).fetchInstances(query, key);

    expect(instance.Chatwoot).not.toHaveProperty('token');
    expect(instance.Proxy).not.toHaveProperty('password');
    expect(instance.Setting).not.toHaveProperty('wavoipToken');
    expect(instance.Chatwoot).toEqual(expect.objectContaining({ url: 'https://chatwoot.example' }));
    expect(instance.Proxy).toEqual(expect.objectContaining({ host: 'proxy.example', username: 'user' }));
    expect(instance.Setting).toEqual(expect.objectContaining({ rejectCall: false }));
    expect(instance.Websocket).toBeNull();
  });

  it('returns the token and the integration secrets when exposure is on', async () => {
    const [instance] = await controller(true).fetchInstances({}, GLOBAL_KEY);

    expect(instance).toEqual(expect.objectContaining({ token: 'instance-token' }));
    expect(instance.Chatwoot.token).toBe('chatwoot-token');
    expect(instance.Proxy.password).toBe('proxy-password');
    expect(instance.Setting.wavoipToken).toBe('wavoip-token');
  });
});
