import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chatwootRequest = vi.hoisted(() => vi.fn());

vi.mock('@figuro/chatwoot-sdk/dist/core/request', () => ({ request: chatwootRequest }));
vi.mock('@api/server.module', () => ({}));

import { ChatwootService } from '@api/integrations/chatbot/chatwoot/services/chatwoot.service';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import { ConfigService } from '@config/env.config';

const instance = { instanceName: 'cw-test', instanceId: 'instance-id' };
const lid = '123456789012345@lid';
const phoneJid = ['5511', '900000004@s.whatsapp.net'].join('');
const provider = { accountId: 1, url: 'http://chatwoot.local', token: 'token', nameInbox: 'evolution' };

function memoryCache() {
  const store = new Map<string, unknown>();
  return {
    has: vi.fn(async (key: string) => store.has(key)),
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: unknown) => void store.set(key, value)),
    delete: vi.fn(async (key: string) => void store.delete(key)),
  };
}

function fakeClient() {
  return {
    contacts: {
      search: vi.fn(async () => ({ payload: [] })),
      create: vi.fn(async ({ data }: any) => ({ id: 9, ...data })),
      update: vi.fn(async ({ id, data }: any) => ({ id, ...data })),
      listConversations: vi.fn(async () => ({ payload: [] })),
    },
    conversations: {
      create: vi.fn(async () => ({ id: 99 })),
      filter: vi.fn(async () => ({ payload: [] })),
      get: vi.fn(),
    },
  };
}

function buildService() {
  const client = fakeClient();
  const waInstance = { profilePicture: vi.fn(async () => ({ profilePictureUrl: null })) };
  const service: any = new ChatwootService(
    { waInstances: { [instance.instanceName]: waInstance } } as any,
    new ConfigService(),
    { message: { findFirst: vi.fn(async () => null) } } as any,
    memoryCache() as any,
  );
  vi.spyOn(service, 'clientCw').mockImplementation(async () => {
    service.provider = provider;
    return client;
  });
  vi.spyOn(service, 'addLabelToContact').mockResolvedValue(true);
  vi.spyOn(service, 'getInbox').mockResolvedValue({ id: 7, name: 'evolution' });
  return { service, client, waInstance };
}

beforeEach(() => {
  chatwootRequest.mockReset();
  chatwootRequest.mockResolvedValue({ payload: [] });
});

describe('ChatwootService.findContactByIdentifier', () => {
  it('returns the contact whose identifier matches exactly, not the first partial search hit', async () => {
    const { service, client } = buildService();
    client.contacts.search.mockResolvedValue({
      payload: [
        { id: 1, identifier: phoneJid },
        { id: 2, identifier: lid },
      ],
    });

    expect(await service.findContactByIdentifier(instance, lid)).toEqual(expect.objectContaining({ id: 2 }));
  });

  it('falls back to the identifier filter when the search has no exact match', async () => {
    const { service } = buildService();
    chatwootRequest.mockResolvedValue({ payload: [{ id: 3, identifier: lid }] });

    expect(await service.findContactByIdentifier(instance, lid)).toEqual(expect.objectContaining({ id: 3 }));
  });
});

describe('ChatwootService.createContact', () => {
  it('does not store the digits of a LID as a phone number', async () => {
    const { service, client } = buildService();

    await service.createContact(instance, lid.split('@')[0], 7, false, 'Maria', null, lid);

    expect(client.contacts.create.mock.calls[0][0].data).not.toHaveProperty('phone_number');
    expect(client.contacts.create.mock.calls[0][0].data).toEqual(expect.objectContaining({ identifier: lid }));
  });
});

describe('ChatwootService.createConversation', () => {
  it('opens a conversation for a LID message that carries no phone number', async () => {
    const { service, client } = buildService();
    vi.spyOn(service, 'findContact').mockResolvedValue(null);

    const conversationId = await service.createConversation(instance, {
      key: { id: 'LID-1', remoteJid: lid, fromMe: false, addressingMode: 'lid' },
      pushName: 'Maria',
    });

    expect(conversationId).toBe(99);
    expect(client.contacts.create.mock.calls[0][0].data).toEqual(expect.objectContaining({ identifier: lid }));
  });
});

