import { describe, expect, it, vi } from 'vitest';

import { N8nController } from '@api/integrations/chatbot/n8n/controllers/n8n.controller';
import { TypebotController } from '@api/integrations/chatbot/typebot/controllers/typebot.controller';

vi.mock('@api/server.module', () => ({}));

const data = {
  instance: { instanceName: 'session-test', instanceId: 'instance-id' },
  remoteJid: 'contact@s.whatsapp.net',
  msg: { key: { fromMe: false }, message: { conversation: 'hello' } },
} as any;

function setup(enabled: boolean, status: string, fallbackId?: string) {
  const bot = { id: 'bot-id', enabled };
  const session = { botId: bot.id, status };
  const bots = { findFirst: vi.fn().mockResolvedValue(bot) };
  const settings = { findFirst: vi.fn().mockResolvedValue({ fallbackId }) };
  const prisma = {
    integrationSession: { findFirst: vi.fn().mockResolvedValue(session) },
    n8n: bots,
    n8nSetting: settings,
    typebot: bots,
    typebotSetting: settings,
  } as any;
  const monitor = { waInstances: { 'session-test': {} } } as any;
  return { prisma, monitor, session };
}

describe('chatbot session dispatch', () => {
  it.each([
    ['opened', undefined],
    ['closed', undefined],
    ['opened', 'bot-id'],
  ])('skips a disabled n8n bot (session %s, fallback %s)', async (status, fallbackId) => {
    const { prisma, monitor } = setup(false, status, fallbackId);
    const service = { process: vi.fn() };
    const controller = new N8nController(service as any, prisma, monitor);
    controller.integrationEnabled = true;

    await controller.emit(data);

    expect(prisma.n8n.findFirst).toHaveBeenCalledExactlyOnceWith({ where: { id: 'bot-id' } });
    expect(service.process).not.toHaveBeenCalled();
  });

  it('continues an enabled n8n session', async () => {
    const { prisma, monitor, session } = setup(true, 'opened');
    const service = { process: vi.fn() };
    const controller = new N8nController(service as any, prisma, monitor);
    controller.integrationEnabled = true;

    await controller.emit(data);

    expect(service.process.mock.calls[0][3]).toBe(session);
  });

  it('keeps a disabled Typebot reachable through an existing session', async () => {
    const { prisma, monitor, session } = setup(false, 'opened');
    const service = { processTypebot: vi.fn() };
    const controller = new TypebotController(service as any, prisma, monitor);
    controller.integrationEnabled = true;

    await controller.emit(data);

    expect(service.processTypebot.mock.calls[0][3]).toBe(session);
  });
});
