import { validate } from 'jsonschema';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { EventController } from '@api/integrations/event/event.controller';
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