describe('ChatwootService.createConversation in a group', () => {
  it('creates the LID participant of a group message that comes without participantAlt', async () => {
    const { service, waInstance } = buildService();
    const group = ['120363', '000000002@g.us'].join('');
    (waInstance as any).client = { groupMetadata: vi.fn(async () => ({ subject: 'Grupo' })) };
    vi.spyOn(service, 'findContact').mockResolvedValue(null);
    const createContact = vi.spyOn(service, 'createContact');

    const conversationId = await service.createConversation(instance, {
      key: { id: 'G-LID-1', remoteJid: group, fromMe: false, addressingMode: 'lid', participant: lid },
      pushName: 'Maria',
    });

    expect(conversationId).toBe(99);
    expect(createContact).toHaveBeenCalledWith(instance, lid.split('@')[0], 7, false, 'Maria', null, lid);
  });
});

describe('ChatwootService.createConversation for an outgoing group message', () => {
  it('leaves the account owner contact alone', async () => {
    const { service, waInstance } = buildService();
    const group = ['120363', '000000003@g.us'].join('');
    const owner = ['5511', '900000005'].join('');
    (waInstance as any).client = { groupMetadata: vi.fn(async () => ({ subject: 'Grupo' })) };
    vi.spyOn(service, 'findContact').mockImplementation(async (_instance: any, id: string) =>
      id === owner ? { id: 11, name: '', identifier: `${owner}@s.whatsapp.net` } : null,
    );
    const updateContact = vi.spyOn(service, 'updateContact');
    const createContact = vi.spyOn(service, 'createContact');

    await service.createConversation(instance, {
      key: { id: 'G-OUT-1', remoteJid: group, fromMe: true, participant: `${owner}@s.whatsapp.net` },
      pushName: 'Você',
    });

    expect(updateContact).not.toHaveBeenCalledWith(instance, 11, expect.anything());
    expect(createContact.mock.calls.every(([, phone]) => phone !== owner)).toBe(true);
  });
});

describe('ChatwootService.resolveLidToPhone', () => {
  it('does not take the LID digits stored as phone_number for a WhatsApp number', async () => {
    const { service, client } = buildService();
    client.contacts.search.mockResolvedValue({
      payload: [{ id: 4, identifier: lid, phone_number: `+${lid.split('@')[0]}` }],
    });

    expect(await service.resolveLidToPhone(instance, { remoteJid: lid })).toBeNull();
  });

  it('resolves a LID to the phone number of the contact found by identifier', async () => {
    const { service, client } = buildService();
    client.contacts.search.mockResolvedValue({
      payload: [{ id: 4, identifier: lid, phone_number: `+${phoneJid.split('@')[0]}` }],
    });

    expect(await service.resolveLidToPhone(instance, { remoteJid: lid })).toBe(phoneJid);
  });
});

describe('ChatwootService.getOpenConversationByContact', () => {
  it('finds the open conversation of this inbox through the contact and inbox filter', async () => {
    const { service, client } = buildService();
    client.conversations.filter.mockResolvedValue({ payload: [{ id: 5, inbox_id: 7, status: 'open' }] });

    const conversation = await service.getOpenConversationByContact(instance, { id: 7 }, { id: 9 });

    expect(conversation).toEqual(expect.objectContaining({ id: 5 }));
  });

  it('falls back to the contact conversations when Chatwoot rejects the contact_id filter', async () => {
    const { service, client } = buildService();
    client.conversations.filter.mockRejectedValue(Object.assign(new Error('bad filter'), { status: 422 }));
    client.contacts.listConversations.mockResolvedValue({ payload: [{ id: 6, inbox_id: 7, status: 'open' }] });

    const conversation = await service.getOpenConversationByContact(instance, { id: 7 }, { id: 9 });

    expect(conversation).toEqual(expect.objectContaining({ id: 6 }));
  });
});

