import { EventEmitter } from 'events';
import http from 'http';
import { inspect } from 'util';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Fake WhatsApp socket shared with the mocked `makeWASocket` below.
const socketRef = vi.hoisted(() => ({ current: null as any, config: null as any }));
const emitMock = vi.hoisted(() => vi.fn(async () => undefined));
const downloadMock = vi.hoisted(() => vi.fn(async () => Buffer.from('media-bytes')));

vi.mock('baileys', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    default: (config: any) => {
      socketRef.config = config;
      return socketRef.current;
    },
    downloadMediaMessage: downloadMock,
  };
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
    rejectCall: vi.fn(async () => undefined),
    groupMetadata: vi.fn(async (id: string) => ({ id, subject: 'Grupo', participants: [] })),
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
  let configService: any;
  let service: any;
  let socket: any;
  const prismaRef: { current: any } = { current: null };
  const queryRawRef: { current: any } = { current: null };

  beforeAll(async () => {
    process.env.DATABASE_SAVE_DATA_INSTANCE = 'true';
    process.env.DATABASE_SAVE_DATA_NEW_MESSAGE = 'true';
    ({ BaileysStartupService } = await import('@api/integrations/channel/whatsapp/whatsapp.baileys.service'));
    ({ ConfigService, configService } = await import('@config/env.config'));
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
    queryRawRef.current = vi.fn(async () => []);
    const models = new Map<string, any>();
    const prisma: any = new Proxy(
      {},
      {
        get: (_t, model: string) => {
          if (model === '$transaction') return (writes: Promise<unknown>[]) => Promise.all(writes);
          if (model === '$queryRaw') return queryRawRef.current;
          if (model === '$executeRaw') return vi.fn(async () => []);
          if (!models.has(model)) {
            models.set(
              model,
              delegate(
                model === 'instance'
                  ? { update: vi.fn(async () => ({})), findUnique: vi.fn(async () => null) }
                  : model === 'message'
                    ? {
                        create: vi.fn(async ({ data }: any) => ({ id: 'row-1', ...data })),
                        findMany: vi.fn(async () => []),
                        update: vi.fn(async ({ data }: any) => data),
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
            qrcode: expect.objectContaining({
              code: 'QR-1',
              base64: expect.stringMatching(/^data:image\/png;base64,/),
            }),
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

  it('numbers each QR code in the qrcode.updated event', async () => {
    await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
    await socket.emitEvents({ 'connection.update': { qr: 'QR-2' } });

    await vi.waitFor(() =>
      expect(emitMock.mock.calls.map(([arg]: any) => arg).filter((arg) => arg.event === 'qrcode.updated')).toHaveLength(
        2,
      ),
    );
    const counts = emitMock.mock.calls
      .map(([arg]: any) => arg)
      .filter((arg) => arg.event === 'qrcode.updated')
      .map((arg) => arg.data.qrcode.count);
    expect(counts).toEqual([1, 2]);
  });

  it('stores the instance as connecting while the socket connects without a QR code', async () => {
    prismaRef.current.instance.update.mockClear();

    await socket.emitEvents({ 'connection.update': { connection: 'connecting' } });

    await vi.waitFor(() =>
      expect(prismaRef.current.instance.update).toHaveBeenCalledWith({
        where: { id: 'inst-id-1' },
        data: { connectionStatus: 'connecting' },
      }),
    );
  });

  it('stores the open state again after the status was changed outside this socket', async () => {
    await socket.emitEvents({ 'connection.update': { connection: 'open' } });
    await vi.waitFor(() =>
      expect(prismaRef.current.instance.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ connectionStatus: 'open' }) }),
      ),
    );

    // Another path (logout cleanup, instance cleanup) wrote the status straight to the database.
    prismaRef.current.instance.findUnique.mockResolvedValue({ connectionStatus: 'close' });
    prismaRef.current.instance.update.mockClear();

    await socket.emitEvents({ 'connection.update': { connection: 'open' } });
    await vi.waitFor(() =>
      expect(prismaRef.current.instance.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ connectionStatus: 'open' }) }),
      ),
    );
  });

  it('closes the previous socket when it connects again', async () => {
    const previous = socket;
    socket = fakeSocket();
    socketRef.current = socket;

    await service.connectToWhatsapp();

    expect(previous.end).toHaveBeenCalled();
    expect(previous.ws.close).toHaveBeenCalled();
    expect(service.client).toBe(socket);
  });

  it('ignores connection updates from a socket that was already replaced', async () => {
    const replaced = socket;
    socket = fakeSocket();
    socketRef.current = socket;
    await service.connectToWhatsapp();
    prismaRef.current.instance.update.mockClear();

    await replaced.emitEvents({ 'connection.update': { connection: 'open' } });
    await service.eventProcessingQueue;
    await new Promise((resolve) => setImmediate(resolve));

    expect(service.connectionStatus.state).not.toBe('open');
    expect(prismaRef.current.instance.update).not.toHaveBeenCalled();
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
      expect.objectContaining({
        data: expect.objectContaining({ connectionStatus: 'close', disconnectionReasonCode: 401 }),
      }),
    );
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('still emits the QR code when WhatsApp refuses the pairing code', async () => {
    service.phoneNumber = '5511999999999';
    socket.requestPairingCode = vi.fn(async () => {
      throw Object.assign(new Error('rate-overlimit'), { data: { code: 429 } });
    });

    await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });

    await vi.waitFor(
      () =>
        expect(emitMock).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'qrcode.updated',
            data: expect.objectContaining({ qrcode: expect.objectContaining({ code: 'QR-1', pairingCode: null }) }),
          }),
        ),
      { timeout: 3000 },
    );
    expect(socket.requestPairingCode).toHaveBeenCalledWith('5511999999999');
  });

  describe('pairing code', () => {
    const qrEvent = (code: string) =>
      vi.waitFor(
        () => {
          const call = emitMock.mock.calls.find(
            ([e]: any[]) => e?.event === 'qrcode.updated' && e?.data?.qrcode?.code === code,
          ) as any[] | undefined;
          expect(call).toBeDefined();
          return call[0].data.qrcode;
        },
        { timeout: 3000 },
      );

    beforeEach(() => {
      service.phoneNumber = '5511999999999';
    });

    it('keeps the same pairing code while the QR codes rotate on the same socket', async () => {
      socket.requestPairingCode = vi.fn().mockResolvedValueOnce('PAIR1111').mockResolvedValue('PAIR2222');

      await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
      expect((await qrEvent('QR-1')).pairingCode).toBe('PAIR1111');
      await socket.emitEvents({ 'connection.update': { qr: 'QR-2' } });

      expect((await qrEvent('QR-2')).pairingCode).toBe('PAIR1111');
      expect(service.qrCode.pairingCode).toBe('PAIR1111');
      expect(socket.requestPairingCode).toHaveBeenCalledTimes(1);
    });

    it('does not ask again after WhatsApp refuses the code, and says why', async () => {
      socket.requestPairingCode = vi.fn(async () => {
        throw Object.assign(new Error('rate-overlimit'), { data: 429 });
      });

      await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
      await qrEvent('QR-1');
      await socket.emitEvents({ 'connection.update': { qr: 'QR-2' } });

      expect(await qrEvent('QR-2')).toEqual(
        expect.objectContaining({ pairingCode: null, pairingCodeError: 'rate-overlimit' }),
      );
      expect(service.qrCode.pairingCodeError).toBe('rate-overlimit');
      expect(socket.requestPairingCode).toHaveBeenCalledTimes(1);
    });

    it('does not carry a refused code into a new socket', async () => {
      socket.requestPairingCode = vi.fn(async () => {
        throw new Error('rate-overlimit');
      });
      await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
      await qrEvent('QR-1');
      socket = fakeSocket();
      socketRef.current = socket;

      await service.connectToWhatsapp(service.phoneNumber);

      expect(service.qrCode).toEqual(expect.objectContaining({ pairingCode: null, pairingCodeError: undefined }));
    });

    it('asks for a new code on a new socket', async () => {
      await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
      await qrEvent('QR-1');
      socket = fakeSocket();
      socket.requestPairingCode = vi.fn(async () => 'PAIR3333');
      socketRef.current = socket;
      await service.connectToWhatsapp('5511999999999');

      await socket.emitEvents({ 'connection.update': { qr: 'QR-9' } });

      expect((await qrEvent('QR-9')).pairingCode).toBe('PAIR3333');
    });
  });

  describe('reconnection', () => {
    const close = async (statusCode: number) => {
      await socket.emitEvents({
        'connection.update': { connection: 'close', lastDisconnect: { error: { output: { statusCode } } } },
      });
      await service.eventProcessingQueue;
      // connectionUpdate runs unawaited inside the queue; setImmediate is not faked.
      await new Promise((resolve) => setImmediate(resolve));
    };

    beforeEach(async () => {
      await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
      await vi.waitFor(() => expect(service.instance.qrcode.count).toBe(1));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const pair = () => {
      service.instance.authState.state.creds.me = { id: socket.user.id };
    };

    it('reconnects a paired session after a dropped connection (408), backing off on the next attempt', async () => {
      pair();
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      await close(408);
      vi.advanceTimersByTime(2_999);
      expect(reconnect).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(reconnect).toHaveBeenCalledTimes(1);

      await close(408);
      vi.advanceTimersByTime(5_999);
      expect(reconnect).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(reconnect).toHaveBeenCalledTimes(2);
    });

    it('restarts on a new socket without a second reconnect from the closed one', async () => {
      pair();
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      await service.restartConnection();
      expect(reconnect).toHaveBeenCalledTimes(1);

      // The closed socket reports its own close with the error it was ended with.
      const [restartError] = socket.end.mock.calls.at(-1);
      await socket.emitEvents({
        'connection.update': { connection: 'close', lastDisconnect: { error: restartError } },
      });
      await service.eventProcessingQueue;
      await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(60_000);

      expect(reconnect).toHaveBeenCalledTimes(1);
    });

    it('stores the instance as closed while it waits to reconnect', async () => {
      pair();
      vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);
      prismaRef.current.instance.update.mockClear();

      await close(408);
      await vi.waitFor(() =>
        expect(prismaRef.current.instance.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ connectionStatus: 'close' }) }),
        ),
      );
    });

    it('stops reconnecting after the configured number of attempts and says so', async () => {
      pair();
      const { ReconnectCircuit } = await import('@api/integrations/channel/whatsapp/baileys-reconnect');
      service.reconnectCircuit = new ReconnectCircuit({
        MAX_ATTEMPTS: 2,
        CIRCUIT_MAX_DROPS: 0,
        CIRCUIT_WINDOW_MS: 1_800_000,
        STABLE_MS: 120_000,
      });
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      await close(428);
      vi.advanceTimersByTime(3_000);
      await close(428);
      vi.advanceTimersByTime(6_000);
      expect(reconnect).toHaveBeenCalledTimes(2);

      await close(428);
      vi.advanceTimersByTime(60_000);
      expect(reconnect).toHaveBeenCalledTimes(2);
      expect(emitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'connection.update',
          data: expect.objectContaining({ state: 'close', reconnectStopped: 'attemptLimit' }),
        }),
      );
    });

    it('stays closed on 408 before pairing, when the QR codes ran out', async () => {
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      await close(408);
      vi.advanceTimersByTime(60_000);

      expect(reconnect).not.toHaveBeenCalled();
      expect(emitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'status.instance',
          data: expect.objectContaining({ status: 'closed', disconnectionReasonCode: 408 }),
        }),
      );
    });

    it('drops a pending reconnect when the session is ended while waiting', async () => {
      pair();
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      await close(408);
      service.endSession = true;
      vi.advanceTimersByTime(60_000);

      expect(reconnect).not.toHaveBeenCalled();
    });

    it('drops a pending reconnect when the instance connects again before it fires', async () => {
      pair();
      await close(408);
      await service.connectToWhatsapp();

      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);
      vi.advanceTimersByTime(60_000);

      expect(reconnect).not.toHaveBeenCalled();
    });

    it('does not reconnect when another client replaced the session (440)', async () => {
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      await close(440);
      vi.advanceTimersByTime(60_000);

      expect(reconnect).not.toHaveBeenCalled();
      expect(emitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'status.instance',
          data: expect.objectContaining({ status: 'closed', disconnectionReasonCode: 440 }),
        }),
      );
    });

    it('reconnects on the logout that follows a 515 restart', async () => {
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      socket.ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } });
      await close(401);
      vi.advanceTimersByTime(3_000);

      expect(reconnect).toHaveBeenCalledTimes(1);
    });

    it('does not reconnect when the logout comes from a 516 stream error after a 515 restart', async () => {
      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);

      socket.ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } });
      socket.ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '516' } });
      await close(401);
      vi.advanceTimersByTime(60_000);

      expect(reconnect).not.toHaveBeenCalled();
    });
  });

  describe('message lookup for Baileys', () => {
    const secret = Buffer.alloc(32, 7);
    const pollRow = {
      key: { id: 'POLL-1', remoteJid: ['5511988887777', 's.whatsapp.net'].join('@'), fromMe: false },
      message: {
        pollCreationMessage: { name: 'Almoço?', options: [{ optionName: 'sim' }] },
        messageContextInfo: { messageSecret: secret.toString('base64') },
      },
    };

    it('returns undefined when the message is not stored, so Baileys does not resend an empty one', async () => {
      vi.spyOn(service, 'getMessage').mockResolvedValue(undefined);

      expect(await service.getMessageForBaileys({ id: 'GONE', remoteJid: pollRow.key.remoteJid, fromMe: true })).toBe(
        undefined,
      );
    });

    it("returns someone else's poll with its secret as bytes", async () => {
      vi.spyOn(service, 'getMessage').mockResolvedValue(pollRow);

      const message = await service.getMessageForBaileys({ ...pollRow.key });

      expect(message.pollCreationMessage).toEqual(pollRow.message.pollCreationMessage);
      expect(Buffer.isBuffer(message.messageContextInfo.messageSecret)).toBe(true);
      expect(message.messageContextInfo.messageSecret.equals(secret)).toBe(true);
    });

    it('does not answer a key whose fromMe differs from the stored message', async () => {
      vi.spyOn(service, 'getMessage').mockResolvedValue(pollRow);

      expect(await service.getMessageForBaileys({ ...pollRow.key, fromMe: true })).toBe(undefined);
    });

    describe('deleted for everyone', () => {
      const sentRow = {
        id: 'row-sent',
        key: { id: 'DEL-1', remoteJid: ['[PHONE_REDACTED]', 's.whatsapp.net'].join('@'), fromMe: true },
        message: { conversation: 'apagada' },
        status: 'SERVER_ACK',
      };
      const deletionOf = (messageId: string) =>
        vi.fn(async ({ where }: any) =>
          where.messageId === messageId && where.instanceId === 'inst-id-1' && where.status === 'DELETED'
            ? { id: 'update-1' }
            : null,
        );

      it('still answers a retry for a message that was not deleted', async () => {
        vi.spyOn(service, 'getMessage').mockResolvedValue(sentRow);

        expect(await service.getMessageForBaileys({ ...sentRow.key })).toEqual(sentRow.message);
      });

      it.each([
        ['the row status', { status: 'DELETED' }],
        ['the deleted flag on the key', { key: { ...sentRow.key, deleted: true } }],
      ])('does not resend a message marked deleted by %s', async (_label, mark) => {
        vi.spyOn(service, 'getMessage').mockResolvedValue({ ...sentRow, ...mark });

        expect(await service.getMessageForBaileys({ ...sentRow.key })).toBe(undefined);
      });

      it('does not resend a deleted message whose row was overwritten by a later edit', async () => {
        vi.spyOn(service, 'getMessage').mockResolvedValue({ ...sentRow, status: 'EDITED' });
        prismaRef.current.messageUpdate.findFirst = deletionOf(sentRow.id);

        expect(await service.getMessageForBaileys({ ...sentRow.key })).toBe(undefined);
      });

      it('does not resend the message when the deletion cannot be checked', async () => {
        vi.spyOn(service, 'getMessage').mockResolvedValue(sentRow);
        vi.spyOn(service.logger, 'warn').mockImplementation(() => undefined);
        prismaRef.current.messageUpdate.findFirst = vi.fn(async () => {
          throw new Error('db down');
        });

        expect(await service.getMessageForBaileys({ ...sentRow.key })).toBe(undefined);
      });

      it('ignores a deletion recorded for another stored message', async () => {
        vi.spyOn(service, 'getMessage').mockResolvedValue(sentRow);
        prismaRef.current.messageUpdate.findFirst = deletionOf('another-row');

        expect(await service.getMessageForBaileys({ ...sentRow.key })).toEqual(sentRow.message);
      });
    });
  });

  describe('deleteMessage', () => {
    const remoteJid = ['[PHONE_REDACTED]', 's.whatsapp.net'].join('@');
    const ownRow = { id: 'own-row', instanceId: 'inst-id-1', key: { id: 'DEL-2', remoteJid, fromMe: true } };
    const otherRow = { id: 'other-row', instanceId: 'inst-id-2', key: { id: 'DEL-2', remoteJid, fromMe: true } };
    let logicalDelete: boolean;

    beforeEach(() => {
      logicalDelete = configService.get('DATABASE').DELETE_DATA.LOGICAL_MESSAGE_DELETE;
      socket.sendMessage = vi.fn(async () => ({
        key: { id: 'REVOKE-1', remoteJid, fromMe: true },
        message: { protocolMessage: { key: { id: 'DEL-2' } } },
      }));
      prismaRef.current.message.findFirst = vi.fn(async ({ where }: any) =>
        where.instanceId === 'inst-id-1' ? ownRow : otherRow,
      );
      prismaRef.current.message.deleteMany = vi.fn(async () => ({ count: 1 }));
    });

    afterEach(() => {
      configService.get('DATABASE').DELETE_DATA.LOGICAL_MESSAGE_DELETE = logicalDelete;
    });

    it("marks only this instance's copy as deleted", async () => {
      configService.get('DATABASE').DELETE_DATA.LOGICAL_MESSAGE_DELETE = true;

      await service.deleteMessage({ id: 'DEL-2', remoteJid, fromMe: true });

      expect(prismaRef.current.message.update).toHaveBeenCalledTimes(1);
      expect(prismaRef.current.message.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'own-row' }, data: expect.objectContaining({ status: 'DELETED' }) }),
      );
    });

    it("removes only this instance's copy when the delete is physical", async () => {
      configService.get('DATABASE').DELETE_DATA.LOGICAL_MESSAGE_DELETE = false;

      await service.deleteMessage({ id: 'DEL-2', remoteJid, fromMe: true });

      expect(prismaRef.current.message.deleteMany).toHaveBeenCalledWith({ where: { id: 'own-row' } });
    });
  });

  describe('incoming message edit', () => {
    const remoteJid = ['5511', '[EMAIL_REDACTED]'].join('');
    const originalRow = {
      id: 'row-edited',
      key: { id: 'ORIG-1', remoteJid, fromMe: false },
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'antes', mediaKey: 'a2V5' } },
      status: 'DELIVERY_ACK',
    };
    const receiveEdit = async (editedMessage: unknown) => {
      vi.spyOn(service, 'getMessage').mockResolvedValue(originalRow);
      await socket.emitEvents({
        'messages.upsert': {
          type: 'notify',
          messages: [
            {
              key: { id: 'EDIT-1', remoteJid, fromMe: false },
              messageTimestamp: 1700000090,
              message: {
                protocolMessage: { type: 14, key: originalRow.key, timestampMs: 1700000100123, editedMessage },
              },
            },
          ],
        },
      });
      await service.eventProcessingQueue;
      return prismaRef.current.message.update.mock.calls.find(([args]: any) => args.where.id === originalRow.id)?.[0];
    };

    const receiveUpdate = async (
      message: unknown,
      messageTimestamp = 1700000100,
      extra = {},
      key = originalRow.key,
    ) => {
      await socket.emitEvents({
        'messages.update': [
          { key: { ...key }, update: { message: { editedMessage: { message } }, messageTimestamp, ...extra } },
        ],
      });
      await service.eventProcessingQueue;
    };
    const events = (name: string) => emitMock.mock.calls.map(([arg]: any) => arg).filter((arg) => arg.event === name);

    it('applies an edit from messages.update and keeps the original context for later edits', async () => {
      service.configService.get('DATABASE').SAVE_DATA.MESSAGE_UPDATE = true;
      const messageContextInfo = { messageSecret: 'dGVzdA==' };
      queryRawRef.current.mockResolvedValue([
        { ...originalRow, message: { ...originalRow.message, messageContextInfo } },
      ]);
      const prisma = prismaRef.current;
      prisma.messageUpdate.create = vi.fn();
      const content = { conversation: 'depois' };
      await receiveUpdate(content);

      expect(prisma.message.update).toHaveBeenCalledWith({
        where: { id: originalRow.id },
        data: { message: { ...content, messageContextInfo }, status: 'EDITED', messageTimestamp: 1700000100 },
      });
      expect(prisma.messageUpdate.create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({ keyId: originalRow.key.id, status: 'EDITED' }),
      });
      expect(events('messages.update').map((event) => event.data.status)).toEqual(['EDITED']);
      expect(events('messages.edited')[0].data).toMatchObject({ key: originalRow.key, editedMessage: content });
      expect(content).not.toHaveProperty('messageContextInfo');

      await receiveUpdate(content);
      expect(events('messages.update')).toHaveLength(1);
      expect(events('messages.edited')).toHaveLength(1);

      queryRawRef.current.mockResolvedValue([{ ...originalRow, ...prisma.message.update.mock.calls[0][0].data }]);
      await receiveUpdate({ conversation: 'outra' });
      expect(prisma.message.update.mock.calls[1][0].data.message).toEqual({
        conversation: 'outra',
        messageContextInfo,
      });
      expect(prisma.message.update).toHaveBeenCalledTimes(2);
    });

    it('updates the message without recording history when update saving is off', async () => {
      service.configService.get('DATABASE').SAVE_DATA.MESSAGE_UPDATE = false;
      queryRawRef.current.mockResolvedValue([originalRow]);
      prismaRef.current.messageUpdate.create = vi.fn();
      await receiveUpdate({ conversation: 'new' });
      expect(prismaRef.current.message.update).toHaveBeenCalledOnce();
      expect(prismaRef.current.messageUpdate.create).not.toHaveBeenCalled();
    });

    it('handles receipts buffered with a new or repeated edit', async () => {
      queryRawRef.current.mockResolvedValue([originalRow]);
      const content = { conversation: 'new' };
      await receiveUpdate(content, 1700000100, { status: 3 });
      await receiveUpdate(content, 1700000100, { status: 4 });
      expect(events('messages.edited')).toHaveLength(1);
      const updates = events('messages.update').map((event) => event.data);
      expect(updates.map((data) => data.status)).toEqual(['EDITED', 'DELIVERY_ACK', 'READ']);
      expect(updates.filter((data) => data.message)).toHaveLength(1);
    });

    it('keeps a buffered poll update without synthesizing an acknowledgement', async () => {
      queryRawRef.current.mockResolvedValue([originalRow]);
      await receiveUpdate({ conversation: 'new' }, 1700000100, { pollUpdates: [] });
      const updates = events('messages.update').map((event) => event.data);
      expect(updates.some((data) => data.pollUpdates)).toBe(true);
      expect(updates.some((data) => data.status === 'SERVER_ACK')).toBe(false);
    });

    it('ignores an older edit of an already edited row', async () => {
      queryRawRef.current.mockResolvedValue([{ ...originalRow, status: 'EDITED', messageTimestamp: 1700000200 }]);
      await receiveUpdate({ conversation: 'stale' });
      expect(prismaRef.current.message.update).not.toHaveBeenCalled();
      expect(events('messages.edited')).toHaveLength(0);
    });

    it('selects the matching chat and uses its stored phone JID for an incoming LID', async () => {
      const lid = '123@lid';
      const other = { ...originalRow, id: 'other', key: { ...originalRow.key, remoteJid: 'other@s.whatsapp.net' } };
      queryRawRef.current.mockResolvedValue([
        other,
        { ...originalRow, key: { ...originalRow.key, remoteJidAlt: lid } },
      ]);
      await receiveUpdate({ conversation: 'new' }, 1700000100, {}, { ...originalRow.key, remoteJid: lid });
      expect(prismaRef.current.message.update.mock.calls[0][0].where.id).toBe(originalRow.id);
      expect(events('messages.edited')[0].data.key.remoteJid).toBe(remoteJid);
      expect(events('messages.update')[0].data.remoteJid).toBe(remoteJid);
      await receiveUpdate({ conversation: 'new' }, 1700000100, {}, other.key);
      expect(prismaRef.current.message.update.mock.calls[1][0].where.id).toBe('other');
    });

    it('retries a rejected update webhook without repeating the edit', async () => {
      emitMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('delivery failed'));
      await receiveUpdate({ conversation: 'new' });
      await receiveUpdate({ conversation: 'new' });
      expect(events('messages.edited')).toHaveLength(1);
      expect(events('messages.update')).toHaveLength(2);
    });

    it.each(['update', 'upsert'])('handles a plaintext edit once with %s first', async (first) => {
      service.configService.get('CHATWOOT').ENABLED = true;
      service.localChatwoot.enabled = true;
      service.chatwootService.eventWhatsapp = vi.fn();
      queryRawRef.current.mockResolvedValue([originalRow]);
      const content = { conversation: 'depois' };
      if (first === 'update') await receiveUpdate(content);
      await receiveEdit(content);
      if (first === 'upsert') await receiveUpdate(content);

      expect(prismaRef.current.message.update).toHaveBeenCalledTimes(1);
      expect(events('messages.edited')).toHaveLength(1);
      expect(events('messages.update').map((event) => event.data.status)).toEqual(['EDITED']);
      expect(service.chatwootService.eventWhatsapp).toHaveBeenCalledExactlyOnceWith(
        'messages.edit',
        expect.anything(),
        expect.objectContaining({ key: originalRow.key, editedMessage: content }),
      );
    });

    it('emits edits without a stored row', async () => {
      await receiveUpdate({ conversation: 'depois' });
      expect(events('messages.edited')).toHaveLength(1);
      expect(prismaRef.current.message.update).not.toHaveBeenCalled();
    });

    it('emits the edit without querying for a row when message saving is off', async () => {
      const save = service.configService.get('DATABASE').SAVE_DATA;
      save.NEW_MESSAGE = save.HISTORIC = false;
      const lookup = vi.spyOn(service, 'getMessage');
      await receiveUpdate({ conversation: 'depois' });
      expect(events('messages.edited')).toHaveLength(1);
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each([{ eventMessage: { name: 'meeting' } }, { pollCreationMessage: { name: 'lunch' } }])(
      'keeps the edited content for %o',
      async (content) => {
        queryRawRef.current.mockResolvedValue([originalRow]);
        await receiveUpdate(content);
        expect(prismaRef.current.message.update.mock.calls[0][0].data.message).toEqual(content);
      },
    );

    it('keeps stored content on a metadata-only update', async () => {
      queryRawRef.current.mockResolvedValue([originalRow]);
      await receiveUpdate({ messageContextInfo: {} });
      expect(prismaRef.current.message.update.mock.calls[0][0].data).not.toHaveProperty('message');
    });

    it.each([
      ['no payload', null],
      ['a payload with only metadata', { messageContextInfo: {} }],
    ])('keeps the original content when the edit arrives with %s', async (_label, editedMessage) => {
      const update = await receiveEdit(editedMessage);

      expect(update.data).not.toHaveProperty('message');
      expect(update.data).toEqual({ messageTimestamp: 1700000100, status: 'EDITED' });
    });

    it('stores the new content when the edit carries it', async () => {
      const update = await receiveEdit({ conversation: 'depois' });

      expect(update.data).toEqual({
        message: { conversation: 'depois' },
        messageTimestamp: 1700000100,
        status: 'EDITED',
      });
    });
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

  it('sends the base64 of an image received in a chat with disappearing messages', async () => {
    service.localWebhook.enabled = true;
    service.localWebhook.webhookBase64 = true;
    const key = { id: 'IN-EPH', remoteJid: ['5511', '900000002@s.whatsapp.net'].join(''), fromMe: false };
    await socket.emitEvents({
      'messages.upsert': {
        type: 'notify',
        messages: [
          {
            key,
            pushName: 'Maria',
            messageTimestamp: 1700000002,
            message: { ephemeralMessage: { message: { imageMessage: { mimetype: 'image/jpeg', caption: 'foto' } } } },
          },
        ],
      },
    });
    await service.eventProcessingQueue;

    expect(emitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'messages.upsert',
        data: expect.objectContaining({
          messageType: 'imageMessage',
          message: expect.objectContaining({ base64: Buffer.from('media-bytes').toString('base64') }),
        }),
      }),
    );
  });

  describe('logout', () => {
    const open = async () => {
      await socket.emitEvents({ 'connection.update': { connection: 'open' } });
      await vi.waitFor(() => expect(service.connectionStatus.state).toBe('open'));
    };

    // WhatsApp's answer to remove-companion-device, held until the test releases it.
    const pendingRemoval = (target: any) => {
      let confirm!: () => void;
      target.query = vi.fn(
        () => new Promise((resolve) => (confirm = () => resolve({ tag: 'iq', attrs: { type: 'result' } }))),
      );
      return () => confirm();
    };

    it('waits for WhatsApp to confirm the removal of the linked device before logging out and closing the socket', async () => {
      await open();
      const confirm = pendingRemoval(socket);

      const loggingOut = service.logoutInstance();
      await vi.waitFor(() => expect(socket.query).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));

      expect(socket.query).toHaveBeenCalledWith(
        {
          tag: 'iq',
          attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'md' },
          content: [{ tag: 'remove-companion-device', attrs: { jid: socket.user.id, reason: 'user_initiated' } }],
        },
        expect.any(Number),
      );
      expect(socket.logout).not.toHaveBeenCalled();
      expect(socket.end).not.toHaveBeenCalled();

      confirm();
      await loggingOut;

      expect(socket.logout).toHaveBeenCalledTimes(1);
      expect(socket.end).toHaveBeenCalled();
    });

    it('logs out the socket it started with, even if another one was created while waiting for WhatsApp', async () => {
      await open();
      const confirm = pendingRemoval(socket);
      const loggedOut = socket;

      const loggingOut = service.logoutInstance();
      await vi.waitFor(() => expect(loggedOut.query).toHaveBeenCalled());
      const next = fakeSocket();
      socketRef.current = next;
      await service.connectToWhatsapp();
      confirm();
      await loggingOut;

      expect(loggedOut.logout).toHaveBeenCalledTimes(1);
      expect(next.logout).not.toHaveBeenCalled();
      expect(next.end).not.toHaveBeenCalled();
    });

    it('still logs out and clears the session when WhatsApp does not answer the removal', async () => {
      await open();
      socket.query = vi.fn(async () => {
        throw new Error('Timed Out');
      });

      await service.logoutInstance();

      expect(socket.logout).toHaveBeenCalledTimes(1);
      expect(socket.end).toHaveBeenCalled();
      expect(service.connectionStatus.state).toBe('close');
      expect(prismaRef.current.instance.update).toHaveBeenLastCalledWith({
        where: { id: 'inst-id-1' },
        data: { connectionStatus: 'close' },
      });
    });

    it('does not ask WhatsApp to remove a device when the connection is not open', async () => {
      socket.query = vi.fn();

      await service.logoutInstance();

      expect(socket.query).not.toHaveBeenCalled();
      expect(socket.logout).toHaveBeenCalledTimes(1);
    });
  });

  describe('connection lifecycle and events', () => {
    const jid = ['5511', '900000003@s.whatsapp.net'].join('');
    const group = ['120363', '000000001@g.us'].join('');
    const settle = async () => {
      await service.eventProcessingQueue;
      await new Promise((resolve) => setImmediate(resolve));
    };
    const emitted = (event: string) =>
      emitMock.mock.calls.map(([arg]: any) => arg).filter((arg) => arg.event === event);

    it('pairs again after a logout: the QR count starts over and the 515 restart reconnects', async () => {
      await socket.emitEvents({ 'connection.update': { qr: 'QR-1' } });
      await vi.waitFor(() => expect(service.instance.qrcode.count).toBe(1));

      await service.logoutInstance();
      socket = fakeSocket();
      socketRef.current = socket;
      await service.connectToWhatsapp();

      await socket.emitEvents({ 'connection.update': { qr: 'QR-2' } });
      await vi.waitFor(() => expect(service.instance.qrcode.code).toBe('QR-2'));
      expect(service.instance.qrcode.count).toBe(1);

      const reconnect = vi.spyOn(service, 'connectToWhatsapp').mockResolvedValue(socket);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        socket.ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } });
        await socket.emitEvents({
          'connection.update': { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } },
        });
        await settle();
        vi.advanceTimersByTime(3_000);
      } finally {
        vi.useRealTimers();
      }
      expect(reconnect).toHaveBeenCalledTimes(1);
    });

    it('waits up to 8 s for WhatsApp to remove the linked device before logging out an open connection', async () => {
      await socket.emitEvents({ 'connection.update': { connection: 'open' } });
      await vi.waitFor(() => expect(service.connectionStatus.state).toBe('open'));
      let confirmRemoval!: () => void;
      socket.query = vi.fn(
        () => new Promise((resolve) => (confirmRemoval = () => resolve({ tag: 'iq', attrs: { type: 'result' } }))),
      );

      const loggingOut = service.logoutInstance();
      await vi.waitFor(() => expect(socket.query).toHaveBeenCalledTimes(1));
      await settle();

      const [request, timeoutMs] = socket.query.mock.calls[0];
      expect(timeoutMs).toBe(8_000);
      expect(request.content).toEqual([
        { tag: 'remove-companion-device', attrs: { jid: socket.user.id, reason: 'user_initiated' } },
      ]);
      expect(socket.logout).not.toHaveBeenCalled();
      expect(socket.end).not.toHaveBeenCalled();

      confirmRemoval();
      await loggingOut;

      expect(socket.logout).toHaveBeenCalledTimes(1);
      expect(socket.end).toHaveBeenCalled();
    });

    it('clears the stored credentials when WhatsApp rejects them (401) before any QR code', async () => {
      const authState = vi.mocked((await import('@utils/use-multi-file-auth-state-prisma')).default);
      const before = authState.mock.results.length;
      await socket.emitEvents({
        'connection.update': { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } },
      });
      await settle();

      const states = await Promise.all(authState.mock.results.slice(before).map((result: any) => result.value));
      expect(states.some((state: any) => state.removeCreds.mock.calls.length > 0)).toBe(true);
    });

    it('gives Baileys an http(s) agent for media uploads through a proxy', async () => {
      prismaRef.current.proxy.findUnique = vi.fn(async () => ({
        enabled: true,
        host: '127.0.0.1',
        port: '3128',
        protocol: 'http',
        username: '',
        password: '',
      }));
      socket = fakeSocket();
      socketRef.current = socket;
      await service.connectToWhatsapp();

      expect(socketRef.config.agent).toBeInstanceOf(http.Agent);
      expect(socketRef.config.fetchAgent).toBeInstanceOf(http.Agent);
    });

    it('emits delivery and read receipts of group messages', async () => {
      await socket.emitEvents({
        'message-receipt.update': [
          {
            key: { id: 'G-1', remoteJid: group, fromMe: true },
            receipt: { userJid: jid, receiptTimestamp: 1700000000 },
          },
          { key: { id: 'G-1', remoteJid: group, fromMe: true }, receipt: { userJid: jid, readTimestamp: 1700000001 } },
        ],
      });
      await settle();

      expect(emitted('messages.update').map((call) => call.data.status)).toEqual(['DELIVERY_ACK', 'READ']);
      expect(emitted('messages.update')[0].data).toEqual(
        expect.objectContaining({ keyId: 'G-1', remoteJid: group, participant: jid }),
      );
    });

    it('stores the error status of an outgoing message and marks it failed in Chatwoot', async () => {
      const stored = { id: 'row-9', key: { id: 'OUT-1', remoteJid: jid, fromMe: true }, chatwootMessageId: 55 };
      queryRawRef.current.mockResolvedValue([stored]);
      service.configService.get('CHATWOOT').ENABLED = true;
      service.localChatwoot.enabled = true;
      service.chatwootService.markMessageAsFailed = vi.fn(async () => undefined);

      await socket.emitEvents({
        'messages.update': [
          { key: { id: 'OUT-1', remoteJid: jid, fromMe: true }, update: { status: 0, messageStubParameters: ['479'] } },
        ],
      });
      await settle();

      expect(prismaRef.current.message.update).toHaveBeenCalledWith({
        where: { id: 'row-9' },
        data: { status: 'ERROR' },
      });
      expect(service.chatwootService.markMessageAsFailed).toHaveBeenCalledWith(
        stored,
        expect.objectContaining({ status: 'ERROR', code: '479', keyId: 'OUT-1', remoteJid: jid }),
      );
      expect(emitted('messages.update').map((call) => call.data.status)).toEqual(['ERROR']);
    });

    describe('a message revoked for everyone', () => {
      const revokedKey = { id: 'REV-1', remoteJid: jid, fromMe: true };

      beforeEach(() => {
        queryRawRef.current.mockResolvedValue([{ id: 'row-7', key: revokedKey }]);
        prismaRef.current.messageUpdate.create = vi.fn(async ({ data }: any) => ({ id: 'update-7', ...data }));
      });

      it('marks the stored row and records the update as deleted', async () => {
        service.configService.get('DATABASE').SAVE_DATA.MESSAGE_UPDATE = true;

        await socket.emitEvents({ 'messages.update': [{ key: { ...revokedKey }, update: { message: null } }] });
        await settle();

        expect(prismaRef.current.message.update).toHaveBeenCalledWith({
          where: { id: 'row-7' },
          data: { status: 'DELETED' },
        });
        expect(prismaRef.current.messageUpdate.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ keyId: 'REV-1', messageId: 'row-7', status: 'DELETED' }),
        });
        expect(emitted('messages.delete')[0].data).toEqual(expect.objectContaining({ id: 'REV-1', status: 'DELETED' }));
      });

      it('marks the stored row even when message updates are not saved', async () => {
        service.configService.get('DATABASE').SAVE_DATA.MESSAGE_UPDATE = false;

        await socket.emitEvents({ 'messages.update': [{ key: { ...revokedKey }, update: { message: null } }] });
        await settle();

        expect(prismaRef.current.message.update).toHaveBeenCalledWith({
          where: { id: 'row-7' },
          data: { status: 'DELETED' },
        });
        expect(prismaRef.current.messageUpdate.create).not.toHaveBeenCalled();
      });

      it('still emits the deletion when the row cannot be marked', async () => {
        prismaRef.current.message.update.mockRejectedValueOnce(new Error('db down'));
        const warn = vi.spyOn(service.logger, 'warn').mockImplementation(() => undefined);

        await socket.emitEvents({ 'messages.update': [{ key: { ...revokedKey }, update: { message: null } }] });
        await settle();

        expect(emitted('messages.delete')).toHaveLength(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('row-7'));
      });
    });

    it('keeps the unread count of chats from the history sync', async () => {
      await socket.emitEvents({
        'messaging-history.set': { chats: [{ id: jid, unreadCount: 3 }], contacts: [], messages: [], isLatest: true },
      });
      await settle();

      expect(emitted('chats.set')[0].data).toEqual([expect.objectContaining({ remoteJid: jid, unreadMessages: 3 })]);
    });

    it('forwards archived, pinned and unread state in chats.update', async () => {
      await socket.emitEvents({ 'chats.update': [{ id: jid, archived: true, pinned: 1700000000, unreadCount: 0 }] });
      await settle();

      expect(emitted('chats.update')[0].data).toEqual([
        expect.objectContaining({ remoteJid: jid, archived: true, pinned: 1700000000, unreadCount: 0 }),
      ]);
    });

    const withGroupCache = () => {
      const get = service.configService.get.bind(service.configService);
      vi.spyOn(service.configService, 'get').mockImplementation((key: string) =>
        key === 'CACHE' ? { ...get(key), LOCAL: { ENABLED: true, TTL: 60 } } : get(key),
      );
    };

    it('caches full group metadata from groups.update without fetching the group again', async () => {
      withGroupCache();
      await socket.emitEvents({
        'groups.update': [{ id: group, subject: 'Grupo', participants: [{ id: jid, admin: null }] }],
      });
      await settle();
      expect(socket.groupMetadata).not.toHaveBeenCalled();

      await socket.emitEvents({ 'groups.update': [{ id: group, subject: 'Novo nome' }] });
      await settle();
      expect(socket.groupMetadata).toHaveBeenCalledWith(group);
    });

    it('does not fetch group metadata on a group update when there is no cache to keep it', async () => {
      await socket.emitEvents({ 'groups.update': [{ id: group, subject: 'Novo nome' }] });
      await settle();

      expect(socket.groupMetadata).not.toHaveBeenCalled();
    });

    it('does not emit receipts of one-to-one messages twice', async () => {
      await socket.emitEvents({
        'message-receipt.update': [
          { key: { id: 'P-1', remoteJid: jid, fromMe: true }, receipt: { userJid: jid, receiptTimestamp: 1700000000 } },
          { key: { id: 'P-1', remoteJid: jid, fromMe: true }, receipt: { userJid: jid, playedTimestamp: 1700000001 } },
        ],
      });
      await settle();

      expect(emitted('messages.update')).toHaveLength(0);
    });

    it('tells webhook consumers when a chat is unpinned', async () => {
      await socket.emitEvents({ 'chats.update': [{ id: jid, pinned: null }] });
      await settle();

      expect(emitted('chats.update')[0].data).toEqual([expect.objectContaining({ remoteJid: jid, pinned: 0 })]);
    });

    it('keeps sending unreadMessages 0 in chats.upsert when WhatsApp sends no count', async () => {
      await socket.emitEvents({ 'chats.upsert': [{ id: jid }] });
      await settle();

      expect(emitted('chats.upsert')[0].data).toEqual([expect.objectContaining({ remoteJid: jid, unreadMessages: 0 })]);
    });

    it('keeps the stored credentials on the logout that follows a 515 restart before any QR code', async () => {
      const authState = vi.mocked((await import('@utils/use-multi-file-auth-state-prisma')).default);
      const before = authState.mock.results.length;
      socket.ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } });
      await socket.emitEvents({
        'connection.update': { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } },
      });
      await settle();

      const states = await Promise.all(authState.mock.results.slice(before).map((result: any) => result.value));
      expect(states.every((state: any) => state.removeCreds.mock.calls.length === 0)).toBe(true);
    });

    it('answers a call from an unmapped LID on the LID and still emits the CALL event', async () => {
      prismaRef.current.setting.findUnique = vi.fn(async () => ({ msgCall: 'Não atendo ligações', rejectCall: false }));
      socket.signalRepository.lidMapping.getPNForLID = vi.fn(async () => {
        throw new Error('no mapping');
      });

      await socket.emitEvents({ call: [{ id: 'CALL-1', from: '123456789@lid', status: 'offer' }] });
      await settle();

      expect(socket.sendMessage).toHaveBeenCalledWith('123456789@lid', { text: 'Não atendo ligações' });
      expect(emitted('call')).toHaveLength(1);
    });
  });

  it('keeps the quoted message of a reply in the emitted payload', async () => {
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
            stanzaId: 'ORIG-1',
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

  describe('logs', () => {
    const secret = 'texto-secreto-123';
    const contact = ['5511', '900000077'].join('');
    const logged = () => {
      const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      return () => spy.mock.calls.map((args) => args.map((arg) => inspect(arg, { depth: 10 })).join(' ')).join('\n');
    };

    afterEach(() => vi.restoreAllMocks());

    it('do not print the text or the sender of a received message', async () => {
      const output = logged();
      await socket.emitEvents({
        'messages.upsert': {
          type: 'notify',
          messages: [
            {
              key: { id: 'LOG-1', remoteJid: `${contact}@s.whatsapp.net`, fromMe: false },
              pushName: 'Maria',
              message: { conversation: secret },
              messageTimestamp: 1700000000,
            },
          ],
        },
      });
      await service.eventProcessingQueue;

      expect(output()).not.toContain(secret);
      expect(output()).not.toContain(contact);
    });

    it('do not print the text or the recipient of a sent message', async () => {
      const output = logged();

      await service.textMessage({ number: contact, text: secret });

      expect(output()).not.toContain(secret);
      expect(output()).not.toContain(contact);
    });
  });
});

class EventEmitter2Stub {
  emit() {
    return true;
  }
}
