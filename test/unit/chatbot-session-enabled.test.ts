import { describe, expect, it, vi } from 'vitest';

import type { EmitData } from '@api/integrations/chatbot/chatbot.controller';
import { N8nController } from '@api/integrations/chatbot/n8n/controllers/n8n.controller';
import type { N8nService } from '@api/integrations/chatbot/n8n/services/n8n.service';
import { TypebotController } from '@api/integrations/chatbot/typebot/controllers/typebot.controller';
import type { TypebotService } from '@api/integrations/chatbot/typebot/services/typebot.service';
import type { PrismaRepository } from '@api/repository/repository.service';
import type { WAMonitoringService } from '@api/services/monitor.service';
import type { IntegrationSession, N8n } from '@prisma/client';

vi.mock('@api/server.module', () => ({}));

const data = {
  instance: { instanceName: 'session-test', instanceId: 'instance-id' },
  remoteJid: 'contact@s.whatsapp.net',
  msg: { key: { fromMe: false }, message: { conversation: 'hello' } },
} satisfies EmitData;

// The controllers only use a subset of each dependency in these tests.
function stub<T>(members: Partial<T>): T {
  return members as T;
}

type MockRepositories = 'integrationSession' | 'n8n' | 'n8nSetting' | 'typebot' | 'typebotSetting';

function setup(enabled: boolean, status: IntegrationSession['status'], fallbackId?: string) {
  const bot: Pick<N8n, 'id' | 'enabled'> = { id: 'bot-id', enabled };
  const session: Pick<IntegrationSession, 'id' | 'botId' | 'status'> = { id: 'session-id', botId: bot.id, status };
  const bots = { findFirst: vi.fn().mockResolvedValue(bot) };
  const settings = { findFirst: vi.fn().mockResolvedValue({ fallbackId }) };
  const prisma = {
    integrationSession: { findFirst: vi.fn().mockResolvedValue(session), update: vi.fn() },
    n8n: bots,
    n8nSetting: settings,
    typebot: bots,
    typebotSetting: settings,
  } satisfies { [K in MockRepositories]: Partial<PrismaRepository[K]> };
  const monitor = stub<WAMonitoringService>({ waInstances: { 'session-test': {} } });
  return { prisma: prisma as unknown as PrismaRepository, monitor, session, settings };
}

function setupN8n(...args: Parameters<typeof setup>) {
  const { prisma, monitor, session, settings } = setup(...args);
  const process = vi.fn<N8nService['process']>();
  const controller = new N8nController(stub<N8nService>({ process }), prisma, monitor);
  controller.integrationEnabled = true;
  return { controller, process, prisma, session, settings };
}

describe('chatbot session dispatch', () => {
  it.each([
    ['opened', undefined],
    ['closed', undefined],
    ['opened', 'bot-id'],
  ] as const)('skips a disabled n8n bot (session %s, fallback %s)', async (status, fallbackId) => {
    const { controller, prisma, process } = setupN8n(false, status, fallbackId);

    await controller.emit(data);

    expect(prisma.n8n.findFirst).toHaveBeenCalledExactlyOnceWith({ where: { id: 'bot-id' } });
    expect(process).not.toHaveBeenCalled();
  });

  it('pauses a disabled bot session when the operator takes over', async () => {
    const { controller, prisma, process, session, settings } = setupN8n(false, 'opened');
    settings.findFirst.mockResolvedValue({ stopBotFromMe: true });

    await controller.emit({ ...data, msg: { ...data.msg, key: { fromMe: true } } });

    expect(prisma.integrationSession.update).toHaveBeenCalledWith({
      where: { id: session.id },
      data: { status: 'paused' },
    });
    expect(process).not.toHaveBeenCalled();
  });

  it('continues an enabled n8n session', async () => {
    const { controller, process, session } = setupN8n(true, 'opened');

    await controller.emit(data);

    expect(process.mock.calls[0][3]).toBe(session);
  });

  it('keeps a disabled Typebot reachable through an existing session', async () => {
    const { prisma, monitor, session } = setup(false, 'opened');
    const processTypebot = vi.fn<TypebotService['processTypebot']>();
    const controller = new TypebotController(stub<TypebotService>({ processTypebot }), prisma, monitor);
    controller.integrationEnabled = true;

    await controller.emit(data);

    expect(processTypebot.mock.calls[0][3]).toBe(session);
  });
});
