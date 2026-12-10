import { EventEmitter } from 'events';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Fake WhatsApp socket shared with the mocked `makeWASocket` below.
const socketRef = vi.hoisted(() => ({ current: null as any }));
const emitMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('baileys', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, default: () => socketRef.current };
});

vi.mock('@api/server.module', () => ({
  waMonitor: {},
  chatbotController: { emit: vi.fn(async () => undefined) },
  eventManager: { emit: emitMock },
}));

vi.mock('@utils/fetchLatestWaWebVersion', () => ({
  fetchLatestWaWebVersion: vi.fn(async () => ({ version: [2, 3000, 1], isLatest: true })),
}));

vi.mock('@utils/use-multi-file-auth-state-prisma', () => ({
  default: vi.fn(async () => ({
    state: { creds: {}, keys: { get: async () => ({}), set: async () => undefined } },
    saveCreds: vi.fn(async () => undefined),
    removeCreds: vi.fn(async () => undefined),
  })),
}));

function fakeSocket() {
  const ws: any = new EventEmitter();
  ws.close = vi.fn();
  const processors: Array<(events: any) => any> = [];
  const socket: any = {
    ws,
    user: { id: '5511000000000:1@s.whatsapp.net', lid: '1@lid' },
    ev: {
      process: (cb: (events: any) => any) => processors.push(cb),
      emit: vi.fn(),
    },
    sendMessage: vi.fn(async (jid: string, content: any) => ({
      key: { id: 'SENT1', remoteJid: jid, fromMe: true },
      message: content.text ? { conversation: content.text } : {},
      messageTimestamp: 1700000000,
      status: 1,
    })),
    onWhatsApp: vi.fn(async (...jids: string[]) => jids.map((jid) => ({ exists: true, jid }))),
    presenceSubscribe: vi.fn(async () => undefined),
    sendPresenceUpdate: vi.fn(async () => undefined),
    readMessages: vi.fn(async () => undefined),
    requestPairingCode: vi.fn(async () => 'PAIR1234'),
    logout: vi.fn(async () => undefined),
    end: vi.fn(),
    signalRepository: { lidMapping: { getPNForLID: vi.fn() } },
    // Feeds a batch of Baileys events to the handler the service registered via ev.process.
    emitEvents: async (events: Record<string, unknown>) => {
      for (const cb of processors) await cb(events);
    },
  };
  return socket;
}

