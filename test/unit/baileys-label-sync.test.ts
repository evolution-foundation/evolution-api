import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';

const chatA = ['5511', '900000001'].join('') + '@s.whatsapp.net';
const chatB = ['5511', '900000002'].join('') + '@s.whatsapp.net';

const association = (chatId: string, labelId: string, type: 'add' | 'remove' = 'add') => ({
  association: { type: 'label_jid', chatId, labelId },
  type,
});

function fakeService(snapshot: ReturnType<typeof association>[]) {
  const transaction = { chat: { updateMany: vi.fn(), upsert: vi.fn() } };
  // The socket reads the sync version through its cached key store, not the raw auth state.
  const rawKeys = { set: vi.fn() };
  const socketKeys = { set: vi.fn() };
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { id: 'instance-id', name: 'baileys-test', authState: { state: { keys: rawKeys } } },
    eventProcessingQueue: Promise.resolve(),
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    prismaRepository: {
      label: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (work) => work(transaction)),
    },
    client: {
      authState: { keys: socketKeys },
      // The forced resync replays the account's label associations through the label handler.
      resyncAppState: vi.fn(async () => snapshot.forEach((event) => service.collectLabelAssociationSnapshot(event))),
    },
  });
  return { service, transaction };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function syncLabels(service: any) {
  const done = service.syncLabels();
  await vi.runAllTimersAsync();
  return done;
}

describe('BaileysStartupService.syncLabels', () => {
  it('forces a full resync of the regular collection', async () => {
    const { service } = fakeService([]);

    await syncLabels(service);

    expect(service.client.resyncAppState).toHaveBeenCalledWith(['regular'], true);
  });

  it('resets the regular sync version through the socket key store, so the cached version is dropped', async () => {
    const { service } = fakeService([]);

    await syncLabels(service);

    expect(service.client.authState.keys.set).toHaveBeenCalledWith({ 'app-state-sync-version': { regular: null } });
    expect(service.client.authState.keys.set.mock.invocationCallOrder[0]).toBeLessThan(
      service.client.resyncAppState.mock.invocationCallOrder[0],
    );
  });

  it('replaces the chat labels with the snapshot, dropping labels that are gone', async () => {
    const { service, transaction } = fakeService([
      association(chatA, 'label-2'),
      association(chatA, 'label-1'),
      association(chatB, 'label-1'),
      association(chatB, 'label-1', 'remove'),
    ]);

    await syncLabels(service);

    expect(transaction.chat.updateMany).toHaveBeenCalledWith({ where: { instanceId: 'instance-id' }, data: { labels: [] } });
    expect(transaction.chat.upsert).toHaveBeenCalledTimes(1);
    expect(transaction.chat.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { instanceId_remoteJid: { instanceId: 'instance-id', remoteJid: chatA } },
        update: { labels: ['label-1', 'label-2'] },
      }),
    );
  });

  it('answers as soon as the label events are processed, without a fixed wait', async () => {
    const { service } = fakeService([association(chatA, 'label-1')]);
    let answered = false;

    const done = service.syncLabels().then(() => (answered = true));
    for (let i = 0; i < 20 && !answered; i++) await Promise.resolve();

    expect(answered).toBe(true);
    await done;
  });

  it('keeps the chat labels when the resync brings no label state', async () => {
    const { service } = fakeService([]);

    await syncLabels(service);

    expect(service.prismaRepository.$transaction).not.toHaveBeenCalled();
    expect(service.logger.warn).toHaveBeenCalled();
  });
});
