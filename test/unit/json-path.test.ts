import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { ChannelStartupService } from '@api/services/channel.service';
import { configService } from '@config/env.config';
import { jsonPath } from '@utils/jsonPath';

const asProvider = (provider: string) => {
  const get = configService.get.bind(configService);
  vi.spyOn(configService, 'get').mockImplementation((key: any) =>
    key === 'DATABASE' ? { ...get(key), PROVIDER: provider } : get(key),
  );
};

afterEach(() => vi.restoreAllMocks());

describe('jsonPath', () => {
  it('is an array on PostgreSQL and a JSONPath string on MySQL', () => {
    asProvider('postgresql');
    expect(jsonPath('id')).toEqual(['id']);
    asProvider('mysql');
    expect(jsonPath('id')).toBe('$.id');
  });
});

describe('ChannelStartupService.fetchMessages on MySQL', () => {
  it('filters the message key with JSONPath strings', async () => {
    asProvider('mysql');
    const findMany = vi.fn(async () => []);
    const service = Object.assign(Object.create(ChannelStartupService.prototype), {
      instance: {},
      prismaRepository: { message: { count: vi.fn(async () => 0), findMany } },
    });

    await service.fetchMessages({ where: { key: { id: 'ABC', fromMe: false } } });

    expect(findMany.mock.calls[0][0].where.AND).toEqual(
      expect.arrayContaining([{ key: { path: '$.id', equals: 'ABC' } }, { key: { path: '$.fromMe', equals: false } }]),
    );
  });
});
