import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { EvolutionStartupService } from '@api/integrations/channel/evolution/evolution.channel.service';

// A service with only what sending a text touches; the methods themselves come from the real prototype.
function fakeService() {
  const service = Object.create(EvolutionStartupService.prototype);
  Object.assign(service, {
    // `instance` first: the instanceId setter writes into it.
    instance: { name: 'evolution-test' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    configService: { get: (key: string) => (key === 'CHATWOOT' ? { ENABLED: true } : {}) },
    localChatwoot: { enabled: true },
    chatwootService: { copySentMessage: vi.fn(async () => undefined), eventWhatsapp: vi.fn() },
    sendDataWebhook: vi.fn(),
    prismaRepository: { message: { create: vi.fn(async () => ({})) } },
  });
  return service;
}

describe('EvolutionStartupService, a message sent through the API with Chatwoot on', () => {
  it('copies it to Chatwoot with copySentMessage, which links the copy for its delivery status', async () => {
    const service = fakeService();
    const number = ['5511', '900000001'].join('');

    await service.textMessage({ number, text: 'hello' });

    expect(service.chatwootService.copySentMessage).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'instance-id' }),
      expect.objectContaining({ key: expect.objectContaining({ id: expect.stringMatching(/\S/), fromMe: true }) }),
    );
    expect(service.chatwootService.eventWhatsapp).not.toHaveBeenCalled();
  });
});