describe('ChatwootService.eventWhatsapp', () => {
  it('skips a message whose key.id is already in the Chatwoot conversation', async () => {
    const { service } = buildService();
    vi.spyOn(service, 'createConversation').mockResolvedValue(42);
    vi.spyOn(service, 'isImportHistoryAvailable').mockReturnValue(true);
    vi.spyOn(chatwootImport, 'getExistingSourceIds').mockResolvedValue(new Set(['WAID:DUP-1']));
    const createMessage = vi.spyOn(service, 'createMessage').mockResolvedValue({ id: 1 });

    await service.eventWhatsapp('messages.upsert', instance, {
      key: { id: 'DUP-1', remoteJid: phoneJid, fromMe: false },
      pushName: 'Maria',
      message: { conversation: 'oi de novo' },
      messageType: 'conversation',
    });

    expect(createMessage).not.toHaveBeenCalled();
  });
});

describe('ChatwootService.markMessageAsFailed', () => {
  function serviceWithDatabase(query = vi.fn(async () => ({ rowCount: 1 }))) {
    const { service } = buildService();
    service.pgClient = { query };
    return { service, query };
  }

  it('sets the Chatwoot message to failed and keeps the WhatsApp error in its attributes', async () => {
    const { service, query } = serviceWithDatabase();

    await service.markMessageAsFailed({ chatwootMessageId: 55 }, { status: 'ERROR', code: '479', keyId: 'OUT-1' });

    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/SET\s+status = 3/);
    expect(params[1]).toBe(55);
    expect(JSON.parse(params[0]).evolution_error).toEqual(
      expect.objectContaining({ status: 'ERROR', code: '479', key_id: 'OUT-1' }),
    );
  });

  it('does nothing for a message that never reached Chatwoot', async () => {
    const { service, query } = serviceWithDatabase();

    await service.markMessageAsFailed({ chatwootMessageId: null }, { status: 'ERROR' });

    expect(query).not.toHaveBeenCalled();
  });

  // It runs inside the messages.update loop: a throw would drop the rest of the batch.
  it('does not throw when the Chatwoot database refuses the update', async () => {
    const { service } = serviceWithDatabase(vi.fn(async () => Promise.reject(new Error('connection refused'))));

    await expect(service.markMessageAsFailed({ chatwootMessageId: 55 }, { status: 'ERROR' })).resolves.toBeUndefined();
  });

  it('does nothing without a connection to the Chatwoot database', async () => {
    const { service } = buildService();
    service.pgClient = undefined;

    await expect(service.markMessageAsFailed({ chatwootMessageId: 55 }, { status: 'ERROR' })).resolves.toBeUndefined();
  });
});

