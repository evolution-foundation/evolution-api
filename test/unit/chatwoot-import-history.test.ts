import { afterEach, describe, expect, it, vi } from 'vitest';

// The Chatwoot service and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({}));

import { postgresClient } from '@api/integrations/chatbot/chatwoot/libs/postgres.client';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';

const instance = { instanceName: 'import-test' } as any;
const phone = ['5511', '900000005'].join('');
const remoteJid = `${phone}@s.whatsapp.net`;

afterEach(() => vi.restoreAllMocks());

describe('ChatwootImport.importHistoryMessages', () => {
  it('marks the messages of ours in the history as external_echo, like the live ones', async () => {
    const query = vi.fn(async () => ({ rowCount: 2, rows: [] }));
    vi.spyOn(postgresClient, 'getChatwootConnection').mockReturnValue({ query } as any);
    vi.spyOn(chatwootImport, 'getChatwootUser').mockResolvedValue({ user_type: 'User', user_id: 1 } as any);
    vi.spyOn(chatwootImport, 'getExistingSourceIds').mockResolvedValue(new Set());
    vi.spyOn(chatwootImport, 'selectOrCreateFksFromChatwoot').mockResolvedValue(
      new Map([[`+${phone}`, { conversation_id: 10, contact_id: 20 }]]) as any,
    );
    vi.spyOn(chatwootImport, 'importHistoryContacts').mockResolvedValue(undefined as any);
    const chatwootService = { getConversationMessage: (message: any) => message?.conversation } as any;

    chatwootImport.addHistoryMessages(instance, [
      { key: { id: 'IN-1', remoteJid, fromMe: false }, message: { conversation: 'Hi' }, messageTimestamp: 1700000000 },
      {
        key: { id: 'OUT-1', remoteJid, fromMe: true },
        message: { conversation: 'Hello' },
        messageTimestamp: 1700000001,
      },
    ] as any);

    await chatwootImport.importHistoryMessages(instance, chatwootService, { id: 7 } as any, { accountId: 1 } as any);

    const [sql, binds] = query.mock.calls.find(([text]) => String(text).includes('INSERT INTO messages')) as any[];
    expect(sql).toMatch(/content_type,\s*content_attributes, sender_type/);
    // Each row's content_attributes comes right after its message_type ('0' incoming, '1' outgoing).
    const attributesOf = (sourceId: string) => binds[binds.indexOf(sourceId) - 3];
    expect(attributesOf('WAID:OUT-1')).toBe('{"external_echo":true}');
    expect(attributesOf('WAID:IN-1')).toBe('{}');
  });
});
