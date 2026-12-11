import { describe, expect, it } from 'vitest';

import { CacheService } from '@api/services/cache.service';
import { LocalCache } from '@cache/localcache';
import { ConfigService } from '@config/env.config';
import { decodeFileId, idsOfType } from '@utils/auth-state-key-ids';
import { useMultiFileAuthStateRedisDb } from '@utils/use-multi-file-auth-state-redis-db';

async function collect(iterable: AsyncIterable<string>) {
  const ids: string[] = [];
  for await (const id of iterable) ids.push(id);
  return ids.sort();
}

describe('idsOfType', () => {
  it('keeps only the entries of the type and strips the prefix', () => {
    const names = ['message-secret-a_b_1', 'message-secret-a_b_2', 'session-x.0', 'creds'];
    expect(idsOfType('message-secret', names)).toEqual(['a_b_1', 'a_b_2']);
  });

  it('does not mix sender-key with sender-key-memory entries', () => {
    const names = ['sender-key-123-456@g.us::5511.0', 'sender-key-memory-123-456@g.us'];
    expect(idsOfType('sender-key', names)).toEqual(['123-456@g.us::5511.0']);
    expect(idsOfType('sender-key-memory', names)).toEqual(['123-456@g.us']);
  });
});

describe('decodeFileId', () => {
  it('restores the characters the file name escaping replaced', () => {
    expect(decodeFileId('sender-key', '123-456@g.us--5511.0')).toBe('123-456@g.us::5511.0');
    expect(decodeFileId('app-state-sync-key', 'AAAA__BB')).toBe('AAAA/BB');
    expect(decodeFileId('message-secret', 'a_b__c')).toBe('a_b__c');
  });
});

describe('Redis auth state with the message-secret key type', () => {
  const instance = `auth-${Date.now()}`;
  const cache = new CacheService(new LocalCache(new ConfigService(), 'instance'));

  it('stores, lists and deletes message secrets', async () => {
    const { state } = await useMultiFileAuthStateRedisDb(instance, cache);
    const secret = Uint8Array.from({ length: 32 }, (_, i) => i);

    await state.keys.set({
      'message-secret': {
        '5511999999999@s.whatsapp.net_5511999999999@s.whatsapp.net_MSG1': { secret, timestampS: 1700000000 },
        '5511999999999@s.whatsapp.net_me_MSG2': { secret, expiresAtS: 1700086400 },
      },
      'sender-key-memory': { '123-456@g.us': { '5511.0': true } },
    });

    const stored = await state.keys.get('message-secret', [
      '5511999999999@s.whatsapp.net_5511999999999@s.whatsapp.net_MSG1',
    ]);
    const record = stored['5511999999999@s.whatsapp.net_5511999999999@s.whatsapp.net_MSG1'];
    expect(Buffer.from(record.secret)).toEqual(Buffer.from(secret));
    expect(record.timestampS).toBe(1700000000);

    expect(await collect(state.keys.listIds('message-secret'))).toEqual([
      '5511999999999@s.whatsapp.net_5511999999999@s.whatsapp.net_MSG1',
      '5511999999999@s.whatsapp.net_me_MSG2',
    ]);

    await state.keys.set({ 'message-secret': { '5511999999999@s.whatsapp.net_me_MSG2': null } });
    expect(await collect(state.keys.listIds('message-secret'))).toEqual([
      '5511999999999@s.whatsapp.net_5511999999999@s.whatsapp.net_MSG1',
    ]);
    expect(await collect(state.keys.listIds('sender-key'))).toEqual([]);
  });
});
