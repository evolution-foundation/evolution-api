import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() }, waMonitor: {} }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { Events } from '@api/types/wa.types';

const remoteJid = ['5511', '900000001'].join('') + '@s.whatsapp.net';
const DELIVERY_ACK = 3;

// `messageHandle` is an instance property, so the service goes through its real constructor.
function createService() {
  const configService: any = {
    get: (key: string) =>
      key === 'DATABASE'
        ? { PROVIDER: 'postgresql', SAVE_DATA: { NEW_MESSAGE: true, MESSAGE_UPDATE: true, CHATS: true } }
        : {},
  };
  const prismaRepository: any = {
    $queryRaw: vi.fn(async () => [{ id: 'message-id', status: 'SERVER_ACK', key: { remoteJid } }]),
    messageUpdate: { create: vi.fn(async () => ({})) },
    chat: { findFirst: vi.fn(async () => null) },
  };
  const cache: any = { get: vi.fn(async () => undefined), set: vi.fn(async () => undefined) };

  const service: any = new BaileysStartupService(
    configService,
    {} as any,
    prismaRepository,
    cache,
    cache,
    cache,
    {} as any,
  );
  service.logger = { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() };
  service.sendDataWebhook = vi.fn();
  return { service, prismaRepository };
}

describe('BaileysStartupService messages.update', () => {
  it('skips a receipt without remoteJid and keeps processing the batch', async () => {
    const { service, prismaRepository } = createService();

    await service.messageHandle['messages.update'](
      [
        { key: { id: 'OWN_DEVICE', fromMe: true, remoteJid: undefined }, update: { status: DELIVERY_ACK } },
        { key: { id: 'CONTACT', fromMe: true, remoteJid }, update: { status: DELIVERY_ACK } },
      ],
      {},
    );

    expect(prismaRepository.messageUpdate.create).toHaveBeenCalledTimes(1);
    expect(prismaRepository.messageUpdate.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ keyId: 'CONTACT', remoteJid, status: 'DELIVERY_ACK' }),
    });
    expect(service.sendDataWebhook).toHaveBeenCalledTimes(1);
    expect(service.sendDataWebhook).toHaveBeenCalledWith(
      Events.MESSAGES_UPDATE,
      expect.objectContaining({ keyId: 'CONTACT', remoteJid }),
    );
  });
});
