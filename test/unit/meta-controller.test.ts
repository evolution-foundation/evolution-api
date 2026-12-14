import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { MetaController } from '@api/integrations/channel/meta/meta.controller';

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('MetaController.receiveWebhook', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    unhandled.length = 0;
  });

  const build = () => {
    const prisma: any = { instance: { findFirst: vi.fn(async () => null) }, template: { findFirst: vi.fn() } };
    const connectToWhatsapp = vi.fn(async () => undefined);
    const controller = new MetaController(prisma, { waInstances: { cloud: { connectToWhatsapp } } } as any);
    return { controller, prisma, connectToWhatsapp };
  };

  // An account webhook, as Meta sends it for the WABA: no `metadata`, so no phone_number_id.
  const accountUpdate = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '102290129340398',
        time: 1700000000,
        changes: [
          {
            field: 'account_update',
            value: {
              event: 'PARTNER_REMOVED',
              waba_info: { waba_id: '102290129340398' },
              disconnection_info: { reason: 'PRIMARY_INACTIVITY', initiated_by: 'SYSTEM' },
            },
          },
        ],
      },
    ],
  };

  it('answers an account webhook without failing, and does not look for an instance', async () => {
    process.on('unhandledRejection', onUnhandled);
    const { controller, prisma } = build();

    expect(await controller.receiveWebhook(accountUpdate)).toEqual({ status: 'success' });
    await flush();

    expect(unhandled).toEqual([]);
    expect(prisma.instance.findFirst).not.toHaveBeenCalled();
  });

  it('still hands a message webhook to its instance', async () => {
    const { controller, prisma, connectToWhatsapp } = build();
    prisma.instance.findFirst = vi.fn(async () => ({ name: 'cloud' }));
    const messages = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '102290129340398',
          changes: [
            {
              field: 'messages',
              value: { metadata: { phone_number_id: '123456789012345' }, messages: [{ id: 'wamid.1' }] },
            },
          ],
        },
      ],
    };

    await controller.receiveWebhook(messages);
    await vi.waitFor(() => expect(connectToWhatsapp).toHaveBeenCalledWith(messages));

    expect(prisma.instance.findFirst).toHaveBeenCalledWith({ where: { number: '123456789012345' } });
  });

  it('logs the field of an account webhook on one line, whatever it contains', async () => {
    const { controller } = build();
    const verbose = vi.fn();
    (controller as any).logger = { verbose, error: vi.fn(), warn: vi.fn() };
    const forged = structuredClone(accountUpdate);
    forged.entry[0].changes[0].field = 'account_update\n[Evolution API] ERROR fake line';

    await controller.receiveWebhook(forged);
    await flush();

    expect(verbose).toHaveBeenCalledTimes(1);
    expect(verbose.mock.calls[0][0]).not.toContain('\n');
  });
});
