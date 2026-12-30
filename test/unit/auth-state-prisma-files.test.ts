import { describe, expect, it, vi } from 'vitest';

vi.stubEnv('CACHE_REDIS_ENABLED', 'false');

vi.mock('@config/path.config', async (importOriginal) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const actual: any = await importOriginal();
  return { ...actual, INSTANCE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'auth-files-')) };
});

vi.mock('@api/server.module', () => ({
  prismaRepository: {
    session: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
    },
  },
}));

async function collect(iterable: AsyncIterable<string>) {
  const ids: string[] = [];
  for await (const id of iterable) ids.push(id);
  return ids.sort();
}

const at = (user: string, server: string) => [user, server].join('@');

describe('Prisma auth state with keys in local files', () => {
  it('lists the ids of each type, restoring the characters the file names escape', async () => {
    const { CacheService } = await import('@api/services/cache.service');
    const { default: useMultiFileAuthStatePrisma } = await import('@utils/use-multi-file-auth-state-prisma');
    const { state } = await useMultiFileAuthStatePrisma(`files-${Date.now()}`, new CacheService(undefined));

    const group = at('123-456', 'g.us');
    const secretId = `${at('5511999999999', 's.whatsapp.net')}_me_MSG1`;
    await state.keys.set({
      'message-secret': { [secretId]: { secret: new Uint8Array(32).fill(1) } },
      'sender-key': { [`${group}::5511.0`]: new Uint8Array([1]) },
      'sender-key-memory': { [group]: { '5511.0': true } },
      'app-state-sync-key': { 'AAAA/BB==': { keyData: new Uint8Array([2]) } as any },
    });

    expect(await collect(state.keys.listIds('message-secret'))).toEqual([secretId]);
    expect(await collect(state.keys.listIds('sender-key'))).toEqual([`${group}::5511.0`]);
    expect(await collect(state.keys.listIds('sender-key-memory'))).toEqual([group]);
    expect(await collect(state.keys.listIds('app-state-sync-key'))).toEqual(['AAAA/BB==']);

    const stored = await state.keys.get('message-secret', [secretId]);
    expect(Buffer.from(stored[secretId].secret)).toEqual(Buffer.alloc(32, 1));
  });

  it('reads back the app-state sync key received from WhatsApp with its key bytes', async () => {
    const { proto } = await import('baileys');
    const { CacheService } = await import('@api/services/cache.service');
    const { default: useMultiFileAuthStatePrisma } = await import('@utils/use-multi-file-auth-state-prisma');
    const { state } = await useMultiFileAuthStatePrisma(`app-state-${Date.now()}`, new CacheService(undefined));

    const wire = proto.Message.AppStateSyncKeyData.encode({
      keyData: Buffer.alloc(32, 7),
      fingerprint: { rawId: 123, currentIndex: 4, deviceIndexes: [0, 1, 2] },
      timestamp: 1735480000000,
    }).finish();
    await state.keys.set({ 'app-state-sync-key': { AAAB: proto.Message.AppStateSyncKeyData.decode(wire) } });

    const { AAAB: key } = await state.keys.get('app-state-sync-key', ['AAAB']);
    expect(Buffer.isBuffer(key.keyData)).toBe(true);
    expect(Buffer.from(key.keyData)).toEqual(Buffer.alloc(32, 7));
    expect(Buffer.from(proto.Message.AppStateSyncKeyData.encode(key).finish())).toEqual(Buffer.from(wire));
  });
});
