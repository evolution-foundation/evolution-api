import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';

const groupJid = '120363000000000001@g.us';
const senderJid = '123456789012345@lid';
const contactJid = ['5511', '900000001'].join('') + '@s.whatsapp.net';

// A service with only what the tested methods touch; the methods themselves come from the real prototype.
function fakeService(storedKeys: object[] = []) {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    // `instance` first: the instanceId setter writes into it.
    instance: { name: 'baileys-test' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    client: { readMessages: vi.fn(async () => undefined), sendReceipts: vi.fn(async () => undefined) },
    prismaRepository: {
      message: { findMany: vi.fn(async () => storedKeys.map((key) => ({ key }))) },
    },
  });
  return service;
}

describe('BaileysStartupService read receipts in groups', () => {
  it('adds the sender of a group message, taken from the stored message, to the read receipt', async () => {
    const service = fakeService([{ id: 'G1', remoteJid: groupJid, fromMe: false, participant: senderJid }]);

    await service.markMessageAsRead({ readMessages: [{ id: 'G1', remoteJid: groupJid, fromMe: false }] });

    expect(service.client.readMessages).toHaveBeenCalledWith([
      { id: 'G1', remoteJid: groupJid, fromMe: false, participant: senderJid },
    ]);
    expect(service.prismaRepository.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ instanceId: 'instance-id' }) }),
    );
  });

  it('keeps the participant sent by the caller and does not query the database', async () => {
    const service = fakeService();

    await service.markMessageAsRead({
      readMessages: [{ id: 'G2', remoteJid: groupJid, fromMe: false, participant: senderJid }],
    });

    expect(service.client.readMessages).toHaveBeenCalledWith([
      { id: 'G2', remoteJid: groupJid, fromMe: false, participant: senderJid },
    ]);
    expect(service.prismaRepository.message.findMany).not.toHaveBeenCalled();
  });

  it('leaves direct chats as they were, with a single query for all group messages', async () => {
    const other = '123456789099999@lid';
    const service = fakeService([
      { id: 'G3', remoteJid: groupJid, fromMe: false, participant: senderJid },
      { id: 'G4', remoteJid: groupJid, fromMe: false, participant: other },
    ]);

    await service.markMessageAsRead({
      readMessages: [
        { id: 'D1', remoteJid: contactJid, fromMe: false },
        { id: 'G3', remoteJid: groupJid, fromMe: false },
        { id: 'G4', remoteJid: groupJid, fromMe: false },
      ],
    });

    expect(service.client.readMessages).toHaveBeenCalledWith([
      { id: 'D1', remoteJid: contactJid, fromMe: false },
      { id: 'G3', remoteJid: groupJid, fromMe: false, participant: senderJid },
      { id: 'G4', remoteJid: groupJid, fromMe: false, participant: other },
    ]);
    expect(service.prismaRepository.message.findMany).toHaveBeenCalledTimes(1);
  });

  it('ignores a stored message with the same id in another chat', async () => {
    const service = fakeService([
      { id: 'G5', remoteJid: '120363000000000002@g.us', fromMe: false, participant: senderJid },
    ]);

    await service.markMessageAsRead({ readMessages: [{ id: 'G5', remoteJid: groupJid, fromMe: false }] });

    expect(service.client.readMessages).toHaveBeenCalledWith([{ id: 'G5', remoteJid: groupJid, fromMe: false }]);
  });

  it('adds the sender to the played receipt of a group audio', async () => {
    const service = fakeService([{ id: 'A1', remoteJid: groupJid, fromMe: false, participant: senderJid }]);

    await service.markMessageAsPlayed({ playedMessages: [{ id: 'A1', remoteJid: groupJid, fromMe: false }] });

    expect(service.client.sendReceipts).toHaveBeenCalledWith(
      [{ id: 'A1', remoteJid: groupJid, fromMe: false, participant: senderJid }],
      'played',
    );
  });
});
