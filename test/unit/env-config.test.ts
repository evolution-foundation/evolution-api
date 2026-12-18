import { afterEach, describe, expect, it, vi } from 'vitest';

import { CacheConf, ConfigService, HttpServer, WaBusiness } from '@config/env.config';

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

  it('keeps 0 and falls back to one day on negative or non-numeric values', () => {
    vi.stubEnv('CACHE_LOCAL_TTL', '0');
    expect(new ConfigService().get<CacheConf>('CACHE').LOCAL.TTL).toBe(0);

    for (const value of ['-1', 'abc', '']) {
      vi.stubEnv('CACHE_LOCAL_TTL', value);
      expect(new ConfigService().get<CacheConf>('CACHE').LOCAL.TTL).toBe(86400);
    }
  });
});

describe('SERVER.KEEPALIVE_TIMEOUT', () => {
  const keepAlive = () => new ConfigService().get<HttpServer>('SERVER').KEEPALIVE_TIMEOUT;

  it('defaults above the 90 s idle timeout of pooled clients such as Go net/http', () => {
    vi.stubEnv('SERVER_KEEPALIVE_TIMEOUT', undefined);
    expect(keepAlive()).toBe(95000);
  });

  it('reads SERVER_KEEPALIVE_TIMEOUT in milliseconds', () => {
    vi.stubEnv('SERVER_KEEPALIVE_TIMEOUT', '120000');
    expect(keepAlive()).toBe(120000);
  });

  it('falls back to the default on zero, negative or non-numeric values', () => {
    for (const value of ['0', '-1', 'abc', '']) {
      vi.stubEnv('SERVER_KEEPALIVE_TIMEOUT', value);
      expect(keepAlive()).toBe(95000);
    }
  });
});

describe('WA_BUSINESS.NUMBER_CHECK_MINUTES', () => {
  const minutes = () => new ConfigService().get<WaBusiness>('WA_BUSINESS').NUMBER_CHECK_MINUTES;

  it('is off unless WA_BUSINESS_NUMBER_CHECK_MINUTES is set', () => {
    vi.stubEnv('WA_BUSINESS_NUMBER_CHECK_MINUTES', undefined);
    expect(minutes()).toBe(0);
  });

  it('reads WA_BUSINESS_NUMBER_CHECK_MINUTES, and takes a negative or non-numeric value as off', () => {
    vi.stubEnv('WA_BUSINESS_NUMBER_CHECK_MINUTES', '30');
    expect(minutes()).toBe(30);
    for (const value of ['-5', 'abc', '']) {
      vi.stubEnv('WA_BUSINESS_NUMBER_CHECK_MINUTES', value);
      expect(minutes()).toBe(0);
    }
  });
});
