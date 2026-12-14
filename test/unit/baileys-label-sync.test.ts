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
  const keys = { set: vi.fn() };
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { id: 'instance-id', name: 'baileys-test', authState: { state: { keys } } },
    eventProcessingQueue: Promise.resolve(),
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    prismaRepository: {
      label: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (work) => work(transaction)),
    },
    client: {
      authState: { keys },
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

  it('keeps the chat labels when the resync brings no label state', async () => {
    const { service } = fakeService([]);

    await syncLabels(service);

    expect(service.prismaRepository.$transaction).not.toHaveBeenCalled();
    expect(service.logger.warn).toHaveBeenCalled();
  });
});
