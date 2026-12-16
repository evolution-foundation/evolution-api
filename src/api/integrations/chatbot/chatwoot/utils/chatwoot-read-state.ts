import { MessageUserReceiptUpdate } from 'baileys';

export const CHATWOOT_READ_STATE_HEADER = 'X-Chatwoot-Read-State-Token';

export type ExternalReadRequest = {
  url: string;
  headers: Record<string, string>;
  data: {
    message_id: number;
    source: 'whatsapp';
    source_cursor: string;
  };
};

/** One group the phone owner read: the messages the receipt names and the time of the read. */
export type WhatsAppOwnerRead = { remoteJid: string; messageIds: string[]; readTimestamp: number };

export function selectWhatsAppOwnerGroupReads(updates: MessageUserReceiptUpdate[]): WhatsAppOwnerRead[] {
  const reads = new Map<string, WhatsAppOwnerRead>();

  for (const update of updates) {
    const { remoteJid, id } = update.key;
    const readTimestamp = update.receipt.readTimestamp;

    // Baileys emits group receipt updates both when another group participant
    // reads one of our outgoing messages (fromMe=true) and when another linked
    // device of this WhatsApp account reads incoming messages (fromMe=false).
    // Only the latter is an owner read position.
    if (!remoteJid?.endsWith('@g.us') || update.key.fromMe !== false || typeof readTimestamp !== 'number' || !id) {
      continue;
    }

    const read = reads.get(remoteJid) ?? { remoteJid, messageIds: [], readTimestamp };
    if (!read.messageIds.includes(id)) read.messageIds.push(id);
    read.readTimestamp = Math.max(read.readTimestamp, readTimestamp);
    reads.set(remoteJid, read);
  }

  return [...reads.values()];
}

export type OwnerReadRow = {
  id: string;
  key: { id?: string; remoteJid?: string; remoteJidAlt?: string; fromMe?: boolean };
  messageTimestamp: number;
  status?: string | null;
  chatwootMessageId: number | null;
  chatwootConversationId: number | null;
};

/**
 * The stored messages a receipt names, in the chat it names. WhatsApp may call one
 * chat by its LID or by its phone id, and a message id can repeat in another chat:
 * a row counts only when its own chat id, its stored alternate id or the known
 * LID-phone mapping says it is the same chat. Anything unclear counts as not read.
 */
export async function selectOwnerReadRows<Row extends OwnerReadRow>(
  rows: Row[],
  remoteJid: string,
  phoneJidForLid: (lid: string) => Promise<string | null>,
): Promise<Row[]> {
  const isLid = (jid?: string) => Boolean(jid?.endsWith('@lid'));
  const matched: Row[] = [];
  for (const row of rows) {
    const stored = row.key?.remoteJid;
    if (row.key?.fromMe !== false || !stored) continue;
    let same = stored === remoteJid || row.key.remoteJidAlt === remoteJid;
    if (!same && isLid(stored) !== isLid(remoteJid)) {
      const [lid, phone] = isLid(stored) ? [stored, remoteJid] : [remoteJid, stored];
      same = (await phoneJidForLid(lid)) === phone;
    }
    if (same) matched.push(row);
  }
  return matched;
}

/**
 * The newest of the named messages: the only one a read may name to Chatwoot. Two
 * rows of one WhatsApp message (a stored duplicate) count as the earlier Chatwoot one.
 */
export function newestOwnerReadRow<Row extends OwnerReadRow>(rows: Row[]): Row | null {
  let newest: Row | null = null;
  for (const row of rows) {
    const later = newest && row.messageTimestamp - newest.messageTimestamp;
    const chatwootOrder = (row.chatwootMessageId ?? 0) - (newest?.chatwootMessageId ?? 0);
    const sameMessage = newest?.key.id === row.key.id;
    const preferred = sameMessage && row.chatwootMessageId && newest.chatwootMessageId ? -chatwootOrder : chatwootOrder;
    if (!newest || later > 0 || (later === 0 && preferred > 0)) newest = row;
  }
  return newest;
}

export function buildWhatsAppReadCursor(params: {
  instanceId: string;
  remoteJid: string;
  readTimestamp: number;
  chatwootMessageId: number;
}): string {
  return `wa-read:${params.instanceId}:${params.remoteJid}:${params.readTimestamp}:${params.chatwootMessageId}`;
}

export function buildExternalReadRequest(params: {
  baseUrl: string;
  accountId: number | string;
  conversationId: number;
  messageId: number;
  sourceCursor: string;
  token: string;
}): ExternalReadRequest {
  const baseUrl = params.baseUrl.replace(/\/+$/, '');

  return {
    url: `${baseUrl}/api/v1/accounts/${params.accountId}/conversations/${params.conversationId}/external_read`,
    headers: { [CHATWOOT_READ_STATE_HEADER]: params.token },
    data: {
      message_id: params.messageId,
      source: 'whatsapp',
      source_cursor: params.sourceCursor,
    },
  };
}
