import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';

const groupJid = ['1203630', '00000001'].join('') + '@g.us';

function fakeService() {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { name: 'baileys-test', wuid: ['5511', '900000000'].join('') + '@s.whatsapp.net' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    client: {},
    prismaRepository: { contact: { findMany: vi.fn(async () => []) } },
  });
  return service;
}

describe('BaileysStartupService.whatsappNumber for groups', () => {
  it('reads the group from the metadata cache instead of querying WhatsApp again', async () => {
    const service = fakeService();
    service.getGroupMetadataCache = vi.fn(async () => ({ id: groupJid, subject: 'Equipe' }));
    service.findGroup = vi.fn(async () => ({ id: groupJid, subject: 'Equipe' }));

    const result = await service.whatsappNumber({ numbers: [groupJid] });

    expect(service.getGroupMetadataCache).toHaveBeenCalledWith(groupJid);
    expect(service.findGroup).not.toHaveBeenCalled();
    expect(result).toEqual([expect.objectContaining({ jid: groupJid, exists: true, name: 'Equipe' })]);
  });

  it('reports a group missing from WhatsApp as not existing', async () => {
    const service = fakeService();
    service.getGroupMetadataCache = vi.fn(async () => null);
    service.findGroup = vi.fn(async () => null);

    const result = await service.whatsappNumber({ numbers: [groupJid] });

    expect(result).toEqual([expect.objectContaining({ jid: groupJid, exists: false })]);
  });
});