describe('ChatwootService.eventWhatsapp for a message from a WhatsApp ad', () => {
  const externalAdReply = {
    title: 'Promo de verão',
    body: 'Desconto na primeira compra',
    thumbnailUrl: 'https://cdn.example.com/ad.jpg',
    sourceUrl: 'https://fb.me/ad',
    sourceId: '120200000000000',
    sourceType: 'ad',
  };
  const adMessage = {
    key: { id: 'AD-1', remoteJid: phoneJid, fromMe: false },
    pushName: 'Maria',
    message: { extendedTextMessage: { text: 'Quero saber mais', contextInfo: { externalAdReply } } },
    contextInfo: { externalAdReply },
    messageType: 'extendedTextMessage',
  };
  const referral = {
    source_id: externalAdReply.sourceId,
    source_type: 'ad',
    source_url: externalAdReply.sourceUrl,
    headline: externalAdReply.title,
    body: externalAdReply.body,
    image_url: externalAdReply.thumbnailUrl,
  };

  afterEach(() => vi.restoreAllMocks());

  function adService() {
    const { service } = buildService();
    vi.spyOn(service, 'createConversation').mockResolvedValue(42);
    vi.spyOn(service, 'isImportHistoryAvailable').mockReturnValue(false);
    const createMessage = vi.spyOn(service, 'createMessage').mockResolvedValue({ id: 1 });
    const sendData = vi.spyOn(service, 'sendData').mockResolvedValue({ id: 2 });
    return { service, createMessage, sendData };
  }

  it('still delivers the message, with the ad referral, when the thumbnail cannot be downloaded', async () => {
    const { service, createMessage } = adService();
    vi.spyOn(axios, 'get').mockRejectedValue(new Error('403 Forbidden'));

    await service.eventWhatsapp('messages.upsert', instance, adMessage);

    expect(createMessage).toHaveBeenCalledTimes(1);
    const args = createMessage.mock.calls[0];
    expect(args[2]).toContain('Quero saber mais');
    expect(args[2]).toContain(externalAdReply.sourceUrl);
    expect(args[9]).toEqual(referral);
  });

  it('sends the thumbnail as it came, with the ad referral, when it cannot be resized', async () => {
    const { service, sendData } = adService();
    vi.spyOn(axios, 'get').mockResolvedValue({
      data: Buffer.from('not an image'),
      headers: { 'content-type': 'image/jpeg' },
    });

    await service.eventWhatsapp('messages.upsert', instance, adMessage);

    expect(sendData).toHaveBeenCalledTimes(1);
    const args = sendData.mock.calls[0];
    expect(args[2]).toMatch(/\.jpe?g$/);
    expect(args[9]).toEqual(referral);
  });
});

describe('ChatwootService bot contact', () => {
  const number = ['5511', '900000001'].join('');

  afterEach(() => vi.restoreAllMocks());

  function botService(state = 'close') {
    const { service, client, waInstance } = buildService();
    Object.assign(waInstance, { instanceId: 'instance-id', connectionStatus: { state }, connectToWhatsapp: vi.fn() });
    vi.spyOn(service, 'createBotMessage').mockResolvedValue({ id: 1 });
    return { service, client, waInstance };
  }

  const botMessage = (content: string) => ({
    event: 'message_created',
    message_type: 'outgoing',
    content,
    conversation: { meta: { sender: { identifier: '123456' } }, messages: [] },
    inbox: { name: 'evolution' },
  });

  it.each([
    ['/init', undefined],
    ['/iniciar', undefined],
    [`/init:${number}`, number],
    [`/iniciar:${number}`, number],
  ])('connects the instance on %s', async (content, pairingNumber) => {
    const { service, waInstance } = botService();

    await service.receiveWebhook(instance, botMessage(content));

    expect(waInstance.connectToWhatsapp).toHaveBeenCalledWith(pairingNumber);
  });

  it('does not connect on a message that only contains "init" inside a word', async () => {
    const { service, waInstance } = botService();

    await service.receiveWebhook(instance, botMessage('Conexão definitiva amanhã'));

    expect(waInstance.connectToWhatsapp).not.toHaveBeenCalled();
  });

  it('reopens the latest resolved bot conversation of the inbox to post the QR code', async () => {
    const { service, client } = buildService();
    vi.spyOn(service, 'findContact').mockResolvedValue({ id: 9, identifier: '123456' });
    vi.spyOn(service, 'getOpenConversationByContact').mockResolvedValue(null);
    client.contacts.listConversations.mockResolvedValue({
      payload: [
        { id: 3, inbox_id: 7, status: 'resolved' },
        { id: 5, inbox_id: 7, status: 'resolved' },
        { id: 8, inbox_id: 2, status: 'open' },
      ],
    });
    Object.assign(client.conversations, { toggleStatus: vi.fn(async () => ({})) });
    Object.assign(client, { messages: { create: vi.fn(async () => ({ id: 77 })) } });

    await service.createBotMessage(instance, 'QR code', 'incoming');

    expect((client.conversations as any).toggleStatus).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 5, data: { status: 'open' } }),
    );
    expect((client as any).messages.create).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 5 }));
  });
});

