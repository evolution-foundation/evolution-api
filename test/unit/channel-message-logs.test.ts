import { inspect } from 'util';
import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { EvolutionStartupService } from '@api/integrations/channel/evolution/evolution.channel.service';
import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';

const secret = 'texto-secreto-123';
const number = ['5511', '900000077'].join('');

function loggedText(logger: Record<string, ReturnType<typeof vi.fn>>) {
  return Object.values(logger)
    .flatMap((fn) => fn.mock.calls)
    .map((args) => args.map((arg) => inspect(arg, { depth: 10 })).join(' '))
    .join('\n');
}

function fakeService(Service: any) {
  const logger = { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const service = Object.create(Service.prototype);
  Object.assign(service, {
    instance: { name: 'logs-test' },
    instanceId: 'instance-id',
    phoneNumber: number,
    logger,
    configService: { get: (key: string) => ({ CHATWOOT: { ENABLED: false }, S3: { ENABLE: false } })[key] ?? {} },
    localChatwoot: {},
    localSettings: {},
    sendDataWebhook: vi.fn(),
    post: vi.fn().mockResolvedValue({ messages: [{ id: 'wamid.sent' }] }),
    prismaRepository: {
      message: { create: vi.fn(async ({ data }) => data), findFirst: vi.fn(async () => null) },
      chat: { findFirst: vi.fn(async () => null), create: vi.fn() },
    },
  });
  return { service, logger };
}

describe('message logs of the Cloud API and Evolution channels', () => {
  it.each([
    ['Cloud API', BusinessStartupService],
    ['Evolution', EvolutionStartupService],
  ])('%s: sending a text does not print the text or the recipient', async (_name, Service) => {
    const { service, logger } = fakeService(Service);

    await service.textMessage({ number, text: secret });

    expect(service.sendDataWebhook).toHaveBeenCalled();
    expect(loggedText(logger)).not.toContain(secret);
    expect(loggedText(logger)).not.toContain(number);
  });
});
