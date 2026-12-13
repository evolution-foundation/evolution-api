import { afterEach, describe, expect, it, vi } from 'vitest';

import { CacheConf, ConfigService } from '@config/env.config';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('CACHE.LOCAL.TTL', () => {
  it('reads CACHE_LOCAL_TTL, not the Redis TTL', () => {
    vi.stubEnv('CACHE_LOCAL_TTL', '120');
    vi.stubEnv('CACHE_REDIS_TTL', '604800');
    expect(new ConfigService().get<CacheConf>('CACHE').LOCAL.TTL).toBe(120);
  });

  it('falls back to one day when CACHE_LOCAL_TTL is not set', () => {
    vi.stubEnv('CACHE_LOCAL_TTL', undefined);
    vi.stubEnv('CACHE_REDIS_TTL', '604800');
    expect(new ConfigService().get<CacheConf>('CACHE').LOCAL.TTL).toBe(86400);
  });
});
