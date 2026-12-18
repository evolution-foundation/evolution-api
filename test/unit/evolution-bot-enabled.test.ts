import { afterEach, describe, expect, it, vi } from 'vitest';

import { EvolutionBotController } from '@api/integrations/chatbot/evolutionBot/controllers/evolutionBot.controller';
import { configService, ConfigService } from '@config/env.config';

// The chatbot controllers and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// The controller reads the shared configService when it is built; answer from the stubbed env instead.
function buildController(env: string | undefined) {
  vi.stubEnv('EVOLUTIONBOT_ENABLED', env);
  const fresh = new ConfigService();
  const original = configService.get.bind(configService);
  vi.spyOn(configService, 'get').mockImplementation((key) => (key === 'EVOLUTIONBOT' ? fresh.get(key) : original(key)));

  const findFirst = vi.fn().mockResolvedValue(null);
  const prisma = {
    evolutionBot: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    evolutionBotSetting: { findFirst },
    integrationSession: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  const controller = new EvolutionBotController({} as any, prisma as any, {} as any);
  return { controller, findFirst };
}

const emitData = {
  instance: { instanceName: 'bot-test', instanceId: 'instance-id' },
  remoteJid: ['5511', '900000001'].join('') + '@s.whatsapp.net',
  msg: { message: { conversation: 'oi' } },
} as any;

describe('EVOLUTIONBOT_ENABLED', () => {
  it('skips the bot lookup on every message when set to false', async () => {
    const { controller, findFirst } = buildController('false');
    await controller.emit(emitData);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('keeps the bot running when set to true', async () => {
    const { controller, findFirst } = buildController('true');
    await controller.emit(emitData);
    expect(findFirst).toHaveBeenCalled();
  });

  it('keeps the bot running when the variable is not set, as before it existed', async () => {
    const { controller, findFirst } = buildController(undefined);
    await controller.emit(emitData);
    expect(findFirst).toHaveBeenCalled();
  });
});

describe('EVOLUTIONBOT.ENABLED', () => {
  it.each([
    [undefined, true],
    ['true', true],
    ['false', false],
  ])('is %s → %s', (value, expected) => {
    vi.stubEnv('EVOLUTIONBOT_ENABLED', value);
    expect(new ConfigService().get('EVOLUTIONBOT')?.ENABLED).toBe(expected);
  });
});
