import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  emit: async (_data: any): Promise<any> => undefined,
  receive: async (_data: any): Promise<any> => undefined,
}));

// The channel services and server.module import each other; only the two entry points are needed here.
vi.mock('@api/server.module', () => ({
  chatbotController: { emit: (data: any) => hooks.emit(data) },
  metaController: { receiveWebhook: (data: any) => hooks.receive(data) },
}));
vi.mock('@utils/sendTelemetry', () => ({ sendTelemetry: () => {} }));
vi.mock('@api/integrations/storage/s3/libs/minio.server', () => ({
  uploadFile: async () => {},
  getObjectUrl: async () => 'https://s3.example.com/media',
}));

import { EvoHubController } from '@api/integrations/channel/evohub/evohub.controller';
import { MetaController } from '@api/integrations/channel/meta/meta.controller';
import { MetaRouter } from '@api/integrations/channel/meta/meta.router';
import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';
import { BaseChatbotController } from '@api/integrations/chatbot/base-chatbot.controller';

const jid = (number: string) => `${number}@s.whatsapp.net`;
const metadata = {
  display_phone_number: ['1555', '0783881'].join(''),
  phone_number_id: ['106540', '352242922'].join(''),
};
const customer = ['1650', '5551234'].join('');
const secondCustomer = ['1650', '5559999'].join('');

const message = (id = 'wamid.phone-1', to = customer) => ({
  id,
  from: metadata.display_phone_number,
  to,
  timestamp: '1739321024',
  type: 'text',
  text: { body: 'A colleague replied from the Business app' },
});
const envelope = (value: any, field = 'smb_message_echoes') => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'test-waba', changes: [{ field, value }] }],
});

function harness(instanceId = 'tenant-a') {
  const events: any[] = [];
  const emitted: any[] = [];
  const stored: any[] = [];
  const updates: any[] = [];
  const errors: any[] = [];
  const service = Object.create(BusinessStartupService.prototype);
  Object.assign(service, {
    // `instance` first: the instanceId setter writes into it.
    instance: { id: instanceId, name: instanceId },
    localSettings: {},
    localWebhook: {},
    localChatwoot: {},
    logger: { log() {}, warn() {}, info() {}, verbose() {}, error: (error: any) => errors.push(error) },
    configService: { get: () => ({ ENABLED: false, ENABLE: false, SAVE_DATA: {} }) },
    findSettings: async () => ({}),
    loadChatwoot: async () => {},
    sendDataWebhook: async (event: string, data: any) => events.push({ event, data }),
    prismaRepository: {
      message: {
        create: async ({ data }: any) => {
          stored.push(data);
          return { ...data, id: 'db-id' };
        },
        findFirst: async () => null,
      },
      messageUpdate: { create: async ({ data }: any) => updates.push(data) },
      contact: {
        findFirst: async () => null,
        create: async () => {},
        updateMany: async (query: any) => updates.push(query),
      },
    },
  });
  hooks.emit = async (data: any) => emitted.push(data);
  const controller = new MetaController(
    {
      instance: {
        findFirst: async ({ where }: any) =>
          where.number === metadata.phone_number_id ? { id: instanceId, name: instanceId } : null,
      },
    } as any,
    { waInstances: { [instanceId]: service } } as any,
  );
  return { service, controller, events, emitted, stored, updates, errors };
}

const appSecret = 'synthetic-test-app-secret';
const signBody = (body: string, secret = appSecret) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const pending = () => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};
const settledWithin50ms = (work: Promise<unknown>) =>
  Promise.race([work.then(() => 'settled'), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 50))]);

const servers: { close: () => void; closeAllConnections: () => void }[] = [];
afterEach(() => {
  servers.splice(0).forEach((server) => {
    server.closeAllConnections();
    server.close();
  });
});

