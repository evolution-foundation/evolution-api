import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { EvolutionStartupService } from '@api/integrations/channel/evolution/evolution.channel.service';
import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';

const number = ['5511', '900000001'].join('');

function fakeService(Service: any) {
  const service = Object.create(Service.prototype);
  Object.assign(service, {
    instance: { name: 'unsupported-test' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    sendDataWebhook: vi.fn(),
    prismaRepository: {
      contact: { findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
      chat: { findFirst: vi.fn(), create: vi.fn() },
    },
  });
  return service;
}

describe('Baileys-only endpoints on the Cloud API and Evolution channels', () => {
  it.each([
    ['Cloud API', 'productMessage', BusinessStartupService],
    ['Cloud API', 'updateContact', BusinessStartupService],
    ['Evolution', 'productMessage', EvolutionStartupService],
    ['Evolution', 'updateContact', EvolutionStartupService],
  ])('%s: %s answers 400 without touching contacts', async (_name, method, Service) => {
    const service = fakeService(Service);

    await expect(
      service[method]({ number, fullName: 'Ana', productId: '1', businessOwnerJid: number, productImage: 'x' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(service.prismaRepository.contact.create).not.toHaveBeenCalled();
    expect(service.prismaRepository.contact.updateMany).not.toHaveBeenCalled();
  });
});

describe('Group lookup by participant on the Cloud API and Evolution channels', () => {
  it.each([
    ['Cloud API', BusinessStartupService],
    ['Evolution', EvolutionStartupService],
  ])('%s: fetchGroupsByParticipant answers 400', async (_name, Service) => {
    const service = fakeService(Service);

    await expect(service.fetchGroupsByParticipant({ participant: number })).rejects.toMatchObject({ status: 400 });
  });
});