describe('BaileysStartupService contract', () => {
  let BaileysStartupService: any;
  let ConfigService: any;
  let service: any;
  let socket: any;
  const prismaRef: { current: any } = { current: null };

  beforeAll(async () => {
    process.env.DATABASE_SAVE_DATA_INSTANCE = 'true';
    process.env.DATABASE_SAVE_DATA_NEW_MESSAGE = 'true';
    ({ BaileysStartupService } = await import('@api/integrations/channel/whatsapp/whatsapp.baileys.service'));
    ({ ConfigService } = await import('@config/env.config'));
  });

  beforeEach(async () => {
    emitMock.mockClear();
    socket = fakeSocket();
    socketRef.current = socket;

    // Any model the service touches answers with an empty result; only the writes the
    // assertions care about are spied on explicitly.
    const delegate = (overrides: Record<string, unknown> = {}) =>
      new Proxy(overrides, {
        get: (target, prop: string) =>
          prop in target
            ? target[prop]
            : vi.fn(async (args?: any) => {
                if (prop === 'create') return { id: 'row-1', ...args?.data };
                if (prop === 'findMany') return [];
                if (prop === 'count') return 0;
                return null;
              }),
      });
    const models = new Map<string, any>();
    const prisma: any = new Proxy(
      {},
      {
        get: (_t, model: string) => {
          if (model === '$queryRaw' || model === '$executeRaw') return vi.fn(async () => []);
          if (!models.has(model)) {
            models.set(
              model,
              delegate(
                model === 'instance'
                  ? { update: vi.fn(async () => ({})) }
                  : model === 'message'
                    ? {
                        create: vi.fn(async ({ data }: any) => ({ id: 'row-1', ...data })),
                        findMany: vi.fn(async () => []),
                      }
                    : {},
              ),
            );
          }
          return models.get(model);
        },
      },
    );
    const cache = { get: vi.fn(async () => undefined), set: vi.fn(async () => undefined) };

    prismaRef.current = prisma;
    service = new BaileysStartupService(
      new ConfigService(),
      new EventEmitter2Stub(),
      prisma,
      cache as any,
      cache as any,
      cache as any,
      {} as any,
    );
    service.setInstance({ instanceName: 'contract-inst', instanceId: 'inst-id-1', integration: 'WHATSAPP-BAILEYS' });
    await service.connectToWhatsapp();
  });

  it('boots a client through the mocked socket factory', () => {
    expect(service.client).toBe(socket);
  });

  it('emits a QR code, stores it on the instance and marks it connecting', async () => {
    await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });

    await vi.waitFor(() =>
      expect(emitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          instanceName: 'contract-inst',
          event: 'qrcode.updated',
          data: expect.objectContaining({
            qrcode: expect.objectContaining({ code: 'QR-1', base64: expect.stringMatching(/^data:image\/png;base64,/) }),
          }),
        }),
      ),
    );
    expect(service.instance.qrcode.count).toBe(1);
    expect(prismaRef.current.instance.update).toHaveBeenCalledWith({
      where: { id: 'inst-id-1' },
      data: { connectionStatus: 'connecting' },
    });
  });

  it('reports the open state with the logged-in JID once the socket is connected', async () => {
    await socket.emitEvents({ 'connection.update': { connection: 'open' } });

    await vi.waitFor(() => expect(service.connectionStatus.state).toBe('open'));
    expect(service.instance.wuid).toBe('5511000000000@s.whatsapp.net');
    expect(emitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'connection.update',
        data: expect.objectContaining({ instance: 'contract-inst', state: 'open' }),
      }),
    );
  });

  it('does not reconnect after a loggedOut close (401) and reports the instance as closed', async () => {
    await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
    await vi.waitFor(() => expect(service.instance.qrcode.count).toBe(1));

    const reconnect = vi.spyOn(service, 'connectToWhatsapp');
    await socket.emitEvents({
      'connection.update': { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } },
    });

    await vi.waitFor(() =>
      expect(emitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'status.instance',
          data: expect.objectContaining({ instance: 'contract-inst', status: 'closed', disconnectionReasonCode: 401 }),
        }),
      ),
    );
    expect(prismaRef.current.instance.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ connectionStatus: 'close', disconnectionReasonCode: 401 }) }),
    );
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('emits an incoming text message with its conversation text and pushName', async () => {
    const key = { id: 'IN-1', remoteJid: '5511999999999@s.whatsapp.net', fromMe: false };
    await socket.emitEvents({
      'messages.upsert': {
        type: 'notify',
        messages: [{ key, pushName: 'Maria', message: { conversation: 'oi' }, messageTimestamp: 1700000000 }],
      },
    });
    await service.eventProcessingQueue;

    expect(emitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        instanceName: 'contract-inst',
        event: 'messages.upsert',
        data: expect.objectContaining({
          key: expect.objectContaining({ id: 'IN-1', remoteJid: '5511999999999@s.whatsapp.net', fromMe: false }),
          pushName: 'Maria',
          messageType: 'conversation',
          message: expect.objectContaining({ conversation: 'oi' }),
        }),
      }),
    );
    expect(prismaRef.current.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ instanceId: 'inst-id-1' }) }),
    );
  });

  // Known bug: prepareMessage() flattens extendedTextMessage into `conversation` and deletes it,
  // so the reply's contextInfo (quotedMessage) never reaches the payload. it.fails keeps the
  // gap visible without failing CI; it must become a plain `it` when the payload is fixed.
  it.fails('keeps the quoted message of a reply in the emitted payload', async () => {
    const key = { id: 'IN-2', remoteJid: '5511999999999@s.whatsapp.net', fromMe: false };
    await socket.emitEvents({
      'messages.upsert': {
        type: 'notify',
        messages: [
          {
            key,
            pushName: 'Maria',
            messageTimestamp: 1700000001,
            message: {
              extendedTextMessage: {
                text: 'resposta',
                contextInfo: {
                  stanzaId: 'ORIG-1',
                  participant: '5511888888888@s.whatsapp.net',
                  quotedMessage: { conversation: 'pergunta original' },
                },
              },
            },
          },
        ],
      },
    });
    await service.eventProcessingQueue;

    expect(emitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'messages.upsert',
        data: expect.objectContaining({
          messageType: 'conversation',
          message: expect.objectContaining({ conversation: 'resposta' }),
          contextInfo: expect.objectContaining({
            quotedMessage: expect.objectContaining({ conversation: 'pergunta original' }),
          }),
        }),
      }),
    );
  });

  it('sends a text to the normalized JID and returns the sent message', async () => {
    const result = await service.textMessage({ number: '5511999999999', text: 'olá' });

    expect(socket.onWhatsApp).toHaveBeenCalledWith('5511999999999@s.whatsapp.net');
    expect(socket.sendMessage).toHaveBeenCalledWith(
      '5511999999999@s.whatsapp.net',
      expect.objectContaining({ text: 'olá' }),
      expect.anything(),
    );
    expect(result).toEqual(expect.objectContaining({ key: expect.objectContaining({ id: 'SENT1' }) }));
  });
});

class EventEmitter2Stub {
  emit() {
    return true;
  }
}
