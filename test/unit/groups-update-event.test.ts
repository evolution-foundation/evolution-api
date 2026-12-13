import { validate } from 'jsonschema';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { EventController } from '@api/integrations/event/event.controller';
import { WebhookController } from '@api/integrations/event/webhook/webhook.controller';
import { webhookSchema } from '@api/integrations/event/webhook/webhook.schema';
import { Events } from '@api/types/wa.types';
import { ConfigService, Webhook } from '@config/env.config';
import { instanceSchema } from '@validate/instance.schema';

// The name the event managers look up: 'groups.update' → 'GROUPS_UPDATE'.
const eventName = Events.GROUPS_UPDATE.replace(/[.-]/gm, '_').toUpperCase();

afterEach(() => vi.unstubAllEnvs());

describe('groups.update event name', () => {
  it('is in the default event list of every integration', () => {
    expect(EventController.events).toContain(eventName);
  });

  it('can be chosen when creating an instance', () => {
    const body = { instanceName: 'grupos', integration: 'WHATSAPP-BAILEYS', webhookEvents: [eventName] };
    expect(validate(body, instanceSchema).valid).toBe(true);
  });

  it('turns on the global webhook with WEBHOOK_EVENTS_GROUPS_UPDATE', () => {
    vi.stubEnv('WEBHOOK_EVENTS_GROUPS_UPDATE', 'true');
    expect(new ConfigService().get<Webhook>('WEBHOOK').EVENTS[eventName]).toBe(true);
  });
});

describe('legacy GROUP_UPDATE event name', () => {
  const upsert = vi.fn(async (args: any) => args.update);
  const controller = (Controller: any, name: string) =>
    Object.assign(Object.create(Controller.prototype), {
      prisma: { [name]: { upsert } },
      monitor: { waInstances: { grupos: { instanceId: 'instance-id' } } },
      status: true,
      name,
    });

  it('is still accepted by the instance and webhook schemas', () => {
    const instance = { instanceName: 'grupos', integration: 'WHATSAPP-BAILEYS', webhookEvents: ['GROUP_UPDATE'] };
    expect(validate(instance, instanceSchema).valid).toBe(true);
    expect(
      validate({ webhook: { enabled: true, url: 'http://x', events: ['GROUP_UPDATE'] } }, webhookSchema).valid,
    ).toBe(true);
  });

  it.each([
    ['webhook', WebhookController],
    ['rabbitmq', EventController],
  ])('is stored as GROUPS_UPDATE by the %s integration', async (name, Controller) => {
    upsert.mockClear();
    await controller(Controller, name).set('grupos', { [name]: { enabled: true, events: ['GROUP_UPDATE', 'CALL'] } });

    expect(upsert.mock.calls[0][0].update.events).toEqual(['GROUPS_UPDATE', 'CALL']);
  });
});
