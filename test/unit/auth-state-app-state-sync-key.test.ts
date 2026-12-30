import { describe, expect, it } from 'vitest';

import { CacheService } from '@api/services/cache.service';
import { LocalCache } from '@cache/localcache';
import { ConfigService } from '@config/env.config';
import { AuthStateProvider } from '@utils/use-multi-file-auth-state-provider-files';
import { useMultiFileAuthStateRedisDb } from '@utils/use-multi-file-auth-state-redis-db';
import { AuthenticationState, proto } from 'baileys';

const wire = proto.Message.AppStateSyncKeyData.encode({
  keyData: Buffer.alloc(32, 7),
  fingerprint: { rawId: 123, currentIndex: 4, deviceIndexes: [0, 1, 2] },
  timestamp: 1735480000000,
}).finish();

async function expectRoundTrip(state: AuthenticationState) {
  await state.keys.set({ 'app-state-sync-key': { AAAB: proto.Message.AppStateSyncKeyData.decode(wire) } });

  const { AAAB: key } = await state.keys.get('app-state-sync-key', ['AAAB']);
  expect(Buffer.isBuffer(key.keyData)).toBe(true);
  expect(Buffer.from(key.keyData)).toEqual(Buffer.alloc(32, 7));
  expect(Buffer.from(proto.Message.AppStateSyncKeyData.encode(key).finish())).toEqual(Buffer.from(wire));
}

function fakeProviderFiles() {
  const files = new Map<string, unknown>();
  return {
    create: async () => [{ status: 200 }],
    write: async (instance: string, key: string, body: { data: string }) => {
      files.set(`${instance}/${key}`, JSON.parse(body.data));
      return [{ status: 200 }];
    },
    read: async (instance: string, key: string) => [{ status: 200, data: files.get(`${instance}/${key}`) }],
    delete: async (instance: string, key: string) => {
      files.delete(`${instance}/${key}`);
      return [{ status: 200 }];
    },
    removeSession: async () => [{ status: 200 }],
  };
}

describe('app-state sync key read back from storage', () => {
  it('keeps the key bytes in the Redis auth state', async () => {
    const cache = new CacheService(new LocalCache(new ConfigService(), 'instance'));
    const { state } = await useMultiFileAuthStateRedisDb(`app-state-${Date.now()}`, cache);

    await expectRoundTrip(state);
  });

  it('keeps the key bytes in the provider files auth state', async () => {
    const provider = new AuthStateProvider(fakeProviderFiles() as any);
    const { state } = await provider.authStateProvider(`app-state-${Date.now()}`);

    await expectRoundTrip(state);
  });
});
