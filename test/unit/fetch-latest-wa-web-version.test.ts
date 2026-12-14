import { fetchLatestWaWebVersion } from '@utils/fetchLatestWaWebVersion';
import axios from 'axios';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

function memoryCache() {
  const store = new Map<string, unknown>();
  return {
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: unknown) => void store.set(key, value)),
    hGet: vi.fn(async (key: string, field: string) => store.get(`${key}:${field}`)),
    hSet: vi.fn(async (key: string, field: string, value: unknown) => void store.set(`${key}:${field}`, value)),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('fetchLatestWaWebVersion', () => {
  it('asks WhatsApp Web once when many instances start at the same time', async () => {
    const get = vi.spyOn(axios, 'get').mockImplementation(async () => {
      await delay(20);
      return { data: 'self.__swData={"client_revision":1012345678}' };
    });
    const cache = memoryCache();

    const results = await Promise.all(Array.from({ length: 5 }, () => fetchLatestWaWebVersion({}, cache as any)));

    expect(get).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.version)).toEqual(Array(5).fill([2, 3000, 1012345678]));
  });
});