async function routerHarness(secret = appSecret, captureRaw = true) {
  const h = harness();
  let dispatches = 0;
  hooks.receive = (body: any) => {
    dispatches++;
    return h.controller.receiveWebhook(body);
  };
  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buffer) => {
        if (captureRaw) req.rawBody = buffer;
      },
    }),
  );
  app.use(new MetaRouter({ get: () => ({ APP_SECRET: secret, TOKEN_WEBHOOK: 'test-verify-token' }) } as any).router);
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/meta`;
  const post = (body: string, signature?: string) =>
    fetch(url, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        ...(signature === undefined ? {} : { 'X-Hub-Signature-256': signature }),
      },
    });
  return { ...h, url, post, dispatches: () => dispatches };
}

describe('POST /webhook/meta', () => {
  it('still takes unsigned notifications when no App Secret is configured', async () => {
    const h = await routerHarness('');
    const response = await h.post(JSON.stringify(envelope({ metadata, message_echoes: [message()] })));

    expect(response.status).toBe(200);
    expect(h.dispatches()).toBe(1);
  });

  it('rejects missing, invalid and tampered signatures before dispatch when an App Secret is configured', async () => {
    const h = await routerHarness();
    const body = JSON.stringify(envelope({ metadata, message_echoes: [message()] }), null, 2);
    const signatures = [
      undefined,
      '',
      'sha1=' + 'a'.repeat(40),
      'sha256=invalid',
      'sha256=' + 'f'.repeat(64),
      signBody(body, 'wrong-secret'),
    ];

    for (const signature of signatures) {
      const response = await h.post(body, signature);
      expect(response.status, String(signature)).toBe(401);
    }
    for (const tampered of [body.replace(customer, secondCustomer), JSON.stringify(JSON.parse(body))]) {
      expect((await h.post(tampered, signBody(body))).status).toBe(401);
    }
    expect(h.dispatches()).toBe(0);
    expect(h.stored).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('answers a notification signed over its original UTF-8 bytes and processes it', async () => {
    const h = await routerHarness();
    const body = JSON.stringify(
      envelope({ metadata, message_echoes: [{ ...message(), text: { body: 'Olá 👋' } }] }),
      null,
      2,
    );
    const response = await h.post(body, signBody(body));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'success' });
    expect(h.dispatches()).toBe(1);
    await vi.waitFor(() => expect(h.stored).toHaveLength(1));
    expect(h.emitted[0].msg.key).toEqual({ id: 'wamid.phone-1', remoteJid: jid(customer), fromMe: true });
  });

  it('answers before a slow bot finishes', async () => {
    const h = await routerHarness('');
    const bot = pending();
    hooks.emit = () => bot.promise;

    const answer = await settledWithin50ms(h.post(JSON.stringify(envelope({ metadata, message_echoes: [message()] }))));
    bot.release();

    expect(answer).toBe('settled');
  });

  it('rejects a signed notification when the raw bytes were not kept', async () => {
    const h = await routerHarness(appSecret, false);
    const body = JSON.stringify(envelope({ metadata, message_echoes: [message()] }));

    expect((await h.post(body, signBody(body))).status).toBe(401);
    expect(h.dispatches()).toBe(0);
  });

  it('keeps the GET verification handshake on the verification token', async () => {
    const h = await routerHarness('');
    const response = await fetch(`${h.url}?hub.verify_token=test-verify-token&hub.challenge=12345`);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('12345');
    expect(h.dispatches()).toBe(0);
  });
});

describe('BusinessStartupService.connectToWhatsapp, Coexistence echoes', () => {
  it('delivers a Business app echo as an outgoing message in the customer conversation', async () => {
    const h = harness();
    await h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [message()] }));

    const upserts = h.events.filter((item) => item.event === 'messages.upsert');
    expect(upserts).toHaveLength(1);
    expect(upserts[0].data.key).toEqual({ id: 'wamid.phone-1', remoteJid: jid(customer), fromMe: true });
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].msg.key.fromMe).toBe(true);
    expect(h.stored).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });

  it('runs Chatwoot before the webhook and the bot, keeping the Chatwoot ids', async () => {
    const h = harness();
    const order: string[] = [];
    h.service.configService.get = (key: string) => ({ ENABLED: key === 'CHATWOOT', ENABLE: false, SAVE_DATA: {} });
    h.service.localChatwoot.enabled = true;
    h.service.chatwootService = {
      eventWhatsapp: async (event: string) => {
        if (event === 'messages.upsert') {
          order.push('chatwoot');
          return { id: 10, inbox_id: 20, conversation_id: 30 };
        }
      },
    };
    const upserts: any[] = [];
    h.service.sendDataWebhook = async (event: string, data: any) => {
      if (event === 'messages.upsert') {
        order.push('webhook');
        upserts.push(data);
      }
    };
    hooks.emit = async () => order.push('bot');

    await h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [message()] }));

    expect(order).toEqual(['chatwoot', 'webhook', 'bot']);
    expect(upserts[0]).toMatchObject({ chatwootMessageId: 10, chatwootInboxId: 20, chatwootConversationId: 30 });
    expect(h.errors).toEqual([]);
  });

  it('keeps classic inbound messages incoming, even without contacts', async () => {
    const h = harness();
    const inbound = { ...message('wamid.customer'), from: customer, to: metadata.display_phone_number };
    await h.service.connectToWhatsapp(envelope({ metadata, messages: [inbound] }, 'messages'));

    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].msg.key).toEqual({ id: inbound.id, remoteJid: jid(customer), fromMe: false });
    expect(h.errors).toEqual([]);
  });

  it('keeps a message from the phone_number_id outgoing outside the echo arrays', async () => {
    const h = harness();
    const outgoing = { ...message('wamid.business-id'), from: metadata.phone_number_id };
    await h.controller.receiveBatch(envelope({ metadata, messages: [outgoing] }, 'messages'));

    expect(h.stored[0].key).toEqual({ id: outgoing.id, remoteJid: jid(customer), fromMe: true });
    expect(h.emitted[0].remoteJid).toBe(jid(customer));
    expect(h.emitted[0].msg.key.fromMe).toBe(true);
  });

  it.each([false, true])('matches each customer of a batch to its own contact profile (echo: %s)', async (isEcho) => {
    const h = harness();
    const customers = [customer, secondCustomer];
    h.service.prismaRepository.contact.findFirst = async ({ where }: any) => ({
      remoteJid: where.remoteJid,
      pushName: 'Previously saved name',
    });
    const messages = customers.map((number, index) => ({
      ...message(`wamid.profile-${index}`, isEcho ? number : metadata.display_phone_number),
      from: isEcho ? metadata.display_phone_number : number,
    }));

    await h.controller.receiveBatch(
      envelope({
        metadata,
        contacts: [
          { wa_id: secondCustomer, profile: { name: 'Bob' } },
          { wa_id: metadata.display_phone_number, profile: { name: 'Business' } },
          { wa_id: customer, profile: { name: 'Alice' } },
        ],
        [isEcho ? 'message_echoes' : 'messages']: messages,
      }),
    );

    const expected = [
      [jid(customer), 'Alice'],
      [jid(secondCustomer), 'Bob'],
    ];
    expect(h.stored.map((item) => [item.key.remoteJid, item.pushName])).toEqual(expected);
    expect(h.emitted.map((item) => item.pushName)).toEqual(['Alice', 'Bob']);
    expect(h.updates.map((item) => [item.where.remoteJid, item.data.pushName])).toEqual(expected);
    expect(h.events.filter((item) => item.event === 'contacts.update').map((item) => item.data.pushName)).toEqual([
      'Alice',
      'Bob',
    ]);
  });

  it('never takes the name of an unmatched contact profile', async () => {
    const h = harness();
    h.service.prismaRepository.contact.findFirst = async () => ({
      remoteJid: jid(customer),
      pushName: 'Saved customer',
    });

    await h.controller.receiveBatch(
      envelope({
        metadata,
        contacts: [{ wa_id: secondCustomer, profile: { name: 'Unrelated customer' } }],
        message_echoes: [message()],
      }),
    );

    expect(h.stored[0].pushName).toBe('Saved customer');
    expect(h.updates[0].data.pushName).toBe('Saved customer');
  });

  it('reads smb_message_echoes when messages and message_echoes are empty', async () => {
    const h = harness();
    await h.service.connectToWhatsapp(
      envelope({ metadata, messages: [], message_echoes: [], smb_message_echoes: [message()] }),
    );

    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0].msg.key.fromMe).toBe(true);
  });

  it('delivers every message of an echo batch with its own recipient', async () => {
    const h = harness();
    await h.service.connectToWhatsapp(
      envelope({ metadata, message_echoes: [message(), message('wamid.phone-2', secondCustomer)] }),
    );

    expect(h.emitted.map((item) => item.remoteJid)).toEqual([jid(customer), jid(secondCustomer)]);
  });

  it('keeps contact updates inside the instance that got the message', async () => {
    const h = harness();
    h.service.prismaRepository.contact.findFirst = async () => ({ remoteJid: jid(customer), pushName: 'Customer' });
    await h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [message()] }));

    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].where).toEqual({ instanceId: 'tenant-a', remoteJid: jid(customer) });
  });

  it('logs a message that cannot be stored and keeps processing the batch', async () => {
    const h = harness();
    const create = h.service.prismaRepository.message.create;
    h.service.prismaRepository.message.create = async (query: any) => {
      if (query.data.key.id === 'wamid.phone-1') throw new Error('database unavailable');
      return create(query);
    };

    await h.service.connectToWhatsapp(
      envelope({ metadata, message_echoes: [message(), message('wamid.phone-2', secondCustomer)] }),
    );

    expect(h.stored.map((item) => item.key.id)).toEqual(['wamid.phone-2']);
    expect(h.errors).toContainEqual(expect.objectContaining({ message: 'database unavailable' }));
  });

  it.each(['audio', 'image', 'video', 'document', 'sticker'])(
    'delivers a %s sent from the app without S3 without storing it',
    async (type) => {
      const h = harness();
      const media = { ...message(`wamid.${type}`), type, [type]: { id: 'synthetic-media', mime_type: `${type}/test` } };
      await h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [media] }));

      expect(h.emitted).toHaveLength(1);
      expect(h.emitted[0].msg.key.fromMe).toBe(true);
      expect(h.stored).toHaveLength(0);
    },
  );

  it('does not store again a media message the S3 path already stored', async () => {
    const h = harness();
    const mediaRows: any[] = [];
    h.service.configService.get = (key: string) => ({ ENABLE: key === 'S3', ENABLED: false, SAVE_DATA: {} });
    h.service.hasValidMediaContent = () => true;
    h.service.fetchMediaFromGraph = async () => ({
      result: { data: { mime_type: 'image/png' }, headers: {} },
      buffer: { data: Buffer.from('synthetic image bytes') },
    });
    h.service.prismaRepository.media = { create: async ({ data }: any) => mediaRows.push(data) };
    const image = { ...message('wamid.image'), type: 'image', image: { id: 'synthetic-image' } };

    await h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [image] }));

    expect(h.stored).toHaveLength(1);
    expect(mediaRows).toHaveLength(1);
    expect(h.emitted).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });

  it('never gives a concurrent echo the recipient of another customer', async () => {
    const h = harness();
    h.service.findSettings = async () => {
      await new Promise((done) => setTimeout(done, 5));
      return {};
    };

    await Promise.all([
      h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [message('wamid.a')] })),
      h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [message('wamid.b', secondCustomer)] })),
    ]);

    expect(h.emitted.map((item) => [item.msg.key.id, item.remoteJid])).toEqual([
      ['wamid.a', jid(customer)],
      ['wamid.b', jid(secondCustomer)],
    ]);
  });

  it('keeps the direction of inbound messages and echoes that come together', async () => {
    const h = harness();
    await h.service.connectToWhatsapp(
      envelope({ metadata, messages: [{ ...message('wamid.in'), from: customer }], message_echoes: [message()] }),
    );

    expect(h.emitted.map((item) => item.msg.key.fromMe)).toEqual([false, true]);
  });

  it('keeps going after unknown and deleted statuses, with the stored direction', async () => {
    const h = harness();
    h.service.prismaRepository.message.findFirst = async ({ where }: any) =>
      ['wamid.deleted', 'wamid.known'].includes(where.key.equals)
        ? { id: where.key.equals, key: { fromMe: false, remoteJid: jid(customer) } }
        : null;

    await h.service.connectToWhatsapp(
      envelope(
        {
          metadata,
          statuses: [
            { id: 'wamid.unknown', recipient_id: customer, status: 'delivered' },
            { id: 'wamid.deleted', recipient_id: customer, message: null },
            { id: 'wamid.known', recipient_id: customer, status: 'read' },
          ],
        },
        'messages',
      ),
    );

    expect(h.updates.map((item) => item.status)).toEqual(['DELETED', 'READ']);
    expect(h.updates[1]).toMatchObject({ fromMe: false, remoteJid: jid(customer) });
  });
});

describe('MetaController.receiveWebhook', () => {
  it('answers before a slow bot finishes, and then completes the processing', async () => {
    const h = harness();
    const bot = pending();
    hooks.emit = (data: any) => {
      h.emitted.push(data);
      return bot.promise;
    };

    const answer = await settledWithin50ms(
      h.controller.receiveWebhook(envelope({ metadata, message_echoes: [message()] })),
    );
    expect(answer).toBe('settled');

    await vi.waitFor(() => expect(h.emitted).toHaveLength(1));
    expect(h.stored).toHaveLength(0);
    bot.release();
    await vi.waitFor(() => expect(h.stored).toHaveLength(1));
  });

  it('answers before a slow event handler finishes', async () => {
    const h = harness();
    const handler = pending();
    h.service.eventHandler = () => handler.promise;

    const answer = await settledWithin50ms(
      h.controller.receiveWebhook(envelope({ metadata, message_echoes: [message()] })),
    );
    handler.release();

    expect(answer).toBe('settled');
  });

  it('logs a batch it cannot read instead of rejecting', async () => {
    const h = harness();
    const logged = vi.spyOn((h.controller as any).logger, 'error').mockImplementation(() => {});

    await expect(
      h.controller.receiveWebhook({ object: 'whatsapp_business_account', entry: [{ changes: 5 }] }),
    ).resolves.toEqual({ status: 'success' });
    await vi.waitFor(() => expect(logged).toHaveBeenCalled());
  });

  it('routes every change of every entry to its own instance', async () => {
    const calls: any[] = [];
    const names = ['number-a', 'number-b', 'number-c'];
    const controller = new MetaController(
      { instance: { findFirst: async ({ where }: any) => ({ name: where.number }) } } as any,
      {
        waInstances: Object.fromEntries(
          names.map((name) => [name, { connectToWhatsapp: async (data: any) => calls.push({ name, data }) }]),
        ),
      } as any,
    );
    const values = names.map((number) => ({ metadata: { phone_number_id: number }, message_echoes: [message()] }));
    const data = envelope(values[0]);
    data.entry[0].changes.push({ field: 'smb_message_echoes', value: values[1] });
    data.entry.push({ id: 'second-waba', changes: [{ field: 'smb_message_echoes', value: values[2] }] });

    await controller.receiveBatch(data);

    expect(calls.map((item) => item.name)).toEqual(names);
    expect(calls[1].data.entry[0].changes).toHaveLength(1);
    expect(calls[1].data.entry[0].changes[0].value.metadata.phone_number_id).toBe('number-b');
    expect(calls[2].data.entry).toHaveLength(1);
    expect(calls[2].data.entry[0].id).toBe('second-waba');
  });

  it.each([
    [['EVOHUB', 'WHATSAPP-BUSINESS'], 'WHATSAPP-BUSINESS', 'EVOHUB'],
    [['WHATSAPP-BUSINESS', 'EVOHUB'], 'WHATSAPP-BUSINESS', 'EVOHUB'],
    [['EVOHUB', null], null, 'EVOHUB'],
    [[null, 'EVOHUB'], null, 'EVOHUB'],
  ])(
    'routes the same phone number id to an instance of its own integration (stored: %j)',
    async (stored, metaTarget, evohubTarget) => {
      const rows = stored.map((integration) => ({
        name: String(integration),
        number: metadata.phone_number_id,
        integration,
      }));
      const matches = (row: any, where: any): boolean => {
        const { OR, ...fields } = where;
        return (
          Object.entries(fields).every(([field, value]) => row[field] === value) &&
          (!OR || OR.some((alternative: any) => matches(row, alternative)))
        );
      };
      const calls: string[] = [];
      const repository = {
        instance: { findFirst: async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null },
      } as any;
      const monitor = {
        waInstances: Object.fromEntries(
          rows.map(({ name }) => [name, { connectToWhatsapp: async () => calls.push(name) }]),
        ),
      } as any;

      await new MetaController(repository, monitor).receiveBatch(envelope({ metadata, message_echoes: [message()] }));
      await new EvoHubController(repository, monitor, {} as any).receiveBatch(
        envelope({ metadata, message_echoes: [message()] }),
      );

      expect(calls).toEqual([String(metaTarget), String(evohubTarget)]);
    },
  );

  it('goes on with the rest of the batch after a change it cannot process', async () => {
    const calls: string[] = [];
    const controller = new MetaController(
      { instance: { findFirst: async ({ where }: any) => ({ name: where.number }) } } as any,
      {
        waInstances: {
          'number-a': {
            connectToWhatsapp: async () => {
              calls.push('number-a');
              throw new Error('processing failed');
            },
          },
          'number-c': { connectToWhatsapp: async () => calls.push('number-c') },
        },
      } as any,
    );
    const data = envelope({ metadata: { phone_number_id: 'number-a' }, message_echoes: [message()] });
    data.entry[0].changes.push(
      {
        field: 'smb_message_echoes',
        value: { metadata: { phone_number_id: 'not-loaded' }, message_echoes: [message()] },
      },
      {
        field: 'smb_message_echoes',
        value: { metadata: { phone_number_id: 'number-c' }, message_echoes: [message()] },
      },
    );

    await expect(controller.receiveBatch(data)).resolves.toBeUndefined();
    expect(calls).toEqual(['number-a', 'number-c']);
  });

  it('processes a message without waiting for its webhook delivery', async () => {
    const h = harness();
    const delivery = pending();
    h.service.sendDataWebhook = () => delivery.promise;

    const processing = await settledWithin50ms(
      h.controller.receiveBatch(envelope({ metadata, message_echoes: [message()] })),
    );
    delivery.release();

    expect(processing).toBe('settled');
    expect(h.stored).toHaveLength(1);
    expect(h.emitted).toHaveLength(1);
  });

  describe.each(['update webhook', 'delete webhook', 'delete Chatwoot'])('a status %s', (dispatch) => {
    const statusHarness = () => {
      const h = harness();
      h.service.prismaRepository.message.findFirst = async () => ({
        id: 'db-status',
        key: { fromMe: true, remoteJid: jid(customer) },
      });
      h.service.configService.get = (key: string) => ({ ENABLED: key === 'CHATWOOT' });
      h.service.localChatwoot.enabled = true;
      h.service.chatwootService = { eventWhatsapp: async () => {} };
      const status = {
        id: 'wamid.status',
        recipient_id: customer,
        ...(dispatch.startsWith('update') ? { status: 'read' } : { message: null }),
      };
      return { ...h, payload: envelope({ metadata, statuses: [status] }, 'messages') };
    };
    const setHandler = (h: any, handler: () => Promise<void>) => {
      if (dispatch.endsWith('Chatwoot')) h.service.chatwootService.eventWhatsapp = handler;
      else h.service.sendDataWebhook = handler;
    };

    it('is started without holding the processing', async () => {
      const h = statusHarness();
      const delivery = pending();
      let started = false;
      setHandler(h, () => {
        started = true;
        return delivery.promise;
      });

      const processing = await settledWithin50ms(h.controller.receiveBatch(h.payload));
      delivery.release();

      expect(processing).toBe('settled');
      expect(started).toBe(true);
    });

    it('is logged when it fails', async () => {
      const h = statusHarness();
      setHandler(h, () => Promise.reject(new Error('status delivery failed')));

      await expect(h.controller.receiveBatch(h.payload)).resolves.toBeUndefined();
      await vi.waitFor(() =>
        expect(h.errors).toContainEqual(expect.objectContaining({ message: 'status delivery failed' })),
      );
    });
  });
});

describe('native bot and an app echo', () => {
  it.each([false, true])('does not answer the echo (pause the session: %s)', async (pause) => {
    const h = harness();
    const bot = Object.create(BaseChatbotController.prototype);
    const responses: any[] = [];
    const pauses: any[] = [];
    Object.assign(bot, {
      integrationEnabled: true,
      integrationName: 'N8n',
      settingsRepository: { findFirst: async () => ({ listeningFromMe: false, stopBotFromMe: pause }) },
      getSession: async () => (pause ? { id: 'session-a', status: 'opened' } : null),
      checkIgnoreJids: () => false,
      findBotTrigger: async () => ({ listeningFromMe: false, stopBotFromMe: pause }),
      processBot: async (...args: any[]) => responses.push(args),
      prismaRepository: { integrationSession: { update: async (query: any) => pauses.push(query) } },
      waMonitor: { waInstances: {} },
      logger: h.service.logger,
    });
    hooks.emit = (data: any) => bot.emit(data);

    await h.service.connectToWhatsapp(envelope({ metadata, message_echoes: [message()] }));

    expect(responses).toHaveLength(0);
    expect(pauses).toEqual(pause ? [{ where: { id: 'session-a' }, data: { status: 'paused' } }] : []);
    expect(h.errors).toEqual([]);
  });
});
