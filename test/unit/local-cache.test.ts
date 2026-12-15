import { afterEach, describe, expect, it, vi } from 'vitest';

import { LocalCache } from '@cache/localcache';
import { ConfigService } from '@config/env.config';

afterEach(() => {
  vi.unstubAllEnvs();
  LocalCache.localCache.flushAll();
});

const storedTtl = async (envTtl: string | undefined) => {
  vi.stubEnv('CACHE_LOCAL_TTL', envTtl);
  const cache = new LocalCache(new ConfigService(), 'ttl-test');
  await cache.set('key', 'value');
  return LocalCache.localCache.getTtl(cache.buildKey('key'));
};

describe('LocalCache TTL', () => {
  it('keeps entries without expiry when CACHE_LOCAL_TTL is 0', async () => {
    expect(await storedTtl('0')).toBe(0);
  });

  it('expires entries after CACHE_LOCAL_TTL seconds', async () => {
    const before = Date.now();
    const expiresAt = await storedTtl('120');
    expect(expiresAt).toBeGreaterThanOrEqual(before + 120_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
  });
});
