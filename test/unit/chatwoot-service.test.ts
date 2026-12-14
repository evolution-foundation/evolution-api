import { beforeEach, describe, expect, it, vi } from 'vitest';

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

  // Two instances of the same number create the same contact in the same second: Chatwoot can answer the loser 500.
  const raceWith = (status: number) => {
    const { service, client } = buildService();
    client.contacts.create = vi.fn(async () => {
      throw Object.assign(new Error('create failed'), { status });
    });
    const existing = { id: 12, identifier: phoneJid };
    // Only the contact's own identifier finds it.
    vi.spyOn(service, 'findContactByIdentifier').mockImplementation(async (_instance, identifier) =>
      identifier === phoneJid ? existing : null,
    );
    return { service, existing };
  };

  it('finds the contact another instance just created when Chatwoot answers 500, without waiting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const { service, existing } = raceWith(500);

      const creating = service.createContact(instance, phoneJid.split('@')[0], 7, false, 'Maria', null, phoneJid);
      // No fake timer is advanced: the lookup must not wait for one.
      const settled = await Promise.race([
        creating,
        new Promise((resolve) => setImmediate(() => resolve('still waiting'))),
      ]);

      expect(settled).toEqual(existing);
      expect(service.findContactByIdentifier).toHaveBeenCalledWith(instance, phoneJid);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still finds it after a 422', async () => {
    const { service, existing } = raceWith(422);

    expect(await service.createContact(instance, phoneJid.split('@')[0], 7, false, 'Maria', null, phoneJid)).toEqual(
      existing,
    );
    expect(service.findContactByIdentifier).toHaveBeenCalledWith(instance, phoneJid);
  });

  // The service is shared by every instance: another instance's Chatwoot call can replace the provider while a
  // lookup is awaited, as the other instance of the same number does in that race.
  const otherInstanceProvider = { ...provider, nameInbox: 'evolution-cloud-api' };

  it('labels the contact found after a 500 with its own inbox when another instance changes the provider', async () => {
    const { service, existing } = raceWith(500);
    service.findContactByIdentifier.mockImplementation(async (_instance, identifier) => {
      service.provider = otherInstanceProvider;
      return identifier === phoneJid ? existing : null;
    });

    await service.createContact(instance, phoneJid.split('@')[0], 7, false, 'Maria', null, phoneJid);

    expect(service.addLabelToContact).toHaveBeenCalledWith(provider.nameInbox, existing.id);
  });

  it('labels the contact it created with its own inbox when another instance changes the provider', async () => {
    const { service } = buildService();
    vi.spyOn(service, 'findContact').mockImplementation(async () => {
      service.provider = otherInstanceProvider;
      return { id: 9 };
    });

    await service.createContact(instance, phoneJid.split('@')[0], 7, false, 'Maria', null, phoneJid);

    expect(service.addLabelToContact).toHaveBeenCalledWith(provider.nameInbox, 9);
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