describe('ChatwootService.updateMessageStatus', () => {
  const linked = { chatwootMessageId: 501, chatwootConversationId: 1 };

  const withMessage = (...found: unknown[]) => {
    const { service } = buildService();
    vi.spyOn(service, 'getProvider').mockResolvedValue(provider);
    const lookup = vi.spyOn(service, 'getMessageByKeyId').mockResolvedValue(null);
    for (const result of found) lookup.mockResolvedValueOnce(result);
    return service;
  };

  const patched = () =>
    chatwootRequest.mock.calls
      .filter(([, options]: any) => options.method === 'PATCH')
      .map(([, options]: any) => options);

  it.each([
    ['DELIVERY_ACK', 'delivered'],
    ['DELIVERED', 'delivered'],
    ['READ', 'read'],
    ['PLAYED', 'read'],
  ])('passes %s to the Chatwoot message as %s', async (whatsappStatus, chatwootStatus) => {
    const service = withMessage(linked);

    await service.updateMessageStatus(instance, 'SENT-1', whatsappStatus);

    expect(patched()).toEqual([
      expect.objectContaining({
        url: '/api/v1/accounts/1/conversations/1/messages/501',
        body: { status: chatwootStatus },
      }),
    ]);
  });

  it('marks a failed message failed, with the error', async () => {
    const service = withMessage(linked);

    await service.updateMessageStatus(instance, 'SENT-1', 'FAILED', 'Message undeliverable');

    expect(patched()).toEqual([
      expect.objectContaining({ body: { status: 'failed', external_error: 'Message undeliverable' } }),
    ]);
  });

  it('does not send the statuses Chatwoot already shows', async () => {
    const service = withMessage(linked, linked);

    await service.updateMessageStatus(instance, 'SENT-1', 'SERVER_ACK');
    await service.updateMessageStatus(instance, 'SENT-1', 'PENDING');

    expect(patched()).toEqual([]);
  });

  // markMessageAsFailed() marks a WhatsApp (Baileys) ERROR: passing it here too would mark the message twice.
  it('leaves a WhatsApp ERROR to markMessageAsFailed', async () => {
    const service = withMessage(linked);

    await service.updateMessageStatus(instance, 'SENT-1', 'ERROR');

    expect(patched()).toEqual([]);
  });

  it('waits about 20 s for the link, and gives up after that', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const late = withMessage(null, null, null, linked);
      const never = withMessage();

      const updating = Promise.all([
        late.updateMessageStatus(instance, 'SENT-1', 'READ'),
        never.updateMessageStatus(instance, 'SENT-2', 'READ'),
      ]);
      await vi.runAllTimersAsync();
      await updating;

      expect(patched()).toEqual([expect.objectContaining({ body: { status: 'read' } })]);
      expect(never.getMessageByKeyId).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("patches each instance's own Chatwoot account when statuses of two instances overlap", async () => {
    const { service } = buildService();
    const accounts: Record<string, typeof provider> = {
      first: { ...provider, accountId: 11 },
      second: { ...provider, accountId: 22 },
    };
    vi.spyOn(service, 'getMessageByKeyId').mockResolvedValue(linked);
    vi.spyOn(service, 'getProvider').mockImplementation(async ({ instanceName }: any) => accounts[instanceName]);
    // `this.provider` is shared: the other instance's call can take it while this one waits.
    vi.spyOn(service, 'clientCw').mockImplementation(async ({ instanceName }: any) => {
      service.provider = accounts[instanceName];
      await new Promise((resolve) => setImmediate(resolve));
      return {};
    });

    await Promise.all([
      service.updateMessageStatus({ instanceName: 'first', instanceId: 'first-id' }, 'SENT-1', 'READ'),
      service.updateMessageStatus({ instanceName: 'second', instanceId: 'second-id' }, 'SENT-2', 'READ'),
    ]);

    const accountsPatched = patched().map(({ url }) => url.split('/')[4]);
    expect(accountsPatched.sort()).toEqual(['11', '22']);
  });

  it('waits for a message sent from Chatwoot to be linked to it before giving up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const service = withMessage(null, linked);

      const updating = service.updateMessageStatus(instance, 'SENT-1', 'DELIVERY_ACK');
      await vi.advanceTimersByTimeAsync(2_999);
      expect(service.getMessageByKeyId).toHaveBeenCalledTimes(1);
      expect(patched()).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await updating;

      expect(service.getMessageByKeyId).toHaveBeenCalledTimes(2);
      expect(patched()).toEqual([expect.objectContaining({ body: { status: 'delivered' } })]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ChatwootService.copySentMessage, a message sent through the API', () => {
  const sentByApi = {
    key: { id: 'API-1', remoteJid: phoneJid, fromMe: true },
    message: { conversation: 'Your appointment is tomorrow at 10' },
    messageType: 'conversation',
  };
  const copy = { id: 77, inbox_id: 7, conversation_id: 42 };

  // `rows`: what each UPDATE of the link affects, in order.
  function withCopy(created: unknown, rows: number[] = [1]) {
    const { service } = buildService();
    const eventWhatsapp = vi.spyOn(service, 'eventWhatsapp').mockResolvedValue(created);
    vi.spyOn(service, 'isImportHistoryAvailable').mockReturnValue(false);
    vi.spyOn(service, 'getMessageByKeyId').mockResolvedValue(null);
    const executeRaw = vi.fn(async () => 0);
    for (const affected of rows) executeRaw.mockResolvedValueOnce(affected);
    service.prismaRepository.$executeRaw = executeRaw;
    return { service, eventWhatsapp, executeRaw };
  }

  // The values each UPDATE writes and filters by (the SQL is a tagged template: the values follow the strings).
  const updates = (executeRaw: any) => executeRaw.mock.calls.map(([, ...values]) => values);

  it('creates the copy and links the stored message to it', async () => {
    const { service, eventWhatsapp, executeRaw } = withCopy(copy);

    await service.copySentMessage(instance, sentByApi);

    expect(eventWhatsapp).toHaveBeenCalledWith('send.message', instance, sentByApi);
    expect(updates(executeRaw)).toEqual([expect.arrayContaining([77, 42, 7, instance.instanceId, 'API-1'])]);
  });

  it('links the message once more when the channel had not stored it yet', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const { service, executeRaw } = withCopy(copy, [0, 1]);

      const copying = service.copySentMessage(instance, sentByApi);
      await vi.runAllTimersAsync();
      await copying;

      expect(executeRaw).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tries the link again when the database fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const { service, executeRaw } = withCopy(copy);
      executeRaw.mockReset();
      executeRaw.mockRejectedValueOnce(new Error('connection reset')).mockResolvedValueOnce(1);

      const copying = service.copySentMessage(instance, sentByApi);
      await vi.runAllTimersAsync();
      await copying;

      expect(executeRaw).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks the copy failed when WhatsApp answered with an error before the link', async () => {
    const { service } = withCopy(copy);
    const failedBeforeLink = { ...sentByApi, status: 'ERROR', chatwootMessageId: 77 };
    vi.spyOn(service, 'getMessageByKeyId').mockResolvedValue(failedBeforeLink);
    const markMessageAsFailed = vi.spyOn(service, 'markMessageAsFailed').mockResolvedValue(undefined);

    await service.copySentMessage(instance, sentByApi);

    expect(markMessageAsFailed).toHaveBeenCalledWith(
      failedBeforeLink,
      expect.objectContaining({ status: 'ERROR', keyId: 'API-1' }),
    );
  });

  it('links nothing when Chatwoot did not create a copy', async () => {
    const { service, executeRaw } = withCopy(undefined);

    await service.copySentMessage(instance, sentByApi);

    expect(executeRaw).not.toHaveBeenCalled();
  });
});
