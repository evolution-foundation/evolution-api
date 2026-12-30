import { getCollectionsDto } from '@api/dto/business.dto';
import { OfferCallDto } from '@api/dto/call.dto';
import {
  ArchiveChatDto,
  BlockUserDto,
  DeleteMessage,
  getBase64FromMediaMessageDto,
  LastMessage,
  MarkChatUnreadDto,
  MarkMessageAsPlayedDto,
  NumberBusiness,
  OnWhatsAppDto,
  PrivacySettingDto,
  ReadMessageDto,
  SendPresenceDto,
  UpdateContactDto,
  UpdateMessageDto,
  WhatsAppNumberDto,
} from '@api/dto/chat.dto';
import {
  AcceptGroupInvite,
  CreateGroupDto,
  GetParticipant,
  GroupDescriptionDto,
  GroupInvite,
  GroupJid,
  GroupPictureDto,
  GroupSendInvite,
  GroupSubjectDto,
  GroupToggleEphemeralDto,
  GroupUpdateMemberAddModeDto,
  GroupUpdateParticipantDto,
  GroupUpdateSettingDto,
} from '@api/dto/group.dto';
import { InstanceDto, SetPresenceDto } from '@api/dto/instance.dto';
import { HandleLabelDto, LabelDto } from '@api/dto/label.dto';
import {
  Button,
  CarouselCard,
  ContactMessage,
  KeyType,
  MediaMessage,
  Options,
  SendAudioDto,
  SendButtonsDto,
  SendCarouselDto,
  SendContactDto,
  SendEventResponseDto,
  SendListDto,
  SendLocationDto,
  SendMediaDto,
  SendPollDto,
  SendPollVoteDto,
  SendProductDto,
  SendPtvDto,
  SendReactionDto,
  SendStatusDto,
  SendStickerDto,
  SendTextDto,
  StatusMessage,
  TypeButton,
} from '@api/dto/sendMessage.dto';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import * as s3Service from '@api/integrations/storage/s3/libs/minio.server';
import { ProviderFiles } from '@api/provider/sessions';
import { PrismaRepository, Query } from '@api/repository/repository.service';
import { chatbotController, waMonitor } from '@api/server.module';
import { CacheService } from '@api/services/cache.service';
import { ChannelStartupService } from '@api/services/channel.service';
import { Events, MessageSubtype, TypeMediaMessage, wa } from '@api/types/wa.types';
import { CacheEngine } from '@cache/cacheengine';
import {
  AudioConverter,
  Baileys,
  CacheConf,
  Chatwoot,
  ConfigService,
  configService,
  Database,
  Log,
  Openai,
  ProviderSession,
  QrCode,
  S3,
} from '@config/env.config';
import { BadRequestException, InternalServerErrorException, NotFoundException } from '@exceptions';
import ffmpegPath from '@ffmpeg-installer/ffmpeg';
import { Boom } from '@hapi/boom';
import { createId as cuid } from '@paralleldrive/cuid2';
import { Instance, InstanceConnectionStatus, Message, Prisma } from '@prisma/client';
import { createJid } from '@utils/createJid';
import { fetchLatestWaWebVersion } from '@utils/fetchLatestWaWebVersion';
import { jsonPath } from '@utils/jsonPath';
import { makeProxyAgent } from '@utils/makeProxyAgent';
import { normalizeFileName, resolveMentionsEveryOne } from '@utils/normalizeSendMessageOptions';
import { getOnWhatsappCache, saveOnWhatsappCache } from '@utils/onWhatsappCache';
import { publicHttpAgents } from '@utils/outboundAddress';
import { pickProxyUrl } from '@utils/proxyList';
import { status } from '@utils/renderStatus';
import { sendTelemetry } from '@utils/sendTelemetry';
import useMultiFileAuthStatePrisma from '@utils/use-multi-file-auth-state-prisma';
import { AuthStateProvider } from '@utils/use-multi-file-auth-state-provider-files';
import { useMultiFileAuthStateRedisDb } from '@utils/use-multi-file-auth-state-redis-db';
import axios from 'axios';
import makeWASocket, {
  AnyMessageContent,
  BinaryNode,
  BufferedEventData,
  BufferJSON,
  CacheStore,
  CatalogCollection,
  Chat,
  ConnectionState,
  Contact,
  decryptPollVote,
  DEFAULT_CONNECTION_CONFIG,
  delay,
  DisconnectReason,
  downloadContentFromMessage,
  downloadMediaMessage,
  generateLinkPreviewIfRequired,
  generateMessageIDV2,
  generateWAMessageFromContent,
  getAggregateVotesInPollMessage,
  getBinaryNodeChild,
  GetCatalogOptions,
  getContentType,
  getDevice,
  getUrlInfo,
  GroupMetadata,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  MessageUpsertType,
  MessageUserReceiptUpdate,
  MiscMessageGenerationOptions,
  ParticipantAction,
  prepareWAMessageMedia,
  Product,
  proto,
  S_WHATSAPP_NET,
  UserFacingSocketConfig,
  WACallEvent,
  WAMediaUpload,
  WAMessage,
  WAMessageKey,
  WAPresence,
  WASocket,
  WAUrlInfo,
} from 'baileys';
import { Label } from 'baileys/lib/Types/Label';
import { LabelAssociation } from 'baileys/lib/Types/LabelAssociation';
import { spawn } from 'child_process';
import { isArray, isBase64, isURL } from 'class-validator';
import { createCipheriv, createHash, createHmac, randomBytes } from 'crypto';
import EventEmitter2 from 'eventemitter2';
import ffmpeg from 'fluent-ffmpeg';
import FormData from 'form-data';
import Long from 'long';
import mimeTypes from 'mime-types';
import NodeCache from 'node-cache';
import cron from 'node-cron';
import { join } from 'path';
import P from 'pino';
import qrcode, { QRCodeToDataURLOptions } from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import sharp from 'sharp';
import { PassThrough, Readable } from 'stream';
import { v4 } from 'uuid';

import { isLogoutStreamError, ReconnectCircuit, reconnectDelayMs } from './baileys-reconnect';
import { BaileysMessageProcessor } from './baileysMessage.processor';
import { shouldPersistConnectionStatus } from './helpers/connectionStatus.helper';
import { buildInteractiveBizNode, buildListBizNode, toNativeFlowButton } from './helpers/interactiveMessage.helper';
import { shouldHandleSocketClose, SocketRestartError } from './helpers/socketRestart.helper';
import { useVoiceCallsBaileys } from './voiceCalls/useVoiceCallsBaileys';

export interface ExtendedIMessageKey extends proto.IMessageKey {
  remoteJidAlt?: string;
  participantAlt?: string;
  server_id?: string;
  isViewOnce?: boolean;
}

export type ChatRaw = {
  remoteJid: string;
  instanceId: string;
  name?: string;
  unreadMessages?: number;
};

type MediaMessagePayload = { message: Record<string, unknown> } & Record<string, unknown>;

const S3_MEDIA_TIMEOUT_MS = 60_000;

const toS3KeySegment = (value: string | null | undefined) =>
  String(value ?? '')
    .replace(/[/\\]/g, '_')
    .replace(/^\.+$/, '_');

class TimeoutError extends Error {}

const withTimeout = <T>(task: Promise<T>, ms: number, label: string): Promise<T> => {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer));
};

const groupMetadataCache = new CacheService(new CacheEngine(configService, 'groups').getEngine());

// Adicione a função getVideoDuration no início do arquivo
async function getVideoDuration(input: Buffer | string | Readable): Promise<number> {
  const MediaInfoFactory = (await import('mediainfo.js')).default;
  const mediainfo = await MediaInfoFactory({ format: 'JSON' });

  let fileSize: number;
  let readChunk: (size: number, offset: number) => Promise<Buffer>;

  if (Buffer.isBuffer(input)) {
    fileSize = input.length;
    readChunk = async (size: number, offset: number): Promise<Buffer> => {
      return input.slice(offset, offset + size);
    };
  } else if (typeof input === 'string') {
    const fs = await import('fs');
    const stat = await fs.promises.stat(input);
    fileSize = stat.size;
    const fd = await fs.promises.open(input, 'r');

    readChunk = async (size: number, offset: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(size);
      await fd.read(buffer, 0, size, offset);
      return buffer;
    };

    try {
      const result = await mediainfo.analyzeData(() => fileSize, readChunk);
      const jsonResult = JSON.parse(result);

      const generalTrack = jsonResult.media.track.find((t: any) => t['@type'] === 'General');
      const duration = generalTrack.Duration;

      return Math.round(parseFloat(duration));
    } finally {
      await fd.close();
    }
  } else if (input instanceof Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of input) {
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    fileSize = data.length;

    readChunk = async (size: number, offset: number): Promise<Buffer> => {
      return data.slice(offset, offset + size);
    };
  } else {
    throw new Error('Tipo de entrada não suportado');
  }

  const result = await mediainfo.analyzeData(() => fileSize, readChunk);
  const jsonResult = JSON.parse(result);

  const generalTrack = jsonResult.media.track.find((t: any) => t['@type'] === 'General');
  const duration = generalTrack.Duration;

  return Math.round(parseFloat(duration));
}

function normalizeListType(listMessage?: proto.Message.IListMessage | null): void {
  if (listMessage?.listType === proto.Message.ListMessage.ListType.PRODUCT_LIST) {
    listMessage.listType = proto.Message.ListMessage.ListType.SINGLE_SELECT;
  }
}

// Disappearing messages arrive wrapped in an `ephemeralMessage` envelope; the content is the inner message.
function unwrapEphemeral(message?: proto.IMessage | null): proto.IMessage | null | undefined {
  return message?.ephemeralMessage?.message ?? message;
}

export class BaileysStartupService extends ChannelStartupService {
  private messageProcessor = new BaileysMessageProcessor();

  constructor(
    public readonly configService: ConfigService,
    public readonly eventEmitter: EventEmitter2,
    public readonly prismaRepository: PrismaRepository,
    public readonly cache: CacheService,
    public readonly chatwootCache: CacheService,
    public readonly baileysCache: CacheService,
    private readonly providerFiles: ProviderFiles,
  ) {
    super(configService, eventEmitter, prismaRepository, chatwootCache);
    this.instance.qrcode = { count: 0 };
    this.messageProcessor.mount({
      onMessageReceive: this.messageHandle['messages.upsert'].bind(this), // Bind the method to the current context
    });

    this.authStateProvider = new AuthStateProvider(this.providerFiles);
  }

  private authStateProvider: AuthStateProvider;
  private readonly msgRetryCounterCache: CacheStore = new NodeCache();
  private readonly userDevicesCache: CacheStore = new NodeCache({ stdTTL: 300000, useClones: false });
  private endSession = false;
  private isDeleting = false; // Flag to prevent reconnection during deletion
  private logBaileys = this.configService.get<Log>('LOG').BAILEYS;
  private eventProcessingQueue: Promise<void> = Promise.resolve();
  private restartPromise?: Promise<WASocket>;
  private labelAssociationSnapshotCollector?: {
    observedLabelState: boolean;
    labelsByChatId: Map<string, Set<string>>;
  };
  private _lastStream515At = 0;
  private reconnectAttempts = 0;
  private reconnectCircuit = new ReconnectCircuit(this.configService.get<Baileys>('BAILEYS').RECONNECT);
  private reconnectTimer: NodeJS.Timeout | undefined;

  // Cumulative history sync counters (reset on new sync or completion)
  private historySyncMessageCount = 0;
  private historySyncChatCount = 0;
  private historySyncContactCount = 0;
  private historySyncLastProgress = -1;

  // Cache TTL constants (in seconds)
  private readonly MESSAGE_CACHE_TTL_SECONDS = 5 * 60; // 5 minutes - avoid duplicate message processing
  private readonly UPDATE_CACHE_TTL_SECONDS = 30 * 60; // 30 minutes - avoid duplicate status updates

  // Reconnect behaviour for the Baileys "stream:error 515" sequence.
  // After WhatsApp emits 515 it usually closes with `loggedOut`; that close is *not* a real logout
  // and we should reconnect. We treat any close arriving within this grace window as 515-driven,
  // unless a later stream error is itself a logout (516 or a <conflict>).
  private static readonly STREAM_515_RECONNECT_GRACE_MS = 30_000;
  // The numeric WhatsApp stream-error code that triggers the grace-period reconnect above.
  private static readonly STREAM_ERROR_CODE_RECONNECT = '515';
  private static readonly REMOVE_DEVICE_TIMEOUT_MS = 8_000;

  public stateConnection: wa.StateConnection = { state: 'close' };

  private connectionEventOrder = 0;
  private connectionStatusWrites: Promise<void> = Promise.resolve();

  public phoneNumber: string;

  private pairingCodeSocket: WASocket | undefined;

  public get connectionStatus() {
    return this.stateConnection;
  }

  public async logoutInstance() {
    // Mark instance as deleting to prevent reconnection attempts.
    this.isDeleting = true;
    this.endSession = true;
    const eventOrder = ++this.connectionEventOrder;

    this.messageProcessor.onDestroy();

    // The socket being logged out: waiting for WhatsApp below must not end up logging out another one.
    const client = this.client;

    if (client) {
      await this.removeLinkedDevice(client);

      try {
        await client.logout('Log out instance: ' + this.instanceName);
      } catch (error) {
        // Downgraded to warn: logout failures here are recoverable — the
        // credential cleanup below still runs and the DB row is forced to 'close'.
        this.logger.warn(
          `logoutInstance: client.logout() failed (${(error as Error)?.message}), proceeding with credential cleanup`,
        );
      }

      // Improved socket cleanup.
      try {
        client.ws?.close();
        client.end(new Error('Instance logout'));
      } catch {
        // ignore — ws may already be closed
      }
    }

    // Force the in-memory connection state to 'close' so any concurrent reader
    // observes the post-logout state immediately, even if the DB update below
    // is delayed.
    this.stateConnection = { state: 'close', statusReason: 401 };

    await this.clearStoredCredentials(eventOrder);
  }

  /**
   * Baileys' logout() sends this request without waiting for the reply and closes the socket, so the phone
   * may keep listing the device. A rejection is expected: WhatsApp may close the connection once it is gone.
   */
  private async removeLinkedDevice(client: WASocket) {
    const jid = client.user?.id;
    if (!jid || this.stateConnection?.state !== 'open') {
      return;
    }

    try {
      await client.query(
        {
          tag: 'iq',
          attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'md' },
          content: [{ tag: 'remove-companion-device', attrs: { jid, reason: 'user_initiated' } }],
        },
        BaileysStartupService.REMOVE_DEVICE_TIMEOUT_MS,
      );
      this.logger.info('logoutInstance: WhatsApp confirmed that the linked device was removed');
    } catch (error) {
      this.logger.warn(
        `logoutInstance: no answer to remove-companion-device (${(error as Error)?.message}); the phone may still list this device`,
      );
    }
  }

  /**
   * Wipe the stored auth credentials and mark the instance as closed.
   *
   * Extracted from logoutInstance() so the loggedOut path in connectionUpdate()
   * can reuse it. Leaving half-valid credentials behind is what makes an
   * instance impossible to pair again: Baileys sees the stored identity and
   * tries to re-authenticate instead of requesting a pairing QR code.
   */
  private async clearStoredCredentials(eventOrder = this.connectionEventOrder) {
    const db = this.configService.get<Database>('DATABASE');
    const cache = this.configService.get<CacheConf>('CACHE');
    const provider = this.configService.get<ProviderSession>('PROVIDER');

    if (provider?.ENABLED) {
      const authState = await this.authStateProvider.authStateProvider(this.instance.id);

      await authState.removeCreds();
    }

    if (cache?.REDIS.ENABLED && cache?.REDIS.SAVE_INSTANCES) {
      const authState = await useMultiFileAuthStateRedisDb(this.instance.id, this.cache);

      await authState.removeCreds();
    }

    if (db.SAVE_DATA.INSTANCE) {
      const authState = await useMultiFileAuthStatePrisma(this.instance.id, this.cache);

      await authState.removeCreds();
    }

    const sessionExists = await this.prismaRepository.session.findFirst({ where: { sessionId: this.instanceId } });
    if (sessionExists) {
      await this.prismaRepository.session.delete({ where: { sessionId: this.instanceId } });
    }

    await this.persistConnectionStatus('close', eventOrder);

    this.instance.qrcode = { count: 0 };
  }

  public async getProfileName() {
    let profileName = this.client.user?.name ?? this.client.user?.verifiedName;
    if (!profileName) {
      const data = await this.prismaRepository.session.findUnique({ where: { sessionId: this.instanceId } });

      if (data) {
        const creds = JSON.parse(JSON.stringify(data.creds), BufferJSON.reviver);
        profileName = creds.me?.name || creds.me?.verifiedName;
      }
    }

    return profileName;
  }

  public async getProfileStatus() {
    const status = await this.client.fetchStatus(this.instance.wuid);

    return status[0]?.status;
  }

  public get profilePictureUrl() {
    return this.instance.profilePictureUrl;
  }

  public get qrCode(): wa.QrCode {
    return {
      pairingCode: this.instance.qrcode?.pairingCode,
      pairingCodeError: this.instance.qrcode?.pairingCodeError,
      code: this.instance.qrcode?.code,
      base64: this.instance.qrcode?.base64,
      count: this.instance.qrcode?.count,
    };
  }

  private persistConnectionStatus(
    next: InstanceConnectionStatus,
    eventOrder: number,
    data?: Omit<Prisma.InstanceUpdateInput, 'connectionStatus'>,
  ) {
    // Serialize in-flight writes so an older update cannot finish after a newer one.
    const write = this.connectionStatusWrites.then(async () => {
      if (eventOrder !== this.connectionEventOrder) return;

      const where = { id: this.instanceId };
      // Read every time: logout and instance cleanup also write the status straight to the database.
      const persisted = (await this.prismaRepository.instance.findUnique({ where, select: { connectionStatus: true } }))
        ?.connectionStatus;

      const statusChanged = shouldPersistConnectionStatus(persisted, next, eventOrder, this.connectionEventOrder);
      if (!statusChanged && (!data || eventOrder !== this.connectionEventOrder)) return;

      await this.prismaRepository.instance.update({
        where,
        data: { ...data, ...(statusChanged ? { connectionStatus: next } : {}) },
      });
    });

    this.connectionStatusWrites = write.catch(() => undefined);
    return write;
  }

  private async connectionUpdate({ qr, connection, lastDisconnect }: Partial<ConnectionState>) {
    // The queued close from the retired socket can arrive after the replacement opens.
    if (connection === 'close' && !shouldHandleSocketClose(lastDisconnect?.error)) {
      return;
    }

    // Enhanced logging for connection updates
    const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
    this.logger.info({
      message: 'Connection update received',
      connection,
      hasQr: !!qr,
      statusCode,
      instanceName: this.instance.name,
      isDeleting: this.isDeleting,
      endSession: this.endSession,
    });

    if (!qr && !connection) return;
    const eventOrder = ++this.connectionEventOrder;

    if (qr) {
      if (this.instance.qrcode.count === this.configService.get<QrCode>('QRCODE').LIMIT) {
        const payload = {
          message: 'QR code limit reached, please login again',
          statusCode: DisconnectReason.badSession,
          count: this.instance.qrcode.count,
        };
        this.sendDataWebhook(Events.QRCODE_UPDATED, payload);

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          this.chatwootService.eventWhatsapp(
            Events.QRCODE_UPDATED,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            payload,
          );
        }

        const profileName = await this.getProfileName();
        if (eventOrder !== this.connectionEventOrder) return;

        this.sendDataWebhook(Events.CONNECTION_UPDATE, {
          instance: this.instance.name,
          state: 'refused',
          statusReason: DisconnectReason.connectionClosed,
          wuid: this.instance.wuid,
          profileName,
          profilePictureUrl: this.instance.profilePictureUrl,
        });

        this.endSession = true;

        return this.eventEmitter.emit('no.connection', this.instance.name);
      }

      const count = ++this.instance.qrcode.count;

      const color = this.configService.get<QrCode>('QRCODE').COLOR;

      const optsQrcode: QRCodeToDataURLOptions = {
        margin: 3,
        scale: 4,
        errorCorrectionLevel: 'H',
        color: { light: '#ffffff', dark: color },
      };

      if (!this.phoneNumber) {
        this.instance.qrcode.pairingCode = null;
        this.instance.qrcode.pairingCodeError = undefined;
      } else if (this.pairingCodeSocket !== this.client) {
        await delay(1000);
        if (eventOrder !== this.connectionEventOrder) return;
        const socket = this.client;
        this.pairingCodeSocket = socket;
        let pairingCodeError: string | undefined;
        // WhatsApp can refuse the code (rate-overlimit, bad-request); the QR code still works.
        const pairingCode = await socket.requestPairingCode(this.phoneNumber).catch((error) => {
          this.logger.error({ message: 'Pairing code request refused', error: error?.message, data: error?.data });
          pairingCodeError = error?.message ?? 'refused';
          return null;
        });
        if (this.client === socket) {
          this.instance.qrcode.pairingCode = pairingCode;
          this.instance.qrcode.pairingCodeError = pairingCodeError;
        }
        if (eventOrder !== this.connectionEventOrder) return;
      }

      qrcode.toDataURL(qr, optsQrcode, (error, base64) => {
        if (error) {
          this.logger.error('Qrcode generate failed:' + error.toString());
          return;
        }

        this.instance.qrcode.base64 = base64;
        this.instance.qrcode.code = qr;

        const payload = {
          qrcode: {
            instance: this.instance.name,
            pairingCode: this.instance.qrcode.pairingCode,
            pairingCodeError: this.instance.qrcode.pairingCodeError,
            code: qr,
            base64,
            count,
          },
        };
        this.sendDataWebhook(Events.QRCODE_UPDATED, payload);

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          this.chatwootService.eventWhatsapp(
            Events.QRCODE_UPDATED,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            payload,
          );
        }
      });

      qrcodeTerminal.generate(qr, { small: true }, (qrcode) =>
        this.logger.log(
          `\n{ instance: ${this.instance.name} pairingCode: ${this.instance.qrcode.pairingCode}, qrcodeCount: ${this.instance.qrcode.count} }\n` +
            qrcode,
        ),
      );

      if (!connection) await this.persistConnectionStatus('connecting', eventOrder);
    }

    if (connection) {
      this.stateConnection = {
        state: connection,
        statusReason: (lastDisconnect?.error as Boom)?.output?.statusCode ?? 200,
      };
    }

    if (connection === 'close') {
      // Check if instance is being deleted or session is ending
      if (this.isDeleting || this.endSession) {
        this.logger.info('Instance is being deleted/ended, skipping reconnection attempt');
        return;
      }

      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;

      // FIX: Do not reconnect if it's the initial connection (waiting for QR code)
      // This prevents infinite loop that blocks QR code generation
      const isInitialConnection = !this.instance.wuid && (this.instance.qrcode?.count ?? 0) === 0;

      const recentStream515 = Date.now() - this._lastStream515At < BaileysStartupService.STREAM_515_RECONNECT_GRACE_MS;

      if (isInitialConnection) {
        // Stored credentials rejected before any QR code: kept, they make Baileys retry them forever instead of
        // asking for a new QR code. A logout right after a 515 restart is not a rejection (see the grace window).
        if (statusCode === DisconnectReason.loggedOut && !recentStream515) {
          this.logger.warn(
            'Stored credentials were rejected (401) before a QR code was issued; clearing them so the next attempt can pair',
          );
          await this.clearStoredCredentials();
        }

        this.logger.info('Initial connection closed, waiting for QR code generation...');
        return;
      }

      const isLoggedIn = !!this.instance.authState?.state?.creds?.me?.id;
      const delayMs = reconnectDelayMs(statusCode, this.reconnectAttempts + 1, recentStream515, isLoggedIn);

      this.logger.info({
        message: 'Connection closed, evaluating reconnection',
        statusCode,
        shouldReconnect: delayMs !== false,
        delayMs,
        instanceName: this.instance.name,
      });

      const stopped = delayMs === false ? undefined : this.reconnectCircuit.allow(this.reconnectAttempts + 1);
      if (stopped && stopped !== 'retry') {
        this.logger.warn({
          message: 'Not reconnecting: automatic reconnect limit reached',
          reason: stopped,
          statusCode,
          attempts: this.reconnectAttempts,
          instanceName: this.instance.name,
        });
        await this.persistConnectionStatus('close', eventOrder);
        if (eventOrder !== this.connectionEventOrder) return;
        this.sendDataWebhook(Events.CONNECTION_UPDATE, {
          instance: this.instance.name,
          ...this.stateConnection,
          reconnectStopped: stopped,
        });
      } else if (delayMs !== false) {
        this.reconnectAttempts++;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(async () => {
          this.reconnectTimer = undefined;
          if (this.isDeleting || this.endSession || eventOrder !== this.connectionEventOrder) return;
          await this.connectToWhatsapp(this.phoneNumber);
        }, delayMs);
        await this.persistConnectionStatus('close', eventOrder);
      } else {
        this.logger.info(`Skipping reconnection for status code ${statusCode}`);
        this.sendDataWebhook(Events.STATUS_INSTANCE, {
          instance: this.instance.name,
          status: 'closed',
          disconnectionAt: new Date(),
          disconnectionReasonCode: statusCode,
          disconnectionObject: JSON.stringify(lastDisconnect),
        });

        await this.persistConnectionStatus('close', eventOrder, {
          disconnectionAt: new Date(),
          disconnectionReasonCode: statusCode,
          disconnectionObject: JSON.stringify(lastDisconnect),
        });
        if (eventOrder !== this.connectionEventOrder) return;

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          this.chatwootService.eventWhatsapp(
            Events.STATUS_INSTANCE,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            { instance: this.instance.name, status: 'closed' },
          );
        }

        this.eventEmitter.emit('logout.instance', this.instance.name, 'inner');
        this.client?.ws?.close();
        this.client.end(new Error('Close connection'));

        this.sendDataWebhook(Events.CONNECTION_UPDATE, { instance: this.instance.name, ...this.stateConnection });
      }
    }

    if (connection === 'open') {
      this.reconnectAttempts = 0;
      this.reconnectCircuit.opened();
      if (!this.client?.user?.id) {
        this.logger.warn('connectionUpdate: connection open but client.user is undefined, skipping');
        return;
      }
      this.instance.wuid = this.client.user.id.replace(/:\d+/, '');
      try {
        const profilePic = await this.profilePicture(this.instance.wuid);
        this.instance.profilePictureUrl = profilePic.profilePictureUrl;
      } catch {
        this.instance.profilePictureUrl = null;
      }
      const formattedWuid = this.instance.wuid.split('@')[0].padEnd(30, ' ');
      const formattedName = this.instance.name;
      this.logger.info(
        `
        ┌──────────────────────────────┐
        │    CONNECTED TO WHATSAPP     │
        └──────────────────────────────┘`.replace(/^ +/gm, '  '),
      );
      this.logger.info(
        `
        wuid: ${formattedWuid}
        name: ${formattedName}
      `,
      );

      await this.persistConnectionStatus('open', eventOrder, {
        ownerJid: this.instance.wuid,
        profileName: (await this.getProfileName()) as string,
        profilePicUrl: this.instance.profilePictureUrl,
      });
      if (eventOrder !== this.connectionEventOrder) return;

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
        this.chatwootService.eventWhatsapp(
          Events.CONNECTION_UPDATE,
          { instanceName: this.instance.name, instanceId: this.instanceId },
          { instance: this.instance.name, status: 'open' },
        );
        this.syncChatwootLostMessages();
      }

      this.sendDataWebhook(Events.CONNECTION_UPDATE, {
        instance: this.instance.name,
        wuid: this.instance.wuid,
        profileName: await this.getProfileName(),
        profilePictureUrl: this.instance.profilePictureUrl,
        ...this.stateConnection,
      });
    }

    if (connection === 'connecting') {
      this.sendDataWebhook(Events.CONNECTION_UPDATE, { instance: this.instance.name, ...this.stateConnection });
      await this.persistConnectionStatus('connecting', eventOrder);
    }
  }

  /**
   * Message lookup for Baileys: retry resends (`fromMe` keys) and, since 7.2, the `messageSecret`
   * fallback for addons (poll votes, reactions, edits) to messages from either side. A miss must be
   * `undefined`, otherwise Baileys resends whatever comes back.
   */
  private async getMessageForBaileys(key: proto.IMessageKey): Promise<proto.IMessage | undefined> {
    const stored = (await this.getMessage(key, true)) as proto.IWebMessageInfo | undefined;
    if (!stored?.message || !!stored.key?.fromMe !== !!key.fromMe) {
      return undefined;
    }

    if (await this.isMessageDeleted(stored)) {
      this.logger.verbose(`Message ${key.id} was deleted for everyone, not resending it`);
      return undefined;
    }

    const messageSecret = stored.message.messageContextInfo?.messageSecret as unknown;
    if (typeof messageSecret !== 'string') {
      return stored.message;
    }

    return {
      ...stored.message,
      messageContextInfo: { ...stored.message.messageContextInfo, messageSecret: Buffer.from(messageSecret, 'base64') },
    };
  }

  /** A later EDITED or ack write can overwrite the row mark, so the DELETED MessageUpdate is checked too. */
  private async isMessageDeleted(stored: any): Promise<boolean> {
    if (stored.status === 'DELETED' || stored.key?.deleted === true) {
      return true;
    }

    try {
      const deletion = await this.prismaRepository.messageUpdate.findFirst({
        where: { messageId: stored.id, instanceId: this.instanceId, status: 'DELETED' },
        select: { id: true },
      });

      return !!deletion;
    } catch (error) {
      this.logger.warn(`Failed to check whether message ${stored.id} was deleted: ${error?.message ?? error}`);
      return true;
    }
  }

  private async getMessage(key: ExtendedIMessageKey, full: boolean | 'edit' = false) {
    try {
      const provider = this.configService.get<Database>('DATABASE').PROVIDER;

      let webMessageInfo: proto.IWebMessageInfo[];

      if (provider === 'mysql') {
        // MySQL version
        webMessageInfo = (await this.prismaRepository.$queryRaw`
          SELECT * FROM Message
          WHERE instanceId = ${this.instanceId}
          AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.id')) = ${key.id}
          ${full === 'edit' ? Prisma.empty : Prisma.sql`LIMIT 1`}
        `) as proto.IWebMessageInfo[];
      } else {
        // PostgreSQL version
        webMessageInfo = (await this.prismaRepository.$queryRaw`
          SELECT * FROM "Message"
          WHERE "instanceId" = ${this.instanceId}
          AND "key"->>'id' = ${key.id}
          ${full === 'edit' ? Prisma.empty : Prisma.sql`LIMIT 1`}
        `) as proto.IWebMessageInfo[];
      }

      if (full === 'edit') {
        // A session can store the phone JID while Baileys reports the LID, or vice versa.
        const matches = (a?: string, altA?: string, b?: string, altB?: string) =>
          (!a && !b) || a === b || (!!altA && altA === b) || (!!altB && altB === a);
        return webMessageInfo.find(
          ({ key: stored }: { key?: ExtendedIMessageKey }) =>
            stored &&
            stored.fromMe === key.fromMe &&
            matches(stored.remoteJid, stored.remoteJidAlt, key.remoteJid, key.remoteJidAlt) &&
            matches(stored.participant, stored.participantAlt, key.participant, key.participantAlt),
        );
      }
      if (full) {
        return webMessageInfo[0];
      }
      if (webMessageInfo[0].message?.pollCreationMessage) {
        const messageSecretBase64 = webMessageInfo[0].message?.messageContextInfo?.messageSecret;

        if (typeof messageSecretBase64 === 'string') {
          const messageSecret = Buffer.from(messageSecretBase64, 'base64');

          const msg = {
            messageContextInfo: { messageSecret },
            pollCreationMessage: webMessageInfo[0].message?.pollCreationMessage,
          };

          return msg;
        }
      }

      return webMessageInfo[0].message;
    } catch {
      return { conversation: '' };
    }
  }

  private async defineAuthState() {
    const db = this.configService.get<Database>('DATABASE');
    const cache = this.configService.get<CacheConf>('CACHE');

    const provider = this.configService.get<ProviderSession>('PROVIDER');

    if (provider?.ENABLED) {
      return await this.authStateProvider.authStateProvider(this.instance.id);
    }

    if (cache?.REDIS.ENABLED && cache?.REDIS.SAVE_INSTANCES) {
      this.logger.info('Redis enabled');
      return await useMultiFileAuthStateRedisDb(this.instance.id, this.cache);
    }

    if (db.SAVE_DATA.INSTANCE) {
      return await useMultiFileAuthStatePrisma(this.instance.id, this.cache);
    }
  }

  private async createClient(number?: string): Promise<WASocket> {
    this.instance.qrcode.pairingCode = null;
    this.instance.qrcode.pairingCodeError = undefined;
    this.instance.authState = await this.defineAuthState();

    if (number) {
      this.phoneNumber = number;
      this.logger.info(`Phone number: ${number}`);
    }

    // Fetch latest WhatsApp Web version automatically
    const baileysVersion = await fetchLatestWaWebVersion({}, this.cache);
    const version = baileysVersion.version;

    const error = baileysVersion?.error ?? null;
    if (error) {
      this.logger.error(`Fetch latest WaWeb version error: ${JSON.stringify({ error })}`);
    }

    this.logger.info(`Group Ignore: ${this.localSettings.groupsIgnore}`);

    let options;

    if (this.localProxy?.enabled) {
      this.logger.verbose('Proxy enabled');

      if (this.localProxy?.host?.includes('proxyscrape')) {
        try {
          const response = await axios.get(this.localProxy?.host);
          const proxyUrl = pickProxyUrl(response.data);
          this.logger.info('Proxy url: ' + proxyUrl);
          // Baileys uploads media through Node's native http/https (not fetch/Undici) on the Node
          // runtime, and passes fetchAgent straight to http.request as its `agent`.
          options = { agent: makeProxyAgent(proxyUrl), fetchAgent: makeProxyAgent(proxyUrl) };
        } catch (error) {
          this.logger.error(error);
        }
      } else {
        // Baileys uploads media through Node's native http/https (not fetch/Undici) on the Node
        // runtime, and passes fetchAgent straight to http.request as its `agent`.
        options = {
          agent: makeProxyAgent({
            host: this.localProxy.host,
            port: this.localProxy.port,
            protocol: this.localProxy.protocol,
            username: this.localProxy.username,
            password: this.localProxy.password,
          }),
          fetchAgent: makeProxyAgent({
            host: this.localProxy.host,
            port: this.localProxy.port,
            protocol: this.localProxy.protocol,
            username: this.localProxy.username,
            password: this.localProxy.password,
          }),
        };
      }
    }

    const socketConfig: UserFacingSocketConfig = {
      ...options,
      version,
      logger: P({ level: this.logBaileys }),
      printQRInTerminal: false,
      auth: {
        creds: this.instance.authState.state.creds,
        keys: makeCacheableSignalKeyStore(this.instance.authState.state.keys, P({ level: 'error' }) as any),
      },
      msgRetryCounterCache: this.msgRetryCounterCache,
      generateHighQualityLinkPreview: true,
      getMessage: (key) => this.getMessageForBaileys(key),
      // Removido browserOptions para usar Multi-Device nativo (não WebClient)
      markOnlineOnConnect: this.localSettings.alwaysOnline,
      retryRequestDelayMs: 350,
      maxMsgRetryCount: 4,
      fireInitQueries: true,
      connectTimeoutMs: 30_000,
      keepAliveIntervalMs: 30_000,
      qrTimeout: 45_000,
      emitOwnEvents: false,
      shouldIgnoreJid: (jid) => {
        if (this.localSettings.syncFullHistory && isJidGroup(jid)) {
          return false;
        }

        const isGroupJid = this.localSettings.groupsIgnore && isJidGroup(jid);
        const isBroadcast = !this.localSettings.readStatus && isJidBroadcast(jid);
        const isNewsletter = isJidNewsletter(jid);

        return isGroupJid || isBroadcast || isNewsletter;
      },
      syncFullHistory: this.localSettings.syncFullHistory,
      shouldSyncHistoryMessage: (msg: proto.Message.IHistorySyncNotification) => {
        return this.historySyncNotification(msg);
      },
      cachedGroupMetadata: this.getGroupMetadataCache,
      userDevicesCache: this.userDevicesCache,
      transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 },
      patchMessageBeforeSending(message) {
        normalizeListType(message.deviceSentMessage?.message?.listMessage);
        normalizeListType(message.listMessage);

        return message;
      },
    };

    this.endSession = false;
    this.isDeleting = false;

    if (this.client) {
      try {
        this.client.ws?.close();
        this.client.end(new Error('Recreating socket connection'));
      } catch (error) {
        this.logger.warn(`Error closing previous socket before recreating client: ${error}`);
      }
    }

    this.client = makeWASocket(socketConfig);
    this.connectionEventOrder++;

    if (this.localSettings.wavoipToken && this.localSettings.wavoipToken.length > 0) {
      useVoiceCallsBaileys(this.localSettings.wavoipToken, this.client, this.connectionStatus.state as any, true);
    }

    this.eventHandler();

    this.client.ws.on('CB:call', (packet) => {
      console.log('CB:call', packet);
      const payload = { event: 'CB:call', packet: packet };
      this.sendDataWebhook(Events.CALL, payload, true, ['websocket']);
    });

    this.client.ws.on('CB:ack,class:call', (packet) => {
      console.log('CB:ack,class:call', packet);
      const payload = { event: 'CB:ack,class:call', packet: packet };
      this.sendDataWebhook(Events.CALL, payload, true, ['websocket']);
    });

    this.client.ws.on('CB:stream:error', (node: { attrs?: { code?: string | number }; content?: unknown }) => {
      if (String(node?.attrs?.code) === BaileysStartupService.STREAM_ERROR_CODE_RECONNECT) {
        this._lastStream515At = Date.now();
      } else if (isLogoutStreamError(node)) {
        this._lastStream515At = 0;
      }
    });

    this.phoneNumber = number;

    return this.client;
  }

  public async connectToWhatsapp(number?: string): Promise<WASocket> {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    try {
      this.loadChatwoot();
      this.loadSettings();
      this.loadWebhook();
      this.loadProxy();

      // Remontar o messageProcessor para garantir que está funcionando após reconexão
      this.messageProcessor.mount({
        onMessageReceive: this.messageHandle['messages.upsert'].bind(this),
      });

      return await this.createClient(number);
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException(error?.toString());
    }
  }

  public async reloadConnection(): Promise<WASocket> {
    try {
      return await this.createClient(this.phoneNumber);
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException(error?.toString());
    }
  }

  public async restartConnection(): Promise<WASocket> {
    if (this.restartPromise) {
      return this.restartPromise;
    }

    this.stateConnection = { state: 'connecting', statusReason: 200 };
    try {
      this.restartPromise = Promise.resolve(this.client?.end(new SocketRestartError('restart'))).then(() =>
        this.connectToWhatsapp(),
      );
      return await this.restartPromise;
    } catch (error) {
      this.stateConnection = { state: 'close' };
      throw error;
    } finally {
      this.restartPromise = undefined;
    }
  }

  private readonly chatHandle = {
    'chats.upsert': async (chats: Chat[]) => {
      const existingChatIds = await this.prismaRepository.chat.findMany({
        where: { instanceId: this.instanceId },
        select: { remoteJid: true },
      });

      const existingChatIdSet = new Set(existingChatIds.map((chat) => chat.remoteJid));

      const chatsToInsert: ChatRaw[] = chats
        .filter((chat) => !existingChatIdSet?.has(chat.id))
        .map((chat) => ({
          remoteJid: chat.id,
          instanceId: this.instanceId,
          name: chat.name,
          unreadMessages: chat.unreadCount ?? 0,
        }));

      this.sendDataWebhook(Events.CHATS_UPSERT, chatsToInsert);

      if (chatsToInsert.length > 0) {
        if (this.configService.get<Database>('DATABASE').SAVE_DATA.CHATS)
          await this.prismaRepository.chat.createMany({ data: chatsToInsert, skipDuplicates: true });
      }
    },

    'chats.update': async (
      chats: Partial<
        proto.IConversation & { lastMessageRecvTimestamp?: number } & {
          conditional: (bufferedData: BufferedEventData) => boolean;
        }
      >[],
    ) => {
      // Forward the state that changed (archived, pinned, unread count) along with the id, so webhook
      // consumers learn when a chat is archived, pinned or read from the phone.
      const chatsRaw = chats.map((chat) => {
        return {
          remoteJid: chat.id,
          instanceId: this.instanceId,
          ...(typeof chat.archived === 'boolean' ? { archived: chat.archived } : {}),
          // Baileys sends the pin timestamp, or null when the chat is unpinned.
          ...('pinned' in chat ? { pinned: Number(chat.pinned ?? 0) } : {}),
          ...(typeof chat.unreadCount === 'number' ? { unreadCount: chat.unreadCount } : {}),
        };
      });

      this.sendDataWebhook(Events.CHATS_UPDATE, chatsRaw);

      for (const chat of chats) {
        await this.prismaRepository.chat.updateMany({
          where: { instanceId: this.instanceId, remoteJid: chat.id, name: chat.name },
          data: { remoteJid: chat.id },
        });
      }
    },

    'chats.delete': async (chats: string[]) => {
      chats.forEach(
        async (chat) =>
          await this.prismaRepository.chat.deleteMany({ where: { instanceId: this.instanceId, remoteJid: chat } }),
      );

      this.sendDataWebhook(Events.CHATS_DELETE, [...chats]);
    },
  };

  private readonly contactHandle = {
    'contacts.upsert': async (contacts: Contact[]) => {
      try {
        const contactsRaw: any = contacts.map((contact) => ({
          remoteJid: contact.id,
          pushName: contact?.name || contact?.verifiedName || contact.id.split('@')[0],
          profilePicUrl: null,
          instanceId: this.instanceId,
        }));

        if (contactsRaw.length > 0) {
          this.sendDataWebhook(Events.CONTACTS_UPSERT, contactsRaw);

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS)
            await this.prismaRepository.contact.createMany({ data: contactsRaw, skipDuplicates: true });

          const usersContacts = contactsRaw.filter((c) => c.remoteJid.includes('@s.whatsapp'));
          if (usersContacts) {
            await saveOnWhatsappCache(usersContacts.map((c) => ({ remoteJid: c.remoteJid })));
          }
        }

        if (
          this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
          this.localChatwoot?.enabled &&
          this.localChatwoot.importContacts &&
          contactsRaw.length
        ) {
          this.chatwootService.addHistoryContacts(
            { instanceName: this.instance.name, instanceId: this.instance.id },
            contactsRaw,
          );
          chatwootImport.importHistoryContacts(
            { instanceName: this.instance.name, instanceId: this.instance.id },
            this.localChatwoot,
          );
        }

        const updatedContacts = await Promise.all(
          contacts.map(async (contact) => ({
            remoteJid: contact.id,
            pushName: contact?.name || contact?.verifiedName || contact.id.split('@')[0],
            profilePicUrl: (await this.profilePicture(contact.id)).profilePictureUrl,
            instanceId: this.instanceId,
          })),
        );

        if (updatedContacts.length > 0) {
          const usersContacts = updatedContacts.filter((c) => c.remoteJid.includes('@s.whatsapp'));
          if (usersContacts) {
            await saveOnWhatsappCache(usersContacts.map((c) => ({ remoteJid: c.remoteJid })));
          }

          this.sendDataWebhook(Events.CONTACTS_UPDATE, updatedContacts);
          await Promise.all(
            updatedContacts.map(async (contact) => {
              if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
                await this.prismaRepository.contact.updateMany({
                  where: { remoteJid: contact.remoteJid, instanceId: this.instanceId },
                  data: { profilePicUrl: contact.profilePicUrl },
                });
              }

              if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
                const instance = { instanceName: this.instance.name, instanceId: this.instance.id };

                const findParticipant = await this.chatwootService.findContact(
                  instance,
                  contact.remoteJid.split('@')[0],
                );

                if (!findParticipant) {
                  return;
                }

                this.chatwootService.updateContact(instance, findParticipant.id, {
                  name: contact.pushName,
                  avatar_url: contact.profilePicUrl,
                });
              }
            }),
          );
        }
      } catch (error) {
        console.error(error);
        this.logger.error(`Error: ${error.message}`);
      }
    },

    'contacts.update': async (contacts: Partial<Contact>[]) => {
      const contactsRaw: { remoteJid: string; pushName?: string; profilePicUrl?: string; instanceId: string }[] = [];
      for await (const contact of contacts) {
        this.logger.debug(`Updating contact: ${JSON.stringify(contact, null, 2)}`);
        contactsRaw.push({
          remoteJid: contact.id,
          pushName: contact?.name ?? contact?.verifiedName,
          profilePicUrl: (await this.profilePicture(contact.id)).profilePictureUrl,
          instanceId: this.instanceId,
        });
      }

      this.sendDataWebhook(Events.CONTACTS_UPDATE, contactsRaw);

      if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
        const updateTransactions = contactsRaw.map((contact) =>
          this.prismaRepository.contact.upsert({
            where: { remoteJid_instanceId: { remoteJid: contact.remoteJid, instanceId: contact.instanceId } },
            create: contact,
            update: contact,
          }),
        );
        await this.prismaRepository.$transaction(updateTransactions);
      }

      //const usersContacts = contactsRaw.filter((c) => c.remoteJid.includes('@s.whatsapp'));
    },
  };

  // Baileys can deliver a plaintext edit through both upsert and update, in either order.
  private readonly recentEdits = new Map<
    string,
    { messageId?: string; key: proto.IMessageKey; updateEmitted: boolean }
  >();

  private async applyMessageEdit(edit: proto.Message.IProtocolMessage, receivedAt: WAMessage['messageTimestamp']) {
    const { editedMessage } = edit;
    const save = this.configService.get<Database>('DATABASE').SAVE_DATA;
    const stored =
      edit.key?.id && (save.NEW_MESSAGE || save.HISTORIC)
        ? ((await this.getMessage(edit.key, 'edit')) as {
            id: string;
            status: string;
            messageTimestamp: number;
            key: proto.IMessageKey;
            message: proto.IMessage;
          })
        : undefined;
    const key = stored?.key ?? edit.key;
    const timestamp = edit.timestampMs ? Math.floor(Number(edit.timestampMs) / 1000) : Number(receivedAt);
    if (
      edit.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT &&
      stored?.status === 'EDITED' &&
      timestamp < Number(stored.messageTimestamp)
    )
      return;
    const fingerprint =
      key?.id && edit.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
        ? createHash('sha256')
            .update(JSON.stringify([key.id, key.remoteJid, key.participant, key.fromMe, timestamp, editedMessage]))
            .digest('hex')
        : undefined;
    if (fingerprint && this.recentEdits.has(fingerprint)) return this.recentEdits.get(fingerprint);

    if (stored?.id) {
      // Keep the original secret for subsequent edits, without adding it to the webhook payload.
      const secret = stored.message?.messageContextInfo?.messageSecret;
      const content =
        secret && !editedMessage?.messageContextInfo?.messageSecret
          ? { ...editedMessage, messageContextInfo: { ...editedMessage?.messageContextInfo, messageSecret: secret } }
          : editedMessage;
      const write = this.prismaRepository.message.update({
        where: { id: stored.id },
        data: {
          ...(getContentType(editedMessage) ? { message: content as Prisma.InputJsonValue } : {}),
          ...(Number.isFinite(timestamp) ? { messageTimestamp: timestamp } : {}),
          status: 'EDITED',
        },
      });
      if (save.MESSAGE_UPDATE) {
        await this.prismaRepository.$transaction([
          write,
          this.prismaRepository.messageUpdate.create({
            data: {
              fromMe: key.fromMe,
              keyId: key.id,
              remoteJid: key.remoteJid,
              participant: key.participant,
              status: 'EDITED',
              instanceId: this.instanceId,
              messageId: stored.id,
            },
          }),
        ]);
      } else {
        await write;
      }
    }
    const payload = stored?.key ? { ...edit, key } : edit;
    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
      this.chatwootService.eventWhatsapp(
        'messages.edit',
        { instanceName: this.instance.name, instanceId: this.instance.id },
        payload,
      );
    }
    await this.sendDataWebhook(Events.MESSAGES_EDITED, payload);

    const result = { messageId: stored?.id, key, updateEmitted: false };
    if (fingerprint) {
      // Bound per-instance history even when the optional cache is disabled.
      if (this.recentEdits.size >= 256) this.recentEdits.delete(this.recentEdits.keys().next().value);
      this.recentEdits.set(fingerprint, result);
    }
    return result;
  }

  private readonly messageHandle = {
    'messaging-history.set': async ({
      messages,
      chats,
      contacts,
      isLatest,
      progress,
      syncType,
    }: {
      chats: Chat[];
      contacts: Contact[];
      messages: WAMessage[];
      isLatest?: boolean;
      progress?: number;
      syncType?: proto.HistorySync.HistorySyncType;
    }) => {
      try {
        const normalizedProgress = progress ?? -1;

        if (normalizedProgress <= this.historySyncLastProgress) {
          this.historySyncMessageCount = 0;
          this.historySyncChatCount = 0;
          this.historySyncContactCount = 0;
        }

        this.historySyncLastProgress = normalizedProgress;

        if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
          console.log('received on-demand history sync, message count=', messages.length);
        }
        console.log(
          `recv ${chats.length} chats, ${contacts.length} contacts, ${messages.length} msgs (is latest: ${isLatest}, progress: ${progress}%), type: ${syncType}`,
        );

        const instance: InstanceDto = { instanceName: this.instance.name };

        let timestampLimitToImport = null;

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED) {
          const daysLimitToImport = this.localChatwoot?.enabled ? this.localChatwoot.daysLimitImportMessages : 1000;

          const date = new Date();
          timestampLimitToImport = new Date(date.setDate(date.getDate() - daysLimitToImport)).getTime() / 1000;

          const maxBatchTimestamp = Math.max(...messages.map((message) => message.messageTimestamp as number));

          const processBatch = maxBatchTimestamp >= timestampLimitToImport;

          if (!processBatch) {
            return;
          }
        }

        const contactsMap = new Map();
        const contactsMapLidJid = new Map();

        for (const contact of contacts) {
          let jid = null;

          if (contact?.id?.search('@lid') !== -1) {
            if (contact.phoneNumber) {
              jid = contact.phoneNumber;
            }
          }

          if (!jid) {
            jid = contact?.id;
          }

          if (contact.id && (contact.notify || contact.name)) {
            contactsMap.set(contact.id, { name: contact.name ?? contact.notify, jid });
          }

          contactsMapLidJid.set(contact.id, { jid });
        }

        const chatsRaw: (ChatRaw & { remoteLid: string })[] = [];
        const chatsRepository = new Set(
          (await this.prismaRepository.chat.findMany({ where: { instanceId: this.instanceId } })).map(
            (chat) => chat.remoteJid,
          ),
        );

        for (const chat of chats) {
          if (chatsRepository?.has(chat.id)) {
            continue;
          }

          let remoteJid = null;
          let remoteLid = null;

          if (chat.id.search('@lid') !== -1) {
            const contact = contactsMapLidJid.get(chat.id);

            remoteLid = chat.id;

            if (contact && contact.jid) {
              remoteJid = contact.jid;
            }
          }

          if (!remoteLid && chat.accountLid && chat.accountLid.search('@lid') !== -1) {
            remoteLid = chat.accountLid;
          }

          if (!remoteJid) {
            remoteJid = chat.id;
          }

          chatsRaw.push({
            remoteJid,
            remoteLid,
            instanceId: this.instanceId,
            name: chat.name,
            unreadMessages: chat.unreadCount,
          });
        }

        if (this.configService.get<Database>('DATABASE').SAVE_DATA.HISTORIC) {
          const chatsToCreateMany = JSON.parse(JSON.stringify(chatsRaw)).map((chat) => {
            delete chat.remoteLid;
            return chat;
          });

          await this.prismaRepository.chat.createMany({ data: chatsToCreateMany, skipDuplicates: true });
        }

        this.historySyncChatCount += chatsRaw.length;

        this.sendDataWebhook(Events.CHATS_SET, chatsRaw);

        const messagesRaw: any[] = [];

        const messagesRepository: Set<string> = new Set(
          chatwootImport.getRepositoryMessagesCache(instance) ??
            (
              await this.prismaRepository.message.findMany({
                select: { key: true },
                where: { instanceId: this.instanceId },
              })
            ).map((message) => {
              const key = message.key as { id: string };

              return key.id;
            }),
        );

        if (chatwootImport.getRepositoryMessagesCache(instance) === null) {
          chatwootImport.setRepositoryMessagesCache(instance, messagesRepository);
        }

        for (const m of messages) {
          if (!m.message || !m.key || !m.messageTimestamp) {
            continue;
          }

          if (Long.isLong(m?.messageTimestamp)) {
            m.messageTimestamp = m.messageTimestamp?.toNumber();
          }

          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED) {
            if (m.messageTimestamp <= timestampLimitToImport) {
              continue;
            }
          }

          if (messagesRepository?.has(m.key.id)) {
            continue;
          }

          if (!m.pushName && !m.key.fromMe) {
            const participantJid = m.participant || m.key.participant || m.key.remoteJid;
            if (participantJid && contactsMap.has(participantJid)) {
              m.pushName = contactsMap.get(participantJid).name;
            } else if (participantJid) {
              m.pushName = participantJid.split('@')[0];
            }
          }

          messagesRaw.push(this.prepareMessage(m));
        }

        this.historySyncMessageCount += messagesRaw.length;

        if (this.configService.get<Database>('DATABASE').SAVE_DATA.HISTORIC) {
          await this.prismaRepository.message.createMany({ data: messagesRaw, skipDuplicates: true });
        }

        this.sendDataWebhook(Events.MESSAGES_SET, [...messagesRaw], true, undefined, {
          isLatest,
          progress,
        });

        if (
          this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
          this.localChatwoot?.enabled &&
          this.localChatwoot.importMessages &&
          messagesRaw.length > 0
        ) {
          this.chatwootService.addHistoryMessages(
            instance,
            messagesRaw.filter((msg) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid)),
          );
        }

        const filteredContacts = contacts.filter((c) => !!c.notify || !!c.name);
        this.historySyncContactCount += filteredContacts.length;

        if (normalizedProgress === 100) {
          this.sendDataWebhook(Events.MESSAGING_HISTORY_SET, {
            messageCount: this.historySyncMessageCount,
            chatCount: this.historySyncChatCount,
            contactCount: this.historySyncContactCount,
            progress: normalizedProgress,
          });

          this.historySyncMessageCount = 0;
          this.historySyncChatCount = 0;
          this.historySyncContactCount = 0;
          this.historySyncLastProgress = -1;
        }

        await this.contactHandle['contacts.upsert'](
          filteredContacts.map((c) => ({ id: c.id, name: c.name ?? c.notify })),
        );

        contacts = undefined;
        messages = undefined;
        chats = undefined;
      } catch (error) {
        this.logger.error(error);
      }
    },

    'messages.upsert': async (
      { messages, type, requestId }: { messages: WAMessage[]; type: MessageUpsertType; requestId?: string },
      settings: any,
    ) => {
      try {
        for (const received of messages) {
          if (
            received?.messageStubParameters?.some?.((param) =>
              [
                'No matching sessions found for message',
                'Bad MAC',
                'failed to decrypt message',
                'SessionError',
                'Invalid PreKey ID',
                'No session record',
                'No session found to decrypt message',
                'Message absent from node',
              ].some((err) => param?.includes?.(err)),
            )
          ) {
            this.logger.warn('Message ignored with messageStubParameters');
            continue;
          }
          if (received.message?.conversation || received.message?.extendedTextMessage?.text) {
            const text = received.message?.conversation || received.message?.extendedTextMessage?.text;

            if (text == 'requestPlaceholder' && !requestId) {
              await this.client.requestPlaceholderResend(received.key);
            }

            if (text == 'onDemandHistSync') {
              await this.client.fetchMessageHistory(50, received.key, received.messageTimestamp!);
            }
          }

          const editedMessage =
            received?.message?.protocolMessage || received?.message?.editedMessage?.message?.protocolMessage;

          if (editedMessage) {
            if (received.key?.id && editedMessage.key?.id) {
              await this.baileysCache.set(`protocol_${received.key.id}`, editedMessage.key.id, 60 * 60 * 24);
            }
            await this.applyMessageEdit(editedMessage, received.messageTimestamp);
          }

          if ((type !== 'notify' && type !== 'append') || editedMessage || !received?.message) {
            continue;
          }

          if (Long.isLong(received.messageTimestamp)) {
            received.messageTimestamp = received.messageTimestamp?.toNumber();
          }

          if (settings?.groupsIgnore && received.key.remoteJid.includes('@g.us')) {
            continue;
          }

          const existingChat = await this.prismaRepository.chat.findFirst({
            where: { instanceId: this.instanceId, remoteJid: received.key.remoteJid },
            select: { id: true, name: true },
          });

          if (
            existingChat &&
            received.pushName &&
            existingChat.name !== received.pushName &&
            received.pushName.trim().length > 0 &&
            !received.key.fromMe &&
            !received.key.remoteJid.includes('@g.us')
          ) {
            this.sendDataWebhook(Events.CHATS_UPSERT, [{ ...existingChat, name: received.pushName }]);
            if (this.configService.get<Database>('DATABASE').SAVE_DATA.CHATS) {
              try {
                await this.prismaRepository.chat.update({
                  where: { id: existingChat.id },
                  data: { name: received.pushName },
                });
              } catch {
                this.logger.verbose('Chat insert record ignored');
              }
            }
          }

          const messageRaw = this.prepareMessage(received) as any;

          if (messageRaw.messageType === 'pollUpdateMessage') {
            const pollCreationKey = (messageRaw.message as any).pollUpdateMessage.pollCreationMessageKey;
            const pollMessage = (await this.getMessage(pollCreationKey, true)) as proto.IWebMessageInfo;
            const pollMessageSecret = (await this.getMessage(pollCreationKey)) as any;

            if (pollMessage) {
              const pollOptions =
                (pollMessage.message as any).pollCreationMessage?.options ||
                (pollMessage.message as any).pollCreationMessageV3?.options ||
                [];
              const pollVote = (messageRaw.message as any).pollUpdateMessage.vote;

              const voterJid = received.key.fromMe
                ? this.instance.wuid
                : received.key.participant || received.key.remoteJid;

              let pollEncKey = pollMessageSecret?.messageContextInfo?.messageSecret;

              let successfulVoterJid = voterJid;

              if (typeof pollEncKey === 'string') {
                pollEncKey = Buffer.from(pollEncKey, 'base64');
              } else if (pollEncKey?.type === 'Buffer' && Array.isArray(pollEncKey.data)) {
                pollEncKey = Buffer.from(pollEncKey.data);
              }

              if (Buffer.isBuffer(pollEncKey) && pollEncKey.length === 44) {
                pollEncKey = Buffer.from(pollEncKey.toString('utf8'), 'base64');
              }

              if (pollVote.encPayload && pollEncKey) {
                const creatorCandidates = [
                  this.instance.wuid,
                  this.client.user?.lid,
                  pollMessage.key.participant,
                  (pollMessage.key as any).participantAlt,
                  pollMessage.key.remoteJid,
                ];

                const key = received.key as any;
                const voterCandidates = [
                  this.instance.wuid,
                  this.client.user?.lid,
                  key.participant,
                  key.participantAlt,
                  key.remoteJidAlt,
                  key.remoteJid,
                ];

                const uniqueCreators = [
                  ...new Set(creatorCandidates.filter(Boolean).map((id) => jidNormalizedUser(id))),
                ];
                const uniqueVoters = [...new Set(voterCandidates.filter(Boolean).map((id) => jidNormalizedUser(id)))];

                let decryptedVote;

                for (const creator of uniqueCreators) {
                  for (const voter of uniqueVoters) {
                    try {
                      decryptedVote = decryptPollVote(pollVote, {
                        pollCreatorJid: creator,
                        pollMsgId: pollMessage.key.id,
                        pollEncKey,
                        voterJid: voter,
                      } as any);
                      if (decryptedVote) {
                        successfulVoterJid = voter;
                        break;
                      }
                    } catch {
                      // Continue trying
                    }
                  }
                  if (decryptedVote) break;
                }

                if (decryptedVote) {
                  Object.assign(pollVote, decryptedVote);
                }
              }

              const selectedOptions = pollVote?.selectedOptions || [];

              const selectedOptionNames = pollOptions
                .filter((option) => {
                  const hash = createHash('sha256').update(option.optionName).digest();
                  return selectedOptions.some((selected) => Buffer.compare(selected, hash) === 0);
                })
                .map((option) => option.optionName);

              (messageRaw.message as any).pollUpdateMessage.vote.selectedOptions = selectedOptionNames;

              const pollUpdates = pollOptions.map((option) => ({
                name: option.optionName,
                voters: selectedOptionNames.includes(option.optionName) ? [successfulVoterJid] : [],
              }));

              (messageRaw as any).pollUpdates = pollUpdates;
            }
          }

          const content = unwrapEphemeral(received?.message);
          const isMedia =
            content?.imageMessage ||
            content?.videoMessage ||
            content?.stickerMessage ||
            content?.documentMessage ||
            content?.documentWithCaptionMessage ||
            content?.ptvMessage ||
            content?.audioMessage;

          if (this.localSettings.readMessages && received.key.id !== 'status@broadcast') {
            await this.client.readMessages([received.key]);
          }

          if (this.localSettings.readStatus && received.key.id === 'status@broadcast') {
            await this.client.readMessages([received.key]);
          }

          if (
            this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
            this.localChatwoot?.enabled &&
            !received.key.id.includes('@broadcast')
          ) {
            const chatwootSentMessage = await this.chatwootService.eventWhatsapp(
              Events.MESSAGES_UPSERT,
              { instanceName: this.instance.name, instanceId: this.instanceId },
              messageRaw,
            );

            if (chatwootSentMessage?.id) {
              messageRaw.chatwootMessageId = chatwootSentMessage.id;
              messageRaw.chatwootInboxId = chatwootSentMessage.inbox_id;
              messageRaw.chatwootConversationId = chatwootSentMessage.conversation_id;
            }
          }

          if (this.configService.get<Openai>('OPENAI').ENABLED && content?.audioMessage) {
            const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
              where: { instanceId: this.instanceId },
              include: { OpenaiCreds: true },
            });

            if (openAiDefaultSettings && openAiDefaultSettings.openaiCredsId && openAiDefaultSettings.speechToText) {
              (messageRaw.message as any).speechToText =
                `[audio] ${await this.openaiService.speechToText({ ...received, message: content }, this)}`;
            }
          }

          let storedMessageId: string | undefined;

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { pollUpdates, ...messageData } = messageRaw as any;
            const msg = await this.prismaRepository.message.create({ data: messageData });
            storedMessageId = msg.id;

            const { remoteJid } = received.key;
            const timestamp = msg.messageTimestamp;
            const fromMe = received.key.fromMe.toString();
            const messageKey = `${remoteJid}_${timestamp}_${fromMe}`;

            const cachedTimestamp = await this.baileysCache.get(messageKey);

            if (!cachedTimestamp) {
              if (!received.key.fromMe) {
                if (msg.status === status[3]) {
                  await this.updateChatUnreadMessages(remoteJid);
                } else if (msg.status === status[4]) {
                  await this.updateMessagesReadedByTimestamp(remoteJid, timestamp);
                }
              } else {
                // is send message by me
                await this.updateMessagesReadedByTimestamp(remoteJid, timestamp);
              }

              await this.baileysCache.set(messageKey, true, this.MESSAGE_CACHE_TTL_SECONDS);
            } else {
              this.logger.info('Ignoring duplicate read message update to avoid deadlock');
            }
          }

          if (isMedia && this.configService.get<S3>('S3').ENABLE) {
            await this.uploadMediaToS3({ ...received, message: content }, messageRaw, storedMessageId);
          }

          if (this.localWebhook.enabled) {
            if (isMedia && this.localWebhook.webhookBase64) {
              try {
                const buffer = await downloadMediaMessage(
                  { key: received.key, message: content },
                  'buffer',
                  {},
                  { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
                );

                if (buffer) {
                  (messageRaw.message as any).base64 = buffer.toString('base64');
                } else {
                  // retry to download media
                  const buffer = await downloadMediaMessage(
                    { key: received.key, message: content },
                    'buffer',
                    {},
                    { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
                  );

                  if (buffer) {
                    (messageRaw.message as any).base64 = buffer.toString('base64');
                  }
                }
              } catch (error) {
                this.logger.error(['Error converting media to base64', error?.message]);
              }
            }
          }

          const { messageType, key } = messageRaw;
          this.logger.verbose({ event: Events.MESSAGES_UPSERT, messageType, fromMe: key.fromMe === true });

          sendTelemetry(`received.message.${messageRaw.messageType ?? 'unknown'}`);

          if (messageRaw.key.remoteJid?.includes('@lid') && messageRaw.key.remoteJidAlt) {
            const lid = messageRaw.key.remoteJid;

            messageRaw.key.remoteJid = messageRaw.key.remoteJidAlt;
            messageRaw.key.remoteJidAlt = lid;

            messageRaw.key.addressingMode = 'pn';
          }

          this.sendDataWebhook(Events.MESSAGES_UPSERT, messageRaw);

          await chatbotController.emit({
            instance: { instanceName: this.instance.name, instanceId: this.instanceId },
            remoteJid: (messageRaw.key as any).remoteJid,
            msg: messageRaw,
            pushName: messageRaw.pushName,
          });

          const contact = await this.prismaRepository.contact.findFirst({
            where: { remoteJid: received.key.remoteJid, instanceId: this.instanceId },
          });

          const contactRaw: {
            remoteJid: string;
            pushName: string;
            profilePicUrl?: string;
            instanceId: string;
          } = {
            remoteJid: received.key.remoteJid,
            pushName: received.key.fromMe ? '' : received.key.fromMe == null ? '' : received.pushName,
            profilePicUrl: (await this.profilePicture(received.key.remoteJid)).profilePictureUrl,
            instanceId: this.instanceId,
          };

          if (contactRaw.remoteJid === 'status@broadcast') {
            continue;
          }

          if (contactRaw.remoteJid.includes('@s.whatsapp') || contactRaw.remoteJid.includes('@lid')) {
            await saveOnWhatsappCache([
              {
                remoteJid:
                  (messageRaw.key as any).addressingMode === 'lid'
                    ? (messageRaw.key as any).remoteJidAlt
                    : (messageRaw.key as any).remoteJid,
                remoteJidAlt: (messageRaw.key as any).remoteJidAlt,
                lid: (messageRaw.key as any).addressingMode === 'lid' ? 'lid' : null,
              },
            ]);
          }

          if (contact) {
            this.sendDataWebhook(Events.CONTACTS_UPDATE, contactRaw);

            if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
              await this.chatwootService.eventWhatsapp(
                Events.CONTACTS_UPDATE,
                { instanceName: this.instance.name, instanceId: this.instanceId },
                contactRaw,
              );
            }

            if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS)
              await this.prismaRepository.contact.upsert({
                where: { remoteJid_instanceId: { remoteJid: contactRaw.remoteJid, instanceId: contactRaw.instanceId } },
                create: contactRaw,
                update: contactRaw,
              });

            continue;
          }

          this.sendDataWebhook(Events.CONTACTS_UPSERT, contactRaw);

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS)
            await this.prismaRepository.contact.upsert({
              where: { remoteJid_instanceId: { remoteJid: contactRaw.remoteJid, instanceId: contactRaw.instanceId } },
              update: contactRaw,
              create: contactRaw,
            });
        }
      } catch (error) {
        this.logger.error(error);
      }
    },

    'messages.update': async (args: { update: Partial<WAMessage>; key: WAMessageKey }[], settings: any) => {
      this.logger.verbose({ event: Events.MESSAGES_UPDATE, messageCount: args.length });

      const readChatToUpdate: Record<string, true> = {}; // {remoteJid: true}

      for await (const { key, update } of args) {
        const keyAny = key as any;
        if (keyAny.remoteJid) {
          keyAny.remoteJid = keyAny.remoteJid.replace(/:.*$/, '');
        }
        if (keyAny.participant) {
          keyAny.participant = keyAny.participant.replace(/:.*$/, '');
        }

        const normalizedRemoteJid = keyAny.remoteJid;
        const normalizedParticipant = keyAny.participant;

        if (settings?.groupsIgnore && normalizedRemoteJid?.includes('@g.us')) {
          continue;
        }

        if (update.message?.editedMessage && key.id && normalizedRemoteJid !== 'status@broadcast') {
          const edit = await this.applyMessageEdit(
            {
              key,
              type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
              editedMessage: update.message.editedMessage.message,
            },
            update.messageTimestamp,
          );
          if (edit && !edit.updateEmitted) {
            try {
              await this.sendDataWebhook(Events.MESSAGES_UPDATE, {
                keyId: key.id,
                remoteJid: edit.key.remoteJid,
                fromMe: key.fromMe,
                participant: edit.key.participant,
                status: 'EDITED',
                instanceId: this.instanceId,
                messageId: edit.messageId,
                message: update.message,
              });
              edit.updateEmitted = true;
            } catch (error) {
              this.logger.error(error);
            }
          }
          // Baileys buffers receipts and poll votes into the same update as an edit.
          if (update.status === undefined && !update.pollUpdates) continue;
        }

        const updateKey = `${this.instance.id}_${key.id}_${update.status}`;

        const cached = await this.baileysCache.get(updateKey);

        const secondsSinceEpoch = Math.floor(Date.now() / 1000);
        console.log('CACHE:', { cached, updateKey, messageTimestamp: update.messageTimestamp, secondsSinceEpoch });

        if (
          (update.messageTimestamp && update.messageTimestamp === cached) ||
          (!update.messageTimestamp && secondsSinceEpoch === cached)
        ) {
          this.logger.info(`Update Message duplicated ignored [avoid deadlock]: ${updateKey}`);
          continue;
        }

        if (update.messageTimestamp) {
          await this.baileysCache.set(updateKey, update.messageTimestamp, 30 * 60);
        } else {
          await this.baileysCache.set(updateKey, secondsSinceEpoch, 30 * 60);
        }

        if (status[update.status] === 'READ' && key.fromMe) {
          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
            this.chatwootService.eventWhatsapp(
              'messages.read',
              { instanceName: this.instance.name, instanceId: this.instanceId },
              { key: key },
            );
          }
        }

        if (key.remoteJid !== 'status@broadcast' && key.id !== undefined) {
          let pollUpdates: any;

          if (update.pollUpdates) {
            const pollCreation = await this.getMessage(key);

            if (pollCreation) {
              pollUpdates = getAggregateVotesInPollMessage({
                message: pollCreation as proto.IMessage,
                pollUpdates: update.pollUpdates,
              });
            }
          }

          const pollWithEdit = update.message?.editedMessage && update.status === undefined;
          const message: any = {
            keyId: key.id,
            remoteJid: normalizedRemoteJid,
            fromMe: key.fromMe,
            participant: normalizedParticipant,
            status: pollWithEdit ? undefined : (status[update.status] ?? 'SERVER_ACK'),
            pollUpdates,
            instanceId: this.instanceId,
          };

          if (update.message && !update.message.editedMessage) {
            message.message = update.message;
          }

          let findMessage: any;
          const configDatabaseData = this.configService.get<Database>('DATABASE').SAVE_DATA;
          if (configDatabaseData.HISTORIC || configDatabaseData.NEW_MESSAGE) {
            // Use raw SQL to avoid JSON path issues
            const protocolMapKey = `protocol_${key.id}`;
            const originalMessageId = (await this.baileysCache.get(protocolMapKey)) as string;

            if (originalMessageId) {
              message.keyId = originalMessageId;
            }

            const searchId = originalMessageId || key.id;
            const dbProvider = this.configService.get<Database>('DATABASE').PROVIDER;

            let messages: any[];
            if (dbProvider === 'mysql') {
              messages = (await this.prismaRepository.$queryRaw`
                SELECT * FROM Message
                WHERE instanceId = ${this.instanceId}
                AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.id')) = ${searchId}
                LIMIT 1
              `) as any[];
            } else {
              messages = (await this.prismaRepository.$queryRaw`
                SELECT * FROM "Message"
                WHERE "instanceId" = ${this.instanceId}
                AND "key"->>'id' = ${searchId}
                LIMIT 1
              `) as any[];
            }
            findMessage = messages[0] || null;

            if (!findMessage?.id) {
              this.logger.verbose('Skipping update because the original message was not found');
              continue;
            }

            // Sync the incoming key.remoteJid with the stored one.
            // This mutation is safe and necessary because Baileys events might use LIDs while we store Phone JIDs (or vice versa).
            // Normalizing ensuring downstream logic uses the identifier that exists in our database.
            if (findMessage?.key?.remoteJid && key.remoteJid !== findMessage.key.remoteJid) {
              key.remoteJid = findMessage.key.remoteJid;
            }
            if (findMessage?.key?.remoteJid && findMessage.key.remoteJid !== key.remoteJid) {
              key.remoteJid = findMessage.key.remoteJid;
            }
            message.messageId = findMessage.id;
          }

          if (update.message === null && update.status === undefined) {
            this.sendDataWebhook(Events.MESSAGES_DELETE, { ...key, status: 'DELETED' });

            if (findMessage?.id) {
              try {
                await this.prismaRepository.message.update({
                  where: { id: findMessage.id },
                  data: { status: 'DELETED' },
                });
              } catch (error) {
                this.logger.warn(
                  `Failed to mark revoked message ${findMessage.id} as deleted: ${error?.message ?? error}`,
                );
              }
            }

            if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE)
              await this.prismaRepository.messageUpdate.create({ data: { ...message, status: 'DELETED' } });

            if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
              this.chatwootService.eventWhatsapp(
                Events.MESSAGES_DELETE,
                { instanceName: this.instance.name, instanceId: this.instanceId },
                { key: key },
              );
            }

            continue;
          }

          const updateStatus = status[update.status] ?? 'SERVER_ACK';

          if (findMessage && update.status !== undefined) {
            if (key.fromMe && updateStatus === 'ERROR') {
              await this.prismaRepository.message.update({
                where: { id: findMessage.id },
                data: { status: updateStatus },
              });

              if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
                await this.chatwootService.markMessageAsFailed(findMessage, {
                  status: updateStatus,
                  code: update.messageStubParameters?.[0],
                  keyId: key.id ?? undefined,
                  remoteJid: key.remoteJid ?? undefined,
                });
              }
            } else if (!key.fromMe && key.remoteJid && updateStatus !== findMessage.status) {
              readChatToUpdate[key.remoteJid] = true;

              const { remoteJid } = key;
              const timestamp = findMessage.messageTimestamp;
              const fromMe = key.fromMe.toString();
              const messageKey = `${remoteJid}_${timestamp}_${fromMe}`;

              const cachedTimestamp = await this.baileysCache.get(messageKey);

              if (!cachedTimestamp) {
                if (status[update.status] === status[4]) {
                  await this.updateMessagesReadedByTimestamp(remoteJid, timestamp);
                  await this.baileysCache.set(messageKey, true, this.MESSAGE_CACHE_TTL_SECONDS);
                }

                await this.prismaRepository.message.update({
                  where: { id: findMessage.id },
                  data: { status: updateStatus },
                });
              } else {
                this.logger.info('Ignoring duplicate read message update to avoid deadlock');
              }
            }
          }

          this.sendDataWebhook(Events.MESSAGES_UPDATE, message);

          if (!pollWithEdit && this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { message: _msg, ...messageData } = message;
            await this.prismaRepository.messageUpdate.create({ data: messageData });
          }

          const existingChat = await this.prismaRepository.chat.findFirst({
            where: { instanceId: this.instanceId, remoteJid: message.remoteJid },
          });

          if (existingChat) {
            const chatToInsert = { remoteJid: message.remoteJid, instanceId: this.instanceId, unreadMessages: 0 };

            this.sendDataWebhook(Events.CHATS_UPSERT, [chatToInsert]);
            if (this.configService.get<Database>('DATABASE').SAVE_DATA.CHATS) {
              try {
                await this.prismaRepository.chat.update({ where: { id: existingChat.id }, data: chatToInsert });
              } catch {
                this.logger.verbose('Chat insert record ignored');
              }
            }
          }
        }
      }

      await Promise.all(Object.keys(readChatToUpdate).map((remoteJid) => this.updateChatUnreadMessages(remoteJid)));
    },
  };

  private readonly groupHandler = {
    'groups.upsert': (groupMetadata: GroupMetadata[]) => {
      this.sendDataWebhook(Events.GROUPS_UPSERT, groupMetadata);
    },

    'groups.update': (groupMetadataUpdate: Partial<GroupMetadata>[]) => {
      this.sendDataWebhook(Events.GROUPS_UPDATE, groupMetadataUpdate);

      groupMetadataUpdate.forEach((group) => {
        if (isJidGroup(group.id)) {
          // groupFetchAllParticipating emits the full metadata of every group here (on connect and on dirty
          // notifications). Cache it as is instead of fetching each group again, which hits rate-overlimit
          // on accounts with many groups. Partial updates (subject, settings) still refetch.
          const isFullMetadata = Array.isArray(group.participants) && group.subject !== undefined;
          this.updateGroupMetadataCache(group.id, isFullMetadata ? (group as GroupMetadata) : undefined);
        }
      });
    },

    'group-participants.update': async (participantsUpdate: {
      id: string;
      participants: string[];
      action: ParticipantAction;
    }) => {
      // ENHANCEMENT: Adds participantsData field while maintaining backward compatibility
      // MAINTAINS: participants: string[] (original JID strings)
      // ADDS: participantsData: { jid: string, phoneNumber: string, name?: string, imgUrl?: string }[]
      // This enables LID to phoneNumber conversion without breaking existing webhook consumers

      // Helper to normalize participantId as phone number
      const normalizePhoneNumber = (id: string | null | undefined): string => {
        // Remove @lid, @s.whatsapp.net suffixes and extract just the number part
        return String(id || '').split('@')[0];
      };

      try {
        // Usa o mesmo método que o endpoint /group/participants
        const groupParticipants = await this.findParticipants({ groupJid: participantsUpdate.id });

        // Validação para garantir que temos dados válidos
        if (!groupParticipants?.participants || !Array.isArray(groupParticipants.participants)) {
          throw new Error('Invalid participant data received from findParticipants');
        }

        // Filtra apenas os participantes que estão no evento
        const resolvedParticipants = participantsUpdate.participants.map((participantId) => {
          const participantData = groupParticipants.participants.find((p) => p.id === participantId);

          let phoneNumber: string;
          if (participantData?.phoneNumber) {
            phoneNumber = participantData.phoneNumber;
          } else {
            phoneNumber = normalizePhoneNumber(participantId);
          }

          return {
            jid: participantId,
            phoneNumber,
            name: participantData?.name,
            imgUrl: participantData?.imgUrl,
          };
        });

        // Mantém formato original + adiciona dados resolvidos
        const enhancedParticipantsUpdate = {
          ...participantsUpdate,
          participants: participantsUpdate.participants, // Mantém array original de strings
          // Adiciona dados resolvidos em campo separado
          participantsData: resolvedParticipants,
        };

        this.sendDataWebhook(Events.GROUP_PARTICIPANTS_UPDATE, enhancedParticipantsUpdate);
      } catch (error) {
        this.logger.error(
          `Failed to resolve participant data for GROUP_PARTICIPANTS_UPDATE webhook: ${error.message} | Group: ${participantsUpdate.id} | Participants: ${participantsUpdate.participants.length}`,
        );
        // Fallback - envia sem conversão
        this.sendDataWebhook(Events.GROUP_PARTICIPANTS_UPDATE, participantsUpdate);
      }

      this.syncGroupMetadataCache(participantsUpdate);
    },
  };

  private readonly labelHandle = {
    [Events.LABELS_EDIT]: async (label: Label) => {
      if (this.labelAssociationSnapshotCollector) {
        this.labelAssociationSnapshotCollector.observedLabelState = true;
      }
      this.sendDataWebhook(Events.LABELS_EDIT, { ...label, instance: this.instance.name });

      const labelsRepository = await this.prismaRepository.label.findMany({ where: { instanceId: this.instanceId } });

      const savedLabel = labelsRepository.find((l) => l.labelId === label.id);
      if (label.deleted && savedLabel) {
        await this.prismaRepository.label.delete({
          where: { labelId_instanceId: { instanceId: this.instanceId, labelId: label.id } },
        });
        this.sendDataWebhook(Events.LABELS_EDIT, { ...label, instance: this.instance.name });
        return;
      }

      const labelName = label.name.replace(/[^\x20-\x7E]/g, '');
      if (!savedLabel || savedLabel.color !== `${label.color}` || savedLabel.name !== labelName) {
        if (this.configService.get<Database>('DATABASE').SAVE_DATA.LABELS) {
          const labelData = {
            color: `${label.color}`,
            name: labelName,
            labelId: label.id,
            predefinedId: label.predefinedId,
            instanceId: this.instanceId,
          };
          await this.prismaRepository.label.upsert({
            where: { labelId_instanceId: { instanceId: labelData.instanceId, labelId: labelData.labelId } },
            update: labelData,
            create: labelData,
          });
        }
      }
    },

    [Events.LABELS_ASSOCIATION]: async (
      data: { association: LabelAssociation; type: 'remove' | 'add' },
      database: Database,
    ) => {
      this.logger.info(
        `labels association - ${data?.association?.chatId} (${data.type}-${data?.association?.type}): ${data?.association?.labelId}`,
      );
      if (database.SAVE_DATA.CHATS) {
        const instanceId = this.instanceId;
        const chatId = data.association.chatId;
        const labelId = data.association.labelId;

        this.collectLabelAssociationSnapshot(data);

        if (data.type === 'add') {
          await this.addLabel(labelId, instanceId, chatId);
        } else if (data.type === 'remove') {
          await this.removeLabel(labelId, instanceId, chatId);
        }
      }

      this.sendDataWebhook(Events.LABELS_ASSOCIATION, {
        instance: this.instance.name,
        type: data.type,
        chatId: data.association.chatId,
        labelId: data.association.labelId,
      });
    },
  };

  /**
   * Where to send the msgCall reply. A caller reached by LID is answered on their
   * phone number when it is known (sent with the offer, or mapped), otherwise on
   * the LID itself: a caller who has never messaged this number has no mapping yet,
   * and a failed lookup is treated the same way.
   */
  private async callReplyJid(call: WACallEvent): Promise<string> {
    if (!call.from.endsWith('@lid')) {
      return call.from;
    }
    if (call.callerPn) {
      return call.callerPn;
    }
    const mapped = await this.client.signalRepository.lidMapping.getPNForLID(call.from).catch(() => null);
    return mapped || call.from;
  }

  private eventHandler() {
    const client = this.client;
    client.ev.process(async (events) => {
      this.eventProcessingQueue = this.eventProcessingQueue.then(async () => {
        try {
          if (!this.endSession) {
            const database = this.configService.get<Database>('DATABASE');
            const settings = await this.findSettings();

            if (events.call) {
              const call = events.call[0];

              if (settings?.rejectCall && call.status == 'offer') {
                this.client.rejectCall(call.id, call.from);
              }

              if (settings?.msgCall?.trim().length > 0 && call.status == 'offer') {
                // A failed reply must not drop the CALL webhook below or the rest of this batch.
                try {
                  const msg = await this.client.sendMessage(await this.callReplyJid(call), { text: settings.msgCall });

                  this.client.ev.emit('messages.upsert', { messages: [msg], type: 'notify' });
                } catch (error) {
                  this.logger.warn(`msgCall not sent for call ${call.id}: ${error?.message ?? error}`);
                }
              }

              this.sendDataWebhook(Events.CALL, call);
            }

            if (events['connection.update'] && client === this.client) {
              this.connectionUpdate(events['connection.update']).catch((error) => this.logger.error(error));
            }

            if (events['creds.update']) {
              this.instance.authState.saveCreds();
            }

            if (events['messaging-history.set']) {
              const payload = events['messaging-history.set'];
              await this.messageHandle['messaging-history.set'](payload);
            }

            if (events['messages.upsert']) {
              const payload = events['messages.upsert'];

              // this.messageProcessor.processMessage(payload, settings);
              await this.messageHandle['messages.upsert'](payload, settings);
            }

            if (events['messages.update']) {
              const payload = events['messages.update'];
              await this.messageHandle['messages.update'](payload, settings);
            }

            if (events['message-receipt.update']) {
              const payload = events['message-receipt.update'] as MessageUserReceiptUpdate[];
              const remotesJidMap: Record<string, number> = {};

              for (const event of payload) {
                // Group receipts only arrive here, with delivery in `receiptTimestamp` and read in
                // `readTimestamp`. One-to-one receipts also come through `messages.update`, already emitted.
                if (isJidGroup(event.key.remoteJid)) {
                  this.sendDataWebhook(Events.MESSAGES_UPDATE, {
                    keyId: event.key.id,
                    remoteJid: event.key.remoteJid,
                    fromMe: event.key.fromMe,
                    participant: event.receipt.userJid,
                    status: typeof event.receipt.receiptTimestamp === 'number' ? 'DELIVERY_ACK' : 'READ',
                    instanceId: this.instanceId,
                  });
                }

                if (typeof event.key.remoteJid === 'string' && typeof event.receipt.readTimestamp === 'number') {
                  remotesJidMap[event.key.remoteJid] = event.receipt.readTimestamp;
                }
              }

              await Promise.all(
                Object.keys(remotesJidMap).map(async (remoteJid) =>
                  this.updateMessagesReadedByTimestamp(remoteJid, remotesJidMap[remoteJid]),
                ),
              );
            }

            if (events['presence.update']) {
              const payload = events['presence.update'];

              if (settings?.groupsIgnore && payload.id.includes('@g.us')) {
                return;
              }

              this.sendDataWebhook(Events.PRESENCE_UPDATE, payload);
            }

            if (!settings?.groupsIgnore) {
              if (events['groups.upsert']) {
                const payload = events['groups.upsert'];
                this.groupHandler['groups.upsert'](payload);
              }

              if (events['groups.update']) {
                const payload = events['groups.update'];
                this.groupHandler['groups.update'](payload);
              }

              if (events['group-participants.update']) {
                const payload = events['group-participants.update'] as any;
                this.groupHandler['group-participants.update'](payload);
              }
            }

            if (events['chats.upsert']) {
              const payload = events['chats.upsert'];
              this.chatHandle['chats.upsert'](payload);
            }

            if (events['chats.update']) {
              const payload = events['chats.update'];
              this.chatHandle['chats.update'](payload);
            }

            if (events['chats.delete']) {
              const payload = events['chats.delete'];
              this.chatHandle['chats.delete'](payload);
            }

            if (events['contacts.upsert']) {
              const payload = events['contacts.upsert'];
              this.contactHandle['contacts.upsert'](payload);
            }

            if (events['contacts.update']) {
              const payload = events['contacts.update'];
              this.contactHandle['contacts.update'](payload);
            }

            if (events[Events.LABELS_ASSOCIATION]) {
              const payload = events[Events.LABELS_ASSOCIATION];
              await this.labelHandle[Events.LABELS_ASSOCIATION](payload, database);
              return;
            }

            if (events[Events.LABELS_EDIT]) {
              const payload = events[Events.LABELS_EDIT];
              await this.labelHandle[Events.LABELS_EDIT](payload);
              return;
            }
          }
        } catch (error) {
          this.logger.error(error);
        }
      });
    });
  }

  private historySyncNotification(msg: proto.Message.IHistorySyncNotification) {
    const instance: InstanceDto = { instanceName: this.instance.name };

    if (
      this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
      this.localChatwoot?.enabled &&
      this.localChatwoot.importMessages &&
      this.isSyncNotificationFromUsedSyncType(msg)
    ) {
      if (msg.chunkOrder === 1) {
        this.chatwootService.startImportHistoryMessages(instance);
      }

      if (msg.progress === 100) {
        setTimeout(() => {
          this.chatwootService.importHistoryMessages(instance);
        }, 10000);
      }
    }

    return true;
  }

  private isSyncNotificationFromUsedSyncType(msg: proto.Message.IHistorySyncNotification) {
    return (
      (this.localSettings.syncFullHistory && msg?.syncType === 2) ||
      (!this.localSettings.syncFullHistory && msg?.syncType === 3)
    );
  }

  public async profilePicture(number: string) {
    const jid = createJid(number);

    try {
      const profilePictureUrl = await this.client.profilePictureUrl(jid, 'image');

      return { wuid: jid, profilePictureUrl };
    } catch {
      return { wuid: jid, profilePictureUrl: null };
    }
  }

  public async getLid(number: string) {
    const jid = createJid(number);

    if (!this.client?.signalRepository) {
      return { wuid: jid, lid: null };
    }

    try {
      const lid = await this.client.signalRepository.lidMapping.getLIDForPN(jid);
      return { wuid: jid, lid: lid || null };
    } catch (error) {
      console.error(`Failed to fetch LID for ${jid}:`, error);
      return { wuid: jid, lid: null };
    }
  }

  public async getStatus(number: string) {
    const jid = createJid(number);

    try {
      return { wuid: jid, status: (await this.client.fetchStatus(jid))[0]?.status };
    } catch {
      return { wuid: jid, status: null };
    }
  }

  public async fetchProfile(instanceName: string, number?: string) {
    const jid = number ? createJid(number) : this.client?.user?.id;

    const onWhatsapp = (await this.whatsappNumber({ numbers: [jid] }))?.shift();

    if (!onWhatsapp.exists) {
      throw new BadRequestException(onWhatsapp);
    }

    try {
      if (number) {
        const info = (await this.whatsappNumber({ numbers: [jid] }))?.shift();
        const picture = await this.profilePicture(info?.jid);
        const status = await this.getStatus(info?.jid);
        const business = await this.fetchBusinessProfile(info?.jid);

        return {
          wuid: info?.jid || jid,
          name: info?.name,
          numberExists: info?.exists,
          picture: picture?.profilePictureUrl,
          status: status?.status,
          isBusiness: business.isBusiness,
          email: business?.email,
          description: business?.description,
          website: business?.website?.shift(),
        };
      } else {
        const instanceNames = instanceName ? [instanceName] : null;
        const info: Instance = await waMonitor.instanceInfo(instanceNames);
        const business = await this.fetchBusinessProfile(jid);

        return {
          wuid: jid,
          name: info?.profileName,
          numberExists: true,
          picture: info?.profilePicUrl,
          status: info?.connectionStatus,
          isBusiness: business.isBusiness,
          email: business?.email,
          description: business?.description,
          website: business?.website?.shift(),
        };
      }
    } catch {
      return { wuid: jid, name: null, picture: null, status: null, os: null, isBusiness: false };
    }
  }

  public async offerCall({ number, isVideo, callDuration }: OfferCallDto) {
    const jid = createJid(number);

    try {
      // const call = await this.client.offerCall(jid, isVideo);
      // setTimeout(() => this.client.terminateCall(call.id, call.to), callDuration * 1000);

      // return call;
      return { id: '123', jid, isVideo, callDuration };
    } catch (error) {
      return error;
    }
  }
  public generateMessageID() {
    return {
      id: generateMessageIDV2(this.client.user?.id),
    };
  }

  private async generateLinkPreview(text: string): Promise<WAUrlInfo | false> {
    const userAgent = this.configService.get<Baileys>('BAILEYS')?.LINK_PREVIEW_USER_AGENT || 'googlebot';
    const preview = await generateLinkPreviewIfRequired(
      text,
      (url) =>
        getUrlInfo(url, {
          thumbnailWidth: DEFAULT_CONNECTION_CONFIG.linkPreviewImageThumbnailWidth,
          fetchOpts: { timeout: 3000, headers: { 'user-agent': userAgent } },
          uploadImage: this.client.waUploadToServer,
          logger: this.client.logger,
        }),
      this.client.logger,
    );
    return preview ?? false;
  }

  private async sendMessage(
    sender: string,
    message: any,
    mentions: any,
    linkPreview: any,
    quoted: any,
    messageId?: string,
    ephemeralExpiration?: number,
    contextInfo?: any,
    additionalNodes?: BinaryNode[],
    // participants?: GroupParticipant[],
  ) {
    sender = sender.toLowerCase();

    const option: any = { quoted };

    if (isJidGroup(sender)) {
      option.useCachedGroupMetadata = true;
      // if (participants)
      //   option.cachedGroupMetadata = async () => {
      //     return { participants: participants as GroupParticipant[] };
      //   };
    }

    if (ephemeralExpiration) option.ephemeralExpiration = ephemeralExpiration;

    // NOTE: NÃO DEVEMOS GERAR O messageId AQUI, SOMENTE SE VIER INFORMADO POR PARAMETRO. A GERAÇÃO ANTERIOR IMPEDE O WZAP DE IDENTIFICAR A SOURCE.
    if (messageId) option.messageId = messageId;

    if (message['viewOnceMessage'] || message['interactiveMessage'] || message['listMessage']) {
      const m = generateWAMessageFromContent(sender, message, {
        timestamp: new Date(),
        userJid: this.instance.wuid,
        messageId,
        quoted,
      });
      const id = await this.client.relayMessage(sender, message, {
        messageId,
        ...(additionalNodes?.length ? { additionalNodes } : {}),
      });
      m.key = { id: id, remoteJid: sender, participant: isPnUser(sender) ? sender : undefined, fromMe: true };
      for (const [key, value] of Object.entries(m)) {
        if (!value || (isArray(value) && value.length) === 0) {
          delete m[key];
        }
      }
      return m;
    }

    if (
      !message['audio'] &&
      !message['poll'] &&
      !message['sticker'] &&
      !message['conversation'] &&
      sender !== 'status@broadcast'
    ) {
      if (message['reactionMessage']) {
        return await this.client.sendMessage(
          sender,
          {
            react: { text: message['reactionMessage']['text'], key: message['reactionMessage']['key'] },
          } as unknown as AnyMessageContent,
          option as unknown as MiscMessageGenerationOptions,
        );
      }
    }

    if (contextInfo) {
      message['contextInfo'] = contextInfo;
    }

    if (message['conversation']) {
      return await this.client.sendMessage(
        sender,
        {
          text: message['conversation'],
          mentions,
          linkPreview: linkPreview,
          contextInfo: message['contextInfo'],
        } as unknown as AnyMessageContent,
        option as unknown as MiscMessageGenerationOptions,
      );
    }

    if (message['product']) {
      return await this.client.sendMessage(
        sender,
        message as unknown as AnyMessageContent,
        option as unknown as MiscMessageGenerationOptions,
      );
    }
    if (!message['audio'] && !message['poll'] && !message['sticker'] && sender != 'status@broadcast') {
      return await this.client.sendMessage(
        sender,
        {
          forward: { key: { remoteJid: this.instance.wuid, fromMe: true }, message },
          mentions,
          contextInfo: message['contextInfo'],
        },
        option as unknown as MiscMessageGenerationOptions,
      );
    }

    if (sender === 'status@broadcast') {
      let jidList;
      if (message['status'].option.allContacts) {
        const contacts = await this.prismaRepository.contact.findMany({
          where: { instanceId: this.instanceId, remoteJid: { not: { endsWith: '@g.us' } } },
        });

        jidList = contacts.map((contact) => contact.remoteJid);
      } else {
        jidList = message['status'].option.statusJidList;
      }

      const batchSize = 10;

      const batches = Array.from({ length: Math.ceil(jidList.length / batchSize) }, (_, i) =>
        jidList.slice(i * batchSize, i * batchSize + batchSize),
      );

      let msgId: string | null = null;

      let firstMessage: WAMessage;

      const firstBatch = batches.shift();

      if (firstBatch) {
        firstMessage = await this.client.sendMessage(
          sender,
          message['status'].content as unknown as AnyMessageContent,
          {
            backgroundColor: message['status'].option.backgroundColor,
            font: message['status'].option.font,
            statusJidList: firstBatch,
          } as unknown as MiscMessageGenerationOptions,
        );

        msgId = firstMessage.key.id;
      }

      if (batches.length === 0) return firstMessage;

      await Promise.allSettled(
        batches.map(async (batch) => {
          const messageSent = await this.client.sendMessage(
            sender,
            message['status'].content as unknown as AnyMessageContent,
            {
              backgroundColor: message['status'].option.backgroundColor,
              font: message['status'].option.font,
              statusJidList: batch,
              messageId: msgId,
            } as unknown as MiscMessageGenerationOptions,
          );

          return messageSent;
        }),
      );

      return firstMessage;
    }

    return await this.client.sendMessage(
      sender,
      message as unknown as AnyMessageContent,
      option as unknown as MiscMessageGenerationOptions,
    );
  }

  private async sendMessageWithTyping<T = proto.IMessage>(
    number: string,
    message: T,
    options?: Options,
    isIntegration = false,
    additionalNodes?: BinaryNode[],
  ) {
    const isWA = (await this.whatsappNumber({ numbers: [number] }))?.shift();

    if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast') && !isWA.jid.includes('@lid')) {
      throw new BadRequestException(isWA);
    }

    const sender = isWA.jid.toLowerCase();

    try {
      if (options?.delay) {
        this.logger.verbose(`Typing for ${options.delay}ms`);
        if (options.delay > 20000) {
          let remainingDelay = options.delay;
          while (remainingDelay > 20000) {
            await this.client.presenceSubscribe(sender);

            await this.client.sendPresenceUpdate((options.presence as WAPresence) ?? 'composing', sender);

            await delay(20000);

            await this.client.sendPresenceUpdate('paused', sender);

            remainingDelay -= 20000;
          }
          if (remainingDelay > 0) {
            await this.client.presenceSubscribe(sender);

            await this.client.sendPresenceUpdate((options.presence as WAPresence) ?? 'composing', sender);

            await delay(remainingDelay);

            await this.client.sendPresenceUpdate('paused', sender);
          }
        } else {
          await this.client.presenceSubscribe(sender);

          await this.client.sendPresenceUpdate((options.presence as WAPresence) ?? 'composing', sender);

          await delay(options.delay);

          await this.client.sendPresenceUpdate('paused', sender);
        }
      }

      const linkPreview =
        options?.linkPreview !== false && (message as any)?.conversation
          ? await this.generateLinkPreview((message as any).conversation)
          : false;

      let quoted: WAMessage;

      if (options?.quoted) {
        const m = options?.quoted;

        const msg = m?.message ? m : ((await this.getMessage(m.key, true)) as WAMessage);

        if (msg) {
          quoted = msg;
        }
      }

      let messageSent: WAMessage;

      let mentions: string[];
      let contextInfo: any;

      if (isJidGroup(sender)) {
        let group;
        try {
          const cache = this.configService.get<CacheConf>('CACHE');
          if (!cache.REDIS.ENABLED && !cache.LOCAL.ENABLED) group = await this.findGroup({ groupJid: sender }, 'inner');
          else group = await this.getGroupMetadataCache(sender);
          // group = await this.findGroup({ groupJid: sender }, 'inner');
        } catch {
          throw new NotFoundException('Group not found');
        }

        if (!group) {
          throw new NotFoundException('Group not found');
        }

        if (resolveMentionsEveryOne(options)) {
          mentions = group.participants.map((participant) => participant.id);
        } else if (options?.mentioned?.length) {
          mentions = options.mentioned.map((mention) => {
            const jid = createJid(mention);
            if (isJidGroup(jid)) {
              return null;
            }
            return jid;
          });
        }

        messageSent = await this.sendMessage(
          sender,
          message,
          mentions,
          linkPreview,
          quoted,
          options?.messageId ?? null,
          group?.ephemeralDuration,
          undefined,
          additionalNodes,
          // group?.participants,
        );
      } else {
        contextInfo = {
          mentionedJid: [],
          groupMentions: [],
          //expiration: 7776000,
          ephemeralSettingTimestamp: {
            low: Math.floor(Date.now() / 1000) - 172800,
            high: 0,
            unsigned: false,
          },
          disappearingMode: { initiator: 0 },
        };
        messageSent = await this.sendMessage(
          sender,
          message,
          mentions,
          linkPreview,
          quoted,
          options?.messageId ?? null,
          undefined,
          contextInfo,
          additionalNodes,
        );
      }

      if (Long.isLong(messageSent?.messageTimestamp)) {
        messageSent.messageTimestamp = messageSent.messageTimestamp?.toNumber();
      }

      const messageRaw = this.prepareMessage(messageSent) as any;

      const isMedia =
        messageSent?.message?.imageMessage ||
        messageSent?.message?.videoMessage ||
        messageSent?.message?.stickerMessage ||
        messageSent?.message?.ptvMessage ||
        messageSent?.message?.documentMessage ||
        messageSent?.message?.documentWithCaptionMessage ||
        messageSent?.message?.ptvMessage ||
        messageSent?.message?.audioMessage;

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled && !isIntegration) {
        this.chatwootService.eventWhatsapp(
          Events.SEND_MESSAGE,
          { instanceName: this.instance.name, instanceId: this.instanceId },
          messageRaw,
        );
      }

      if (this.configService.get<Openai>('OPENAI').ENABLED && (messageRaw as any)?.message?.audioMessage) {
        const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
          where: { instanceId: this.instanceId },
          include: { OpenaiCreds: true },
        });

        if (openAiDefaultSettings && openAiDefaultSettings.openaiCredsId && openAiDefaultSettings.speechToText) {
          (messageRaw.message as any).speechToText =
            `[audio] ${await this.openaiService.speechToText(messageRaw, this)}`;
        }
      }

      if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
        const msg = await this.prismaRepository.message.create({ data: messageRaw });

        if (isMedia && this.configService.get<S3>('S3').ENABLE) {
          await this.uploadMediaToS3(messageSent, messageRaw, msg.id);
        }
      }

      if (this.localWebhook.enabled) {
        if (isMedia && this.localWebhook.webhookBase64) {
          try {
            const buffer = await downloadMediaMessage(
              { key: messageRaw.key, message: messageRaw?.message },
              'buffer',
              {},
              { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
            );

            if (buffer) {
              messageRaw.message.base64 = buffer.toString('base64');
            } else {
              // retry to download media
              const buffer = await downloadMediaMessage(
                { key: messageRaw.key, message: messageRaw?.message },
                'buffer',
                {},
                { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
              );

              if (buffer) {
                messageRaw.message.base64 = buffer.toString('base64');
              }
            }
          } catch (error) {
            this.logger.error(['Error converting media to base64', error?.message]);
          }
        }
      }

      this.logger.verbose({ event: Events.SEND_MESSAGE, fromMe: messageRaw.key.fromMe === true });

      this.sendDataWebhook(Events.SEND_MESSAGE, messageRaw);

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled && isIntegration) {
        await chatbotController.emit({
          instance: { instanceName: this.instance.name, instanceId: this.instanceId },
          remoteJid: messageRaw.key.remoteJid,
          msg: messageRaw,
          pushName: messageRaw.pushName,
          isIntegration,
        });
      }

      return messageRaw;
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  // Instance Controller
  public async sendPresence(data: SendPresenceDto) {
    try {
      const { number } = data;

      const isWA = (await this.whatsappNumber({ numbers: [number] }))?.shift();

      if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast') && !isWA.jid.includes('@lid')) {
        throw new BadRequestException(isWA);
      }

      const sender = isWA.jid;

      if (data?.delay && data?.delay > 20000) {
        let remainingDelay = data?.delay;
        while (remainingDelay > 20000) {
          await this.client.presenceSubscribe(sender);

          await this.client.sendPresenceUpdate((data?.presence as WAPresence) ?? 'composing', sender);

          await delay(20000);

          await this.client.sendPresenceUpdate('paused', sender);

          remainingDelay -= 20000;
        }
        if (remainingDelay > 0) {
          await this.client.presenceSubscribe(sender);

          await this.client.sendPresenceUpdate((data?.presence as WAPresence) ?? 'composing', sender);

          await delay(remainingDelay);

          await this.client.sendPresenceUpdate('paused', sender);
        }
      } else {
        await this.client.presenceSubscribe(sender);

        await this.client.sendPresenceUpdate((data?.presence as WAPresence) ?? 'composing', sender);

        await delay(data?.delay);

        await this.client.sendPresenceUpdate('paused', sender);
      }

      return { presence: data.presence };
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  // Presence Controller
  public async setPresence(data: SetPresenceDto) {
    try {
      await this.client.sendPresenceUpdate(data.presence);

      return { presence: data.presence };
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  // Send Message Controller
  public async textMessage(data: SendTextDto, isIntegration = false) {
    const text = data.text;

    if (!text || text.trim().length === 0) {
      throw new BadRequestException('Text is required');
    }

    return await this.sendMessageWithTyping(
      data.number,
      { conversation: data.text },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
        messageId: data?.messageId,
      },
      isIntegration,
    );
  }

  public async productMessage(data: SendProductDto, isIntegration = false) {
    if (!data.productId || data.productId.trim().length === 0) {
      throw new BadRequestException('productId is required');
    }
    if (!data.businessOwnerJid || data.businessOwnerJid.trim().length === 0) {
      throw new BadRequestException('businessOwnerJid is required');
    }
    if (!data.productImage || data.productImage.trim().length === 0) {
      throw new BadRequestException('productImage is required');
    }

    const productImage = /^https?:\/\//i.test(data.productImage)
      ? await this.downloadMediaBuffer(data.productImage)
      : Buffer.from(data.productImage, 'base64');

    return await this.sendMessageWithTyping(
      data.number,
      {
        product: {
          productImage,
          productId: data.productId,
          title: data.title ?? '',
          description: data.description ?? '',
          currencyCode: data.currencyCode ?? 'USD',
          priceAmount1000: data.priceAmount1000 != null ? String(data.priceAmount1000) : undefined,
          retailerId: data.retailerId ?? '',
          url: data.url ?? '',
          productImageCount: data.productImageCount ?? 1,
        },
        businessOwnerJid: data.businessOwnerJid,
        caption: data.caption ?? '',
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
      },
      isIntegration,
    );
  }
  public async pollMessage(data: SendPollDto) {
    return await this.sendMessageWithTyping(
      data.number,
      { poll: { name: data.name, selectableCount: data.selectableCount, values: data.values } },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
        messageId: data?.messageId,
      },
    );
  }

  private async formatStatusMessage(status: StatusMessage) {
    if (!status.type) {
      throw new BadRequestException('Type is required');
    }

    if (!status.content) {
      throw new BadRequestException('Content is required');
    }

    if (status.allContacts) {
      const contacts = await this.prismaRepository.contact.findMany({ where: { instanceId: this.instanceId } });

      if (!contacts.length) {
        throw new BadRequestException('Contacts not found');
      }

      status.statusJidList = contacts.filter((contact) => contact.pushName).map((contact) => contact.remoteJid);
    }

    if (!status.statusJidList?.length && !status.allContacts) {
      throw new BadRequestException('StatusJidList is required');
    }

    if (status.type === 'text') {
      if (!status.backgroundColor) {
        throw new BadRequestException('Background color is required');
      }

      if (!status.font) {
        throw new BadRequestException('Font is required');
      }

      return {
        content: { text: status.content },
        option: { backgroundColor: status.backgroundColor, font: status.font, statusJidList: status.statusJidList },
      };
    }
    if (status.type === 'image') {
      return {
        content: { image: await this.downloadMediaBuffer(status.content), caption: status.caption },
        option: { statusJidList: status.statusJidList },
      };
    }

    if (status.type === 'video') {
      return {
        content: { video: await this.downloadMediaBuffer(status.content), caption: status.caption },
        option: { statusJidList: status.statusJidList },
      };
    }

    if (status.type === 'audio') {
      const convert = await this.processAudioMp4(status.content);
      if (Buffer.isBuffer(convert)) {
        const result = {
          content: { audio: convert, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
          option: { statusJidList: status.statusJidList },
        };

        return result;
      } else {
        throw new InternalServerErrorException(convert);
      }
    }

    throw new BadRequestException('Type not found');
  }

  public async statusMessage(data: SendStatusDto, file?: any) {
    const mediaData: SendStatusDto = { ...data };

    if (file) mediaData.content = file.buffer.toString('base64');

    const status = await this.formatStatusMessage(mediaData);

    const statusSent = await this.sendMessageWithTyping('status@broadcast', { status });

    return statusSent;
  }

  private async downloadMediaStream(url: string): Promise<{ stream: Readable }> {
    const response = await axios.get(url, { responseType: 'stream', ...publicHttpAgents() });
    return { stream: response.data };
  }

  private async downloadMediaBuffer(url: string): Promise<Buffer> {
    const response = await axios.get(url, { responseType: 'arraybuffer', ...publicHttpAgents() });
    return Buffer.from(response.data);
  }

  private async prepareMediaMessage(mediaMessage: MediaMessage) {
    try {
      const type = mediaMessage.mediatype === 'ptv' ? 'video' : mediaMessage.mediatype;

      let mediaInput: any;
      if (mediaMessage.mediatype === 'image') {
        let imageBuffer: Buffer;
        if (isURL(mediaMessage.media)) {
          let config: any = { responseType: 'arraybuffer', ...publicHttpAgents() };

          if (this.localProxy?.enabled) {
            config = {
              ...config,
              httpsAgent: makeProxyAgent({
                host: this.localProxy.host,
                port: this.localProxy.port,
                protocol: this.localProxy.protocol,
                username: this.localProxy.username,
                password: this.localProxy.password,
              }),
            };
          }

          const response = await axios.get(mediaMessage.media, config);
          imageBuffer = Buffer.from(response.data, 'binary');
        } else {
          imageBuffer = Buffer.from(mediaMessage.media, 'base64');
        }

        mediaInput = await sharp(imageBuffer).jpeg().toBuffer();
        mediaMessage.fileName ??= 'image.jpg';
        mediaMessage.mimetype = 'image/jpeg';
      } else {
        mediaInput = isURL(mediaMessage.media)
          ? await this.downloadMediaStream(mediaMessage.media)
          : Buffer.from(mediaMessage.media, 'base64');
      }

      const prepareMedia = await prepareWAMessageMedia(
        {
          [type]: mediaInput,
        } as any,
        { upload: this.client.waUploadToServer },
      );

      const mediaType = mediaMessage.mediatype + 'Message';

      if (mediaMessage.mediatype === 'document' && !mediaMessage.fileName) {
        const regex = new RegExp(/.*\/(.+?)\./);
        const arrayMatch = regex.exec(mediaMessage.media);
        mediaMessage.fileName = arrayMatch[1];
      }

      if (mediaMessage.mediatype === 'image' && !mediaMessage.fileName) {
        mediaMessage.fileName = 'image.jpg';
      }

      if (mediaMessage.mediatype === 'video' && !mediaMessage.fileName) {
        mediaMessage.fileName = 'video.mp4';
      }

      let mimetype: string | false;

      if (mediaMessage.mimetype) {
        mimetype = mediaMessage.mimetype;
      } else {
        mimetype = mimeTypes.lookup(mediaMessage.fileName);

        if (!mimetype && isURL(mediaMessage.media)) {
          let config: any = { responseType: 'arraybuffer', ...publicHttpAgents() };

          if (this.localProxy?.enabled) {
            config = {
              ...config,
              httpsAgent: makeProxyAgent({
                host: this.localProxy.host,
                port: this.localProxy.port,
                protocol: this.localProxy.protocol,
                username: this.localProxy.username,
                password: this.localProxy.password,
              }),
            };
          }

          const response = await axios.get(mediaMessage.media, config);

          mimetype = response.headers['content-type'] as string;
        }
      }

      if (mediaMessage.mediatype === 'ptv') {
        prepareMedia[mediaType] = prepareMedia[type + 'Message'];
        mimetype = 'video/mp4';

        if (!prepareMedia[mediaType]) {
          throw new Error('Failed to prepare video message');
        }

        try {
          let mediaInput;
          if (isURL(mediaMessage.media)) {
            mediaInput = mediaMessage.media;
          } else {
            const mediaBuffer = Buffer.from(mediaMessage.media, 'base64');
            if (!mediaBuffer || mediaBuffer.length === 0) {
              throw new Error('Invalid media buffer');
            }
            mediaInput = mediaBuffer;
          }

          const duration = await getVideoDuration(mediaInput);
          if (!duration || duration <= 0) {
            throw new Error('Invalid media duration');
          }

          this.logger.verbose(`Video duration: ${duration} seconds`);
          prepareMedia[mediaType].seconds = duration;
        } catch (error) {
          this.logger.error('Error getting video duration:');
          this.logger.error(error);
          throw new Error(`Failed to get video duration: ${error.message}`);
        }
      }

      if (mediaMessage?.fileName) {
        mimetype = mimeTypes.lookup(mediaMessage.fileName).toString();
        if (mimetype === 'application/mp4') {
          mimetype = 'video/mp4';
        }
      }

      prepareMedia[mediaType].caption = mediaMessage?.caption;
      prepareMedia[mediaType].mimetype = mimetype;
      prepareMedia[mediaType].fileName = mediaMessage.fileName;

      if (mediaMessage.mediatype === 'video') {
        prepareMedia[mediaType].gifPlayback = mediaMessage.gifPlayback === true || mediaMessage.gifPlayback === 'true';

        if (mediaMessage.gifAttribution !== undefined) {
          const gifAttribution = Number(mediaMessage.gifAttribution);
          if (gifAttribution === 0 || gifAttribution === 1 || gifAttribution === 2) {
            prepareMedia[mediaType].gifAttribution = gifAttribution;
          }
        }
      }

      return generateWAMessageFromContent(
        '',
        { [mediaType]: { ...prepareMedia[mediaType] } },
        { userJid: this.instance.wuid },
      );
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException(error?.toString() || error);
    }
  }

  private async convertToWebP(image: string): Promise<Buffer> {
    try {
      let imageBuffer: Buffer;

      if (isBase64(image)) {
        const base64Data = image.replace(/^data:image\/(jpeg|png|gif);base64,/, '');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(image);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        let config: any = { responseType: 'arraybuffer', ...publicHttpAgents() };

        if (this.localProxy?.enabled) {
          config = {
            ...config,
            httpsAgent: makeProxyAgent({
              host: this.localProxy.host,
              port: this.localProxy.port,
              protocol: this.localProxy.protocol,
              username: this.localProxy.username,
              password: this.localProxy.password,
            }),
          };
        }

        const response = await axios.get(url, config);
        imageBuffer = Buffer.from(response.data, 'binary');
      }

      const isAnimated = this.isAnimated(image, imageBuffer);

      if (isAnimated) {
        return await sharp(imageBuffer, { animated: true }).webp({ quality: 80 }).toBuffer();
      } else {
        return await sharp(imageBuffer).webp().toBuffer();
      }
    } catch (error) {
      console.error('Erro ao converter a imagem para WebP:', error);
      throw error;
    }
  }

  private isAnimatedWebp(buffer: Buffer): boolean {
    if (buffer.length < 21) return false;

    // Only the extended format (VP8X) can animate, and it says so in its animation flag (0x02).
    return buffer.toString('ascii', 12, 16) === 'VP8X' && (buffer[20] & 0x02) !== 0;
  }

  private isAnimated(image: string, buffer: Buffer): boolean {
    const lowerCaseImage = image.toLowerCase();

    if (lowerCaseImage.includes('.gif')) return true;

    if (lowerCaseImage.includes('.webp')) return this.isAnimatedWebp(buffer);

    // Base64 input (or a URL without extension) has no name to look at: check the file signature instead.
    if (buffer.length >= 6 && buffer.toString('ascii', 0, 4) === 'GIF8') return true;
    if (
      buffer.length >= 12 &&
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return this.isAnimatedWebp(buffer);
    }

    return false;
  }

  public async mediaSticker(data: SendStickerDto, file?: any) {
    const mediaData: SendStickerDto = { ...data };

    if (file) mediaData.sticker = file.buffer.toString('base64');

    const convert = data?.notConvertSticker
      ? Buffer.from(data.sticker, 'base64')
      : await this.convertToWebP(data.sticker);
    const gifPlayback = data.sticker.includes('.gif');
    // WhatsApp only plays a sticker when the StickerMessage says it is animated.
    const isAnimated = this.isAnimatedWebp(convert);
    const result = await this.sendMessageWithTyping(
      data.number,
      { sticker: convert, gifPlayback, ...(isAnimated ? { isAnimated: true } : {}) },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
        messageId: data?.messageId,
      },
    );

    return result;
  }

  public async mediaMessage(data: SendMediaDto, file?: any, isIntegration = false) {
    const mediaData: SendMediaDto = normalizeFileName({ ...data });

    if (file) mediaData.media = file.buffer.toString('base64');

    const generate = await this.prepareMediaMessage(mediaData);

    const mediaSent = await this.sendMessageWithTyping(
      data.number,
      { ...generate.message },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
        messageId: data?.messageId,
      },
      isIntegration,
    );

    return mediaSent;
  }

  public async ptvMessage(data: SendPtvDto, file?: any, isIntegration = false) {
    const mediaData: SendMediaDto = {
      number: data.number,
      media: data.video,
      mediatype: 'ptv',
      delay: data?.delay,
      quoted: data?.quoted,
      mentionsEveryOne: data?.mentionsEveryOne,
      mentioned: data?.mentioned,
      messageId: data?.messageId,
    };

    if (file) mediaData.media = file.buffer.toString('base64');

    const generate = await this.prepareMediaMessage(mediaData);

    const mediaSent = await this.sendMessageWithTyping(
      data.number,
      { ...generate.message },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
        messageId: data?.messageId,
      },
      isIntegration,
    );

    return mediaSent;
  }

  public async processAudioMp4(audio: string) {
    let inputStream: PassThrough;

    if (isURL(audio)) {
      const response = await axios.get(audio, { responseType: 'stream' });
      inputStream = response.data;
    } else {
      const audioBuffer = Buffer.from(audio, 'base64');
      inputStream = new PassThrough();
      inputStream.end(audioBuffer);
    }

    return new Promise<Buffer>((resolve, reject) => {
      const ffmpegProcess = spawn(ffmpegPath.path, [
        '-i',
        'pipe:0',
        '-vn',
        '-ab',
        '128k',
        '-ar',
        '44100',
        '-f',
        'mp4',
        '-movflags',
        'frag_keyframe+empty_moov',
        'pipe:1',
      ]);

      const outputChunks: Buffer[] = [];
      let stderrData = '';

      ffmpegProcess.stdout.on('data', (chunk) => {
        outputChunks.push(chunk);
      });

      ffmpegProcess.stderr.on('data', (data) => {
        stderrData += data.toString();
        this.logger.verbose(`ffmpeg stderr: ${data}`);
      });

      ffmpegProcess.on('error', (error) => {
        console.error('Error in ffmpeg process', error);
        reject(error);
      });

      ffmpegProcess.on('close', (code) => {
        if (code === 0) {
          this.logger.verbose('Audio converted to mp4');
          const outputBuffer = Buffer.concat(outputChunks);
          resolve(outputBuffer);
        } else {
          this.logger.error(`ffmpeg exited with code ${code}`);
          this.logger.error(`ffmpeg stderr: ${stderrData}`);
          reject(new Error(`ffmpeg exited with code ${code}: ${stderrData}`));
        }
      });

      inputStream.pipe(ffmpegProcess.stdin);

      inputStream.on('error', (err) => {
        console.error('Error in inputStream', err);
        ffmpegProcess.stdin.end();
        reject(err);
      });
    });
  }

  public async processAudio(audio: string): Promise<Buffer> {
    const audioConverterConfig = this.configService.get<AudioConverter>('AUDIO_CONVERTER');
    if (audioConverterConfig.API_URL) {
      this.logger.verbose('Using audio converter API');
      const formData = new FormData();

      if (isURL(audio)) {
        formData.append('url', audio);
      } else {
        formData.append('base64', audio);
      }

      const { data } = await axios.post(audioConverterConfig.API_URL, formData, {
        headers: { ...formData.getHeaders(), apikey: audioConverterConfig.API_KEY },
      });

      if (!data.audio) {
        throw new InternalServerErrorException('Failed to convert audio');
      }

      this.logger.verbose('Audio converted');
      return Buffer.from(data.audio, 'base64');
    } else {
      let inputAudioStream: PassThrough;

      if (isURL(audio)) {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(audio);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        const config: any = { responseType: 'stream', ...publicHttpAgents() };

        const response = await axios.get(url, config);
        inputAudioStream = response.data.pipe(new PassThrough());
      } else {
        const audioBuffer = Buffer.from(audio, 'base64');
        inputAudioStream = new PassThrough();
        inputAudioStream.end(audioBuffer);
      }

      const isLpcm = isURL(audio) && /\.lpcm($|\?)/i.test(audio);

      return new Promise((resolve, reject) => {
        const outputAudioStream = new PassThrough();
        const chunks: Buffer[] = [];

        outputAudioStream.on('data', (chunk) => chunks.push(chunk));
        outputAudioStream.on('end', () => {
          const outputBuffer = Buffer.concat(chunks);
          resolve(outputBuffer);
        });

        outputAudioStream.on('error', (error) => {
          console.log('error', error);
          reject(error);
        });

        ffmpeg.setFfmpegPath(ffmpegPath.path);

        let command = ffmpeg(inputAudioStream);

        if (isLpcm) {
          this.logger.verbose('Detected LPCM input – applying raw PCM settings');
          command = command.inputFormat('s16le').inputOptions(['-ar', '24000', '-ac', '1']);
        }

        command
          .outputFormat('ogg')
          .noVideo()
          .audioCodec('libopus')
          .addOutputOptions('-avoid_negative_ts make_zero')
          .audioBitrate('48k')
          .audioFrequency(48000)
          .audioChannels(1)
          .outputOptions([
            '-write_xing',
            '0',
            '-compression_level',
            '10',
            '-application',
            'voip',
            '-fflags',
            '+bitexact',
            '-flags',
            '+bitexact',
            '-id3v2_version',
            '0',
            '-map_metadata',
            '-1',
            '-map_chapters',
            '-1',
            '-write_bext',
            '0',
          ])
          .pipe(outputAudioStream, { end: true })
          .on('error', function (error) {
            console.log('error', error);
            reject(error);
          });
      });
    }
  }

  public async audioWhatsapp(data: SendAudioDto, file?: any, isIntegration = false) {
    const mediaData: SendAudioDto = { ...data };

    if (file?.buffer) {
      mediaData.audio = file.buffer.toString('base64');
    } else if (!isURL(data.audio) && !isBase64(data.audio)) {
      console.error('Invalid file or audio source');
      throw new BadRequestException('File buffer, URL, or base64 audio is required');
    }

    if (!data?.encoding && data?.encoding !== false) {
      data.encoding = true;
    }

    if (data?.encoding) {
      const convert = await this.processAudio(mediaData.audio);

      if (Buffer.isBuffer(convert)) {
        // Baileys rc13 calcula seconds/waveform nativamente (getAudioDuration/getAudioWaveform via audio-decode) quando ausentes
        const messageContent = { audio: convert, ptt: true, mimetype: 'audio/ogg; codecs=opus' };

        const result = this.sendMessageWithTyping<AnyMessageContent>(
          data.number,
          messageContent as any,
          { presence: 'recording', delay: data?.delay, quoted: data?.quoted },
          isIntegration,
        );

        return result;
      } else {
        throw new InternalServerErrorException('Failed to convert audio');
      }
    }

    const audioBuffer = isURL(data.audio)
      ? await this.downloadMediaBuffer(data.audio)
      : Buffer.from(data.audio, 'base64');

    // Baileys computes seconds and waveform from the audio itself when they are missing.
    return await this.sendMessageWithTyping<AnyMessageContent>(
      data.number,
      {
        audio: audioBuffer,
        ptt: true,
        mimetype: 'audio/ogg; codecs=opus',
      },
      { presence: 'recording', delay: data?.delay, quoted: data?.quoted },
      isIntegration,
    );
  }

  private generateRandomId(length = 11) {
    const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
      result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
  }

  private toJSONString(button: Button): string {
    const toString = (obj: any) => JSON.stringify(obj);

    const json = {
      call: () => toString({ display_text: button.displayText, phone_number: button.phoneNumber }),
      reply: () => toString({ display_text: button.displayText, id: button.id }),
      copy: () => toString({ display_text: button.displayText, copy_code: button.copyCode }),
      url: () => toString({ display_text: button.displayText, url: button.url, merchant_url: button.url }),
      pix: () =>
        toString({
          currency: button.currency,
          total_amount: { value: 0, offset: 100 },
          reference_id: this.generateRandomId(),
          type: 'physical-goods',
          order: {
            status: 'pending',
            subtotal: { value: 0, offset: 100 },
            order_type: 'ORDER',
            items: [
              { name: '', amount: { value: 0, offset: 100 }, quantity: 0, sale_amount: { value: 0, offset: 100 } },
            ],
          },
          payment_settings: [
            {
              type: 'pix_static_code',
              pix_static_code: {
                merchant_name: button.name,
                key: button.key,
                key_type: this.mapKeyType.get(button.keyType),
              },
            },
          ],
          share_payment_status: false,
        }),
    };

    return json[button.type]?.() || '';
  }

  private readonly mapType = new Map<TypeButton, string>([
    ['reply', 'quick_reply'],
    ['copy', 'cta_copy'],
    ['url', 'cta_url'],
    ['call', 'cta_call'],
    ['pix', 'payment_info'],
  ]);

  private readonly mapKeyType = new Map<KeyType, string>([
    ['phone', 'PHONE'],
    ['email', 'EMAIL'],
    ['cpf', 'CPF'],
    ['cnpj', 'CNPJ'],
    ['random', 'EVP'],
  ]);

  public async buttonMessage(data: SendButtonsDto) {
    if (!data.buttons || data.buttons.length === 0) {
      throw new BadRequestException('At least one button is required');
    }

    const hasReplyButtons = data.buttons.some((btn) => btn.type === 'reply');
    const hasPixButton = data.buttons.some((btn) => btn.type === 'pix');
    const hasCTAButtons = data.buttons.some((btn) => btn.type === 'url' || btn.type === 'call' || btn.type === 'copy');

    /* =========================
     * REGRAS DE VALIDAÇÃO
     * ========================= */

    // Reply
    if (hasReplyButtons) {
      if (data.buttons.length > 3) {
        throw new BadRequestException('Maximum of 3 reply buttons allowed');
      }
      if (hasCTAButtons || hasPixButton) {
        throw new BadRequestException('Reply buttons cannot be mixed with CTA or PIX buttons');
      }
    }

    // PIX
    if (hasPixButton) {
      if (data.buttons.length > 1) {
        throw new BadRequestException('Only one PIX button is allowed');
      }
      if (hasReplyButtons || hasCTAButtons) {
        throw new BadRequestException('PIX button cannot be mixed with other button types');
      }

      const message: proto.IMessage = {
        interactiveMessage: {
          nativeFlowMessage: {
            buttons: [
              {
                name: this.mapType.get('pix'),
                buttonParamsJson: this.toJSONString(data.buttons[0]),
              },
            ],
            messageParamsJson: JSON.stringify({
              from: 'api',
              templateId: v4(),
            }),
          },
        },
      };

      return await this.sendMessageWithTyping(
        data.number,
        message,
        {
          delay: data?.delay,
          presence: 'composing',
          quoted: data?.quoted,
          mentionsEveryOne: data?.mentionsEveryOne,
          mentioned: data?.mentioned,
        },
        false,
        [buildInteractiveBizNode()],
      );
    }

    // CTA (url / call / copy)
    if (hasCTAButtons) {
      if (data.buttons.length > 2) {
        throw new BadRequestException('Maximum of 2 CTA buttons allowed');
      }
      if (hasReplyButtons) {
        throw new BadRequestException('CTA buttons cannot be mixed with reply buttons');
      }
    }

    /* =========================
     * HEADER (opcional)
     * ========================= */

    const generatedMedia = data?.thumbnailUrl
      ? await this.prepareMediaMessage({ mediatype: 'image', media: data.thumbnailUrl })
      : null;

    /* =========================
     * BOTÕES
     * ========================= */

    const buttons = data.buttons.map((btn) => ({
      name: this.mapType.get(btn.type),
      buttonParamsJson: this.toJSONString(btn),
    }));

    /* =========================
     * MENSAGEM FINAL
     * ========================= */

    const message: proto.IMessage = {
      interactiveMessage: {
        body: {
          text: (() => {
            let text = `*${data.title}*`;
            if (data?.description) {
              text += `\n\n${data.description}`;
            }
            return text;
          })(),
        },
        footer: data?.footer ? { text: data.footer } : undefined,
        header: generatedMedia?.message?.imageMessage
          ? {
              hasMediaAttachment: true,
              imageMessage: generatedMedia.message.imageMessage,
            }
          : undefined,
        nativeFlowMessage: {
          buttons,
          messageParamsJson: JSON.stringify({
            from: 'api',
            templateId: v4(),
          }),
        },
      },
    };

    return await this.sendMessageWithTyping(
      data.number,
      message,
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      false,
      [buildInteractiveBizNode()],
    );
  }

  public async locationMessage(data: SendLocationDto) {
    return await this.sendMessageWithTyping(
      data.number,
      {
        locationMessage: {
          degreesLatitude: data.latitude,
          degreesLongitude: data.longitude,
          name: data?.name,
          address: data?.address,
        },
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );
  }

  public async listMessage(data: SendListDto) {
    // Formato LEGADO (`listMessage` com listType SINGLE_SELECT) — funciona em Web, iOS e Android.
    // O formato moderno (interactiveMessage + nativeFlowMessage com single_select) só renderiza
    // em mobile recente; no WhatsApp Web/Desktop a mensagem chega vazia.
    const message: proto.IMessage = {
      listMessage: {
        title: data.title || '',
        description: data.description || '',
        buttonText: data.buttonText || 'Ver Menu',
        footerText: data.footerText || '',
        listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
        sections: (data.sections || []).map((section) => ({
          title: section.title || '',
          rows: (section.rows || []).map((row) => ({
            title: row.title || '',
            description: row.description || '',
            rowId: row.rowId || '',
          })),
        })),
      },
    };

    return await this.sendMessageWithTyping(
      data.number,
      message,
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      false,
      [buildListBizNode()],
    );
  }

  public async carouselMessage(data: SendCarouselDto) {
    if (!data.cards?.length) {
      throw new BadRequestException('At least one card is required');
    }
    if (data.cards.length > 10) {
      throw new BadRequestException('Maximum of 10 cards allowed');
    }

    for (const card of data.cards) {
      if (!card.buttons?.length) {
        throw new BadRequestException('Each card must have at least one button');
      }
      if (card.buttons.length > 3) {
        throw new BadRequestException('Maximum of 3 buttons per card');
      }
      if (card.buttons.some((b) => b.type === 'pix')) {
        throw new BadRequestException('PIX buttons are not supported in carousel');
      }
    }

    const buildCardButtons = (card: CarouselCard) =>
      card.buttons.map((btn) =>
        toNativeFlowButton(btn, {
          generateRandomId: this.generateRandomId.bind(this),
          mapKeyType: this.mapKeyType,
        }),
      );

    // Otimização iOS: 1 card sem imagem → nativeFlowMessage direto (sem carouselMessage wrapper)
    const isSingleNoImage = data.cards.length === 1 && !data.cards[0].imageUrl;

    let interactiveMessage: proto.Message.IInteractiveMessage;

    if (isSingleNoImage) {
      const card = data.cards[0];
      interactiveMessage = {
        body: { text: card.body },
        footer: card.footer ? { text: card.footer } : undefined,
        nativeFlowMessage: {
          buttons: buildCardButtons(card),
          messageParamsJson: JSON.stringify({ from: 'api', templateId: v4() }),
        },
      };
    } else {
      const cards = await Promise.all(
        data.cards.map(async (card) => {
          let header: proto.Message.InteractiveMessage.IHeader | undefined;
          if (card.imageUrl) {
            const prepared = await this.prepareMediaMessage({ mediatype: 'image', media: card.imageUrl });
            if (prepared?.message?.imageMessage) {
              header = { hasMediaAttachment: true, imageMessage: prepared.message.imageMessage };
            }
          }
          return {
            header,
            body: { text: card.body },
            footer: card.footer ? { text: card.footer } : undefined,
            nativeFlowMessage: { buttons: buildCardButtons(card) },
          } as proto.Message.IInteractiveMessage;
        }),
      );

      interactiveMessage = {
        body: { text: data.body },
        carouselMessage: { cards, messageVersion: 1 },
      };
    }

    const message: proto.IMessage = { interactiveMessage };

    return await this.sendMessageWithTyping(
      data.number,
      message,
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      false,
      [buildInteractiveBizNode()],
    );
  }

  public async contactMessage(data: SendContactDto) {
    const message: proto.IMessage = {};

    const vcard = (contact: ContactMessage) => {
      let result = 'BEGIN:VCARD\n' + 'VERSION:3.0\n' + `N:${contact.fullName}\n` + `FN:${contact.fullName}\n`;

      if (contact.organization) {
        result += `ORG:${contact.organization};\n`;
      }

      if (contact.email) {
        result += `EMAIL:${contact.email}\n`;
      }

      if (contact.url) {
        result += `URL:${contact.url}\n`;
      }

      if (!contact.wuid) {
        contact.wuid = createJid(contact.phoneNumber);
      }

      result += `item1.TEL;waid=${contact.wuid}:${contact.phoneNumber}\n` + 'item1.X-ABLabel:Celular\n' + 'END:VCARD';

      return result;
    };

    if (data.contact.length === 1) {
      message.contactMessage = { displayName: data.contact[0].fullName, vcard: vcard(data.contact[0]) };
    } else {
      message.contactsArrayMessage = {
        displayName: `${data.contact.length} contacts`,
        contacts: data.contact.map((contact) => {
          return { displayName: contact.fullName, vcard: vcard(contact) };
        }),
      };
    }

    return await this.sendMessageWithTyping(data.number, { ...message }, {});
  }

  /**
   * Loads a poll/event creation message from the database together with its messageSecret and resolves the JIDs
   * used for the message-secret encryption (see Baileys decryptPollVote / whatsmeow encryptMsgSecret).
   *
   * WhatsApp clients derive the key from the creator and sender in the LID domain when the chat uses LID
   * addressing; for messages sent by this account (including the self-chat) the own LID is used.
   */
  private async getMessageSecretContext(
    key: proto.IMessageKey,
    messageTypes: string[],
    jidMode: 'auto' | 'lid' | 'pn' = 'auto',
  ) {
    const stored = await this.prismaRepository.message.findFirst({
      where: { instanceId: this.instanceId, key: { path: jsonPath('id'), equals: key.id } },
    });

    if (!stored) {
      throw new NotFoundException('Mensagem não encontrada');
    }

    const storedKey = stored.key as proto.IMessageKey & { remoteJidAlt?: string; participantAlt?: string };
    const storedMessage = stored.message as Record<string, any>;
    const requestedJid = jidNormalizedUser(key.remoteJid);

    if (
      requestedJid !== jidNormalizedUser(storedKey.remoteJid) &&
      requestedJid !== jidNormalizedUser(storedKey.remoteJidAlt || '')
    ) {
      throw new BadRequestException('O remoteJid não corresponde à mensagem');
    }

    const messageType = messageTypes.find((type) => storedMessage?.[type]);
    if (!messageType) {
      throw new BadRequestException(`A mensagem não é do tipo ${messageTypes.join(' ou ')}`);
    }

    let secret: any = storedMessage?.messageContextInfo?.messageSecret;
    if (typeof secret === 'string') {
      secret = Buffer.from(secret, 'base64');
    } else if (secret?.type === 'Buffer' && Array.isArray(secret.data)) {
      secret = Buffer.from(secret.data);
    } else if (secret && !Buffer.isBuffer(secret)) {
      secret = Buffer.from(Object.values(secret) as number[]);
    }
    if (!Buffer.isBuffer(secret) || secret.length !== 32) {
      throw new BadRequestException('messageSecret não disponível para esta mensagem');
    }

    const ownLid = this.client.user?.lid ? jidNormalizedUser(this.client.user.lid) : undefined;
    const ownPn = jidNormalizedUser(this.client.user?.id || this.instance.wuid);
    const isGroup = isJidGroup(storedKey.remoteJid);
    const author = storedKey.fromMe ? undefined : isGroup ? storedKey.participant : storedKey.remoteJid;

    let useLid = storedKey.fromMe ? !!ownLid : String(author || '').endsWith('@lid');
    if (jidMode === 'lid') useLid = !!ownLid;
    if (jidMode === 'pn') useLid = false;

    let creatorJid: string;
    let senderJid: string;
    if (useLid) {
      senderJid = ownLid;
      creatorJid = storedKey.fromMe ? ownLid : jidNormalizedUser(author);
    } else {
      senderJid = ownPn;
      const authorPn = String(author || '').endsWith('@lid')
        ? storedKey.participantAlt || storedKey.remoteJidAlt || author
        : author;
      creatorJid = storedKey.fromMe ? ownPn : jidNormalizedUser(authorPn);
    }

    // Mirror the primary device: in LID-addressed chats (including the self-chat) both the creation key and the
    // relay target use the LID chat JID.
    let keyRemoteJid = storedKey.remoteJid;
    if (useLid && !isGroup && jidNormalizedUser(storedKey.remoteJid) === ownPn) {
      keyRemoteJid = ownLid;
    } else if (useLid && !isGroup && storedKey.remoteJidAlt?.endsWith('@lid')) {
      keyRemoteJid = storedKey.remoteJidAlt;
    }

    const creationKey: proto.IMessageKey = { remoteJid: keyRemoteJid, fromMe: !!storedKey.fromMe, id: storedKey.id };
    if (isGroup && storedKey.participant) {
      creationKey.participant = storedKey.participant;
    }

    return { storedKey, storedMessage, messageType, secret: secret as Buffer, creatorJid, senderJid, creationKey };
  }

  private encryptMessageSecretPayload(
    secret: Buffer,
    messageId: string,
    creatorJid: string,
    senderJid: string,
    useCase: 'Poll Vote' | 'Event Response',
    plaintext: Uint8Array,
  ) {
    const useCaseSecret = Buffer.concat([
      Buffer.from(messageId),
      Buffer.from(creatorJid),
      Buffer.from(senderJid),
      Buffer.from(useCase),
      Buffer.from([1]),
    ]);
    const baseKey = createHmac('sha256', Buffer.alloc(32)).update(secret).digest();
    const encKey = createHmac('sha256', baseKey).update(useCaseSecret).digest();
    const encIv = randomBytes(12);

    const cipher = createCipheriv('aes-256-gcm', encKey, encIv);
    cipher.setAAD(Buffer.from(`${messageId}\u0000${senderJid}`));
    const encPayload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

    return { encPayload, encIv };
  }

  public async pollVoteMessage(data: SendPollVoteDto) {
    const context = await this.getMessageSecretContext(
      data.key,
      ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3'],
      data.jidMode,
    );

    const poll = context.storedMessage[context.messageType];
    const optionNames: string[] = (poll.options || []).map((option: any) => option.optionName);
    const unknownOptions = (data.options || []).filter((option) => !optionNames.includes(option));
    if (unknownOptions.length) {
      throw new BadRequestException({
        error: 'Opção(ões) de enquete desconhecida(s)',
        unknown: unknownOptions,
        available: optionNames,
      });
    }

    const selectableCount = poll.selectableOptionsCount || 0;
    if (selectableCount && data.options.length > selectableCount) {
      throw new BadRequestException(`É possível selecionar no máximo ${selectableCount} opção(ões)`);
    }

    const plaintext = proto.Message.PollVoteMessage.encode({
      selectedOptions: data.options.map((option) => createHash('sha256').update(option).digest()),
    }).finish();
    const vote = this.encryptMessageSecretPayload(
      context.secret,
      context.storedKey.id,
      context.creatorJid,
      context.senderJid,
      'Poll Vote',
      plaintext,
    );

    const message: proto.IMessage = {
      pollUpdateMessage: {
        pollCreationMessageKey: context.creationKey,
        vote,
        metadata: {},
        senderTimestampMs: Date.now(),
      },
    };

    try {
      const messageId = await this.client.relayMessage(context.creationKey.remoteJid, message, {
        additionalAttributes: { type: 'poll' },
        // Same markers as a vote sent by the phone; without content_type the server acks but does not deliver the vote.
        additionalNodes: [{ tag: 'meta', attrs: { polltype: 'vote', content_type: 'add_on' } }],
      });

      this.logger.verbose(`Poll vote sent for poll ${context.storedKey.id}`);

      return {
        status: 'SENT',
        voteMessageId: messageId,
        poll: { id: context.storedKey.id, remoteJid: context.storedKey.remoteJid },
        options: data.options,
        crypto: { creator: context.creatorJid, voter: context.senderJid, keyRemoteJid: context.creationKey.remoteJid },
      };
    } catch (error) {
      this.logger.error(`Failed to send poll vote: ${error?.message || error}`);
      throw new BadRequestException('Falha ao enviar o voto na enquete', error?.message);
    }
  }

  public async eventResponseMessage(data: SendEventResponseDto) {
    const context = await this.getMessageSecretContext(data.key, ['eventMessage'], data.jidMode);

    const responseTypes = {
      going: proto.Message.EventResponseMessage.EventResponseType.GOING,
      not_going: proto.Message.EventResponseMessage.EventResponseType.NOT_GOING,
      maybe: proto.Message.EventResponseMessage.EventResponseType.MAYBE,
    };

    const plaintext = proto.Message.EventResponseMessage.encode({
      response: responseTypes[data.response],
      timestampMs: Date.now(),
      extraGuestCount: data.extraGuestCount || 0,
    }).finish();
    const encrypted = this.encryptMessageSecretPayload(
      context.secret,
      context.storedKey.id,
      context.creatorJid,
      context.senderJid,
      'Event Response',
      plaintext,
    );

    const message: proto.IMessage = {
      encEventResponseMessage: { eventCreationMessageKey: context.creationKey, ...encrypted },
    };

    try {
      const messageId = await this.client.relayMessage(context.creationKey.remoteJid, message, {
        additionalAttributes: { type: 'event' },
        additionalNodes: [{ tag: 'meta', attrs: { event_type: 'response' } }],
      });

      this.logger.verbose(`Event response sent for event ${context.storedKey.id}`);

      return {
        status: 'SENT',
        responseMessageId: messageId,
        event: { id: context.storedKey.id, remoteJid: context.storedKey.remoteJid },
        response: data.response,
        crypto: {
          creator: context.creatorJid,
          responder: context.senderJid,
          keyRemoteJid: context.creationKey.remoteJid,
        },
      };
    } catch (error) {
      this.logger.error(`Failed to send event response: ${error?.message || error}`);
      throw new BadRequestException('Falha ao enviar a resposta ao evento', error?.message);
    }
  }

  public async reactionMessage(data: SendReactionDto) {
    return await this.sendMessageWithTyping(data.key.remoteJid, {
      reactionMessage: { key: data.key, text: data.reaction },
    });
  }

  // Chat Controller
  public async whatsappNumber(data: WhatsAppNumberDto) {
    const jids: {
      groups: { number: string; jid: string }[];
      broadcast: { number: string; jid: string }[];
      users: { number: string; jid: string; name?: string }[];
    } = { groups: [], broadcast: [], users: [] };

    const onWhatsapp: OnWhatsAppDto[] = [];

    data.numbers.forEach((number) => {
      const jid = createJid(number);

      if (isJidNewsletter(jid)) {
        onWhatsapp.push(
          new OnWhatsAppDto(
            jid,
            true, // Newsletters are always valid
            number,
            undefined, // Can be fetched later if needed
            'newsletter', // Indicate it's a newsletter type
          ),
        );
        return;
      }

      if (isJidGroup(jid)) {
        jids.groups.push({ number, jid });
      } else if (jid === 'status@broadcast') {
        jids.broadcast.push({ number, jid });
      } else {
        jids.users.push({ number, jid });
      }
    });

    // BROADCAST
    onWhatsapp.push(...jids.broadcast.map(({ jid, number }) => new OnWhatsAppDto(jid, false, number)));

    // GROUPS
    const groups = await Promise.all(
      jids.groups.map(async ({ jid, number }) => {
        // Reuse the same metadata cache used by the send path. A fresh
        // groupMetadata request here added a redundant WhatsApp round-trip.
        const group = await this.getGroupMetadataCache(jid);

        if (!group) {
          return new OnWhatsAppDto(jid, false, number);
        }

        return new OnWhatsAppDto(group.id, true, number, group?.subject);
      }),
    );
    onWhatsapp.push(...groups);

    // USERS
    const contacts: any[] = await this.prismaRepository.contact.findMany({
      where: { instanceId: this.instanceId, remoteJid: { in: jids.users.map(({ jid }) => jid) } },
    });

    // Unified cache verification for all numbers (normal and LID)
    const numbersToVerify = jids.users.map(({ jid }) => jid.replace('+', ''));

    // Get all numbers from cache
    const cachedNumbers = await getOnWhatsappCache(numbersToVerify);

    // Separate numbers that are and are not in cache
    const cachedJids = new Set(cachedNumbers.flatMap((cached) => cached.jidOptions));
    const numbersNotInCache = numbersToVerify.filter((jid) => !cachedJids.has(jid));

    // Only call Baileys for normal numbers (@s.whatsapp.net) that are not in cache
    let verify: { jid: string; exists: boolean }[] = [];
    const normalNumbersNotInCache = numbersNotInCache.filter((jid) => !jid.includes('@lid'));

    if (normalNumbersNotInCache.length > 0) {
      this.logger.verbose(`Checking ${normalNumbersNotInCache.length} numbers via Baileys (not found in cache)`);
      verify = await this.client.onWhatsApp(...normalNumbersNotInCache);
    }

    const verifiedUsers = await Promise.all(
      jids.users.map(async (user) => {
        // Try to get from cache first (works for all: normal and LID)
        const cached = cachedNumbers.find((cached) => cached.jidOptions.includes(user.jid.replace('+', '')));

        if (cached) {
          return new OnWhatsAppDto(
            cached.remoteJid,
            true,
            user.number,
            contacts.find((c) => c.remoteJid === cached.remoteJid)?.pushName,
            cached.lid || (cached.remoteJid.includes('@lid') ? 'lid' : undefined),
          );
        }

        // If it's a LID number and not in cache, consider it valid
        if (user.jid.includes('@lid')) {
          return new OnWhatsAppDto(
            user.jid,
            true,
            user.number,
            contacts.find((c) => c.remoteJid === user.jid)?.pushName,
            'lid',
          );
        }

        // If not in cache and is a normal number, use Baileys verification
        let numberVerified: (typeof verify)[0] | null = null;

        // Brazilian numbers
        if (user.number.startsWith('55')) {
          const numberWithDigit =
            user.number.slice(4, 5) === '9' && user.number.length === 13
              ? user.number
              : `${user.number.slice(0, 4)}9${user.number.slice(4)}`;
          const numberWithoutDigit =
            user.number.length === 12 ? user.number : user.number.slice(0, 4) + user.number.slice(5);

          numberVerified = verify.find(
            (v) => v.jid === `${numberWithDigit}@s.whatsapp.net` || v.jid === `${numberWithoutDigit}@s.whatsapp.net`,
          );
        }

        // Mexican/Argentina numbers
        // Ref: https://faq.whatsapp.com/1294841057948784
        if (!numberVerified && (user.number.startsWith('52') || user.number.startsWith('54'))) {
          let prefix = '';
          if (user.number.startsWith('52')) {
            prefix = '1';
          }
          if (user.number.startsWith('54')) {
            prefix = '9';
          }

          const numberWithDigit =
            user.number.slice(2, 3) === prefix && user.number.length === 13
              ? user.number
              : `${user.number.slice(0, 2)}${prefix}${user.number.slice(2)}`;
          const numberWithoutDigit =
            user.number.length === 12 ? user.number : user.number.slice(0, 2) + user.number.slice(3);

          numberVerified = verify.find(
            (v) => v.jid === `${numberWithDigit}@s.whatsapp.net` || v.jid === `${numberWithoutDigit}@s.whatsapp.net`,
          );
        }

        if (!numberVerified) {
          numberVerified = verify.find((v) => v.jid === user.jid);
        }

        const numberJid = numberVerified?.jid || user.jid;

        return new OnWhatsAppDto(
          numberJid,
          !!numberVerified?.exists,
          user.number,
          contacts.find((c) => c.remoteJid === numberJid)?.pushName,
          undefined,
        );
      }),
    );

    // Combine results
    onWhatsapp.push(...verifiedUsers);

    // TODO: Salvar no cache apenas números que NÃO estavam no cache
    const numbersToCache = onWhatsapp.filter((user) => {
      if (!user.exists) return false;
      // Verifica se estava no cache usando jidOptions
      const cached = cachedNumbers?.find((cached) => cached.jidOptions.includes(user.jid.replace('+', '')));
      return !cached;
    });

    if (numbersToCache.length > 0) {
      this.logger.verbose(`Salvando ${numbersToCache.length} números no cache`);
      await saveOnWhatsappCache(
        numbersToCache.map((user) => ({
          remoteJid: user.jid,
          lid: user.lid === 'lid' ? 'lid' : undefined,
        })),
      );
    }

    return onWhatsapp;
  }

  public async markMessageAsRead(data: ReadMessageDto) {
    try {
      const keys: proto.IMessageKey[] = [];
      data.readMessages.forEach((read) => {
        if (!isJidBroadcast(read.remoteJid) && !isJidNewsletter(read.remoteJid)) {
          keys.push({ remoteJid: read.remoteJid, fromMe: read.fromMe, id: read.id });
        }
      });
      await this.client.readMessages(keys);
      return { message: 'Read messages', read: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Read messages fail', error.toString());
    }
  }

  public async markMessageAsPlayed(data: MarkMessageAsPlayedDto) {
    try {
      const keys: proto.IMessageKey[] = [];
      data.playedMessages.forEach((played) => {
        if (isJidGroup(played.remoteJid) || isPnUser(played.remoteJid)) {
          keys.push({ remoteJid: played.remoteJid, fromMe: played.fromMe, id: played.id });
        }
      });
      // Baileys exposes sendReceipts(keys, type) where type='played' triggers the
      // PLAYED ack (blue microphone). Used when an agent plays back an audio
      // message received from a contact, mirroring the contact's view in WhatsApp.
      await this.client.sendReceipts(keys, 'played');
      return { message: 'Played messages', played: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Mark messages as played fail', error.toString());
    }
  }

  public async getLastMessage(number: string) {
    const where: any = { key: { path: jsonPath('remoteJid'), equals: number }, instanceId: this.instanceId };

    const messages = await this.prismaRepository.message.findMany({
      where,
      orderBy: { messageTimestamp: 'desc' },
      take: 1,
    });

    if (messages.length === 0) {
      throw new NotFoundException('Messages not found');
    }

    let lastMessage = messages.pop();

    for (const message of messages) {
      if (message.messageTimestamp >= lastMessage.messageTimestamp) {
        lastMessage = message;
      }
    }

    return lastMessage as unknown as LastMessage;
  }

  public async archiveChat(data: ArchiveChatDto) {
    try {
      let last_message = data.lastMessage;
      let number = data.chat;

      if (!last_message && number) {
        last_message = await this.getLastMessage(number);
      } else {
        last_message = data.lastMessage;
        last_message.messageTimestamp = last_message?.messageTimestamp ?? Date.now();
        number = last_message?.key?.remoteJid;
      }

      if (!last_message || Object.keys(last_message).length === 0) {
        throw new NotFoundException('Last message not found');
      }

      await this.client.chatModify({ archive: data.archive, lastMessages: [last_message] }, createJid(number));

      return { chatId: number, archived: true };
    } catch (error) {
      throw new InternalServerErrorException({
        archived: false,
        message: ['An error occurred while archiving the chat. Open a calling.', error.toString()],
      });
    }
  }

  public async markChatUnread(data: MarkChatUnreadDto) {
    try {
      let last_message = data.lastMessage;
      let number = data.chat;

      if (!last_message && number) {
        last_message = await this.getLastMessage(number);
      } else {
        last_message = data.lastMessage;
        last_message.messageTimestamp = last_message?.messageTimestamp ?? Date.now();
        number = last_message?.key?.remoteJid;
      }

      if (!last_message || Object.keys(last_message).length === 0) {
        throw new NotFoundException('Last message not found');
      }

      await this.client.chatModify({ markRead: false, lastMessages: [last_message] }, createJid(number));

      return { chatId: number, markedChatUnread: true };
    } catch (error) {
      throw new InternalServerErrorException({
        markedChatUnread: false,
        message: ['An error occurred while marked unread the chat. Open a calling.', error.toString()],
      });
    }
  }

  public async deleteMessage(del: DeleteMessage) {
    try {
      const response = await this.client.sendMessage(del.remoteJid, { delete: del });
      if (response) {
        const messageId = response.message?.protocolMessage?.key?.id;
        if (messageId) {
          const isLogicalDeleted = configService.get<Database>('DATABASE').DELETE_DATA.LOGICAL_MESSAGE_DELETE;
          let message = await this.prismaRepository.message.findFirst({
            where: { instanceId: this.instanceId, key: { path: jsonPath('id'), equals: messageId } },
          });
          if (isLogicalDeleted) {
            if (!message) return response;
            const existingKey = typeof message?.key === 'object' && message.key !== null ? message.key : {};
            message = await this.prismaRepository.message.update({
              where: { id: message.id },
              data: { key: { ...existingKey, deleted: true }, status: 'DELETED' },
            });
            if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
              const messageUpdate: any = {
                messageId: message.id,
                keyId: messageId,
                remoteJid: response.key.remoteJid,
                fromMe: response.key.fromMe,
                participant: response.key?.participant,
                status: 'DELETED',
                instanceId: this.instanceId,
              };
              await this.prismaRepository.messageUpdate.create({ data: messageUpdate });
            }
          } else {
            if (!message) return response;
            await this.prismaRepository.message.deleteMany({ where: { id: message.id } });
          }
          this.sendDataWebhook(Events.MESSAGES_DELETE, {
            id: message.id,
            instanceId: message.instanceId,
            key: message.key,
            messageType: message.messageType,
            status: 'DELETED',
            source: message.source,
            messageTimestamp: message.messageTimestamp,
            pushName: message.pushName,
            participant: message.participant,
            message: message.message,
          });
        }
      }

      return response;
    } catch (error) {
      throw new InternalServerErrorException('Error while deleting message for everyone', error?.toString());
    }
  }

  public async mapMediaType(mediaType) {
    const map = {
      imageMessage: 'image',
      videoMessage: 'video',
      documentMessage: 'document',
      stickerMessage: 'sticker',
      audioMessage: 'audio',
      ptvMessage: 'video',
    };
    return map[mediaType] || null;
  }

  private async uploadMediaToS3(
    message: WAMessage,
    messageRaw: MediaMessagePayload,
    storedMessageId?: string,
  ): Promise<void> {
    const upload = this.storeMediaInS3(message, { ...messageRaw, message: { ...messageRaw.message } }, storedMessageId);

    try {
      const mediaUrl = await withTimeout(upload, S3_MEDIA_TIMEOUT_MS, 'S3 media upload');

      if (mediaUrl) {
        messageRaw.message.mediaUrl = mediaUrl;
      }
    } catch (error) {
      this.logger.error(['Error on upload file to minio', error?.message, error?.stack]);

      if (error instanceof TimeoutError) {
        upload.catch((late) =>
          this.logger.error(['Error on upload file to minio after timeout', late?.message, late?.stack]),
        );
      }
    }
  }

  private async storeMediaInS3(
    message: WAMessage,
    snapshot: MediaMessagePayload,
    storedMessageId?: string,
  ): Promise<string | undefined> {
    if (message.message?.videoMessage && !this.configService.get<S3>('S3').SAVE_VIDEO) {
      this.logger.warn('Video upload is disabled. Skipping video upload.');
      return;
    }

    if (!this.hasValidMediaContent(message)) {
      this.logger.warn('Message detected as media but contains no valid media content');
      return;
    }

    const media = await this.getBase64FromMediaMessage({ message } as getBase64FromMediaMessageDto, true);

    if (!media) {
      this.logger.verbose('No valid media to upload (messageContextInfo only), skipping MinIO');
      return;
    }

    const { buffer, mediaType, fileName, size } = media;
    const mimetype = mimeTypes.lookup(fileName).toString();
    const fullName = join(
      ...[this.instance.id, message.key.remoteJid, message.key.id, mediaType, fileName].map(toS3KeySegment),
    );

    const uploaded = await s3Service.uploadFile(fullName, buffer, size.fileLength?.low, { 'Content-Type': mimetype });

    if (uploaded instanceof Error) {
      throw uploaded;
    }

    if (storedMessageId) {
      await this.prismaRepository.media.create({
        data: {
          messageId: storedMessageId,
          instanceId: this.instanceId,
          type: mediaType,
          fileName: fullName,
          mimetype,
        },
      });
    }

    const mediaUrl = await s3Service.getObjectUrl(fullName);

    if (storedMessageId) {
      await this.prismaRepository.message.update({
        where: { id: storedMessageId },
        data: { ...snapshot, message: { ...snapshot.message, mediaUrl } } as Prisma.MessageUncheckedUpdateInput,
      });
    }

    return mediaUrl;
  }

  public async getBase64FromMediaMessage(data: getBase64FromMediaMessageDto, getBuffer = false) {
    try {
      const m = data?.message;
      const convertToMp4 = data?.convertToMp4 ?? false;

      const msg = m?.message ? m : ((await this.getMessage(m.key, true)) as proto.IWebMessageInfo);

      if (!msg?.message) {
        throw 'Message not found';
      }

      for (const subtype of MessageSubtype) {
        if (msg.message[subtype]?.message) {
          msg.message = msg.message[subtype].message;
        }
      }

      if (
        Object.keys(msg.message).length === 1 &&
        Object.prototype.hasOwnProperty.call(msg.message, 'messageContextInfo')
      ) {
        this.logger.verbose('Message contains only messageContextInfo, skipping media processing');
        return null;
      }

      let mediaMessage: any;
      let mediaType: string;

      if (msg.message?.templateMessage) {
        const template =
          msg.message.templateMessage.hydratedTemplate || msg.message.templateMessage.hydratedFourRowTemplate;

        for (const type of TypeMediaMessage) {
          if (template[type]) {
            mediaMessage = template[type];
            mediaType = type;
            msg.message = { [type]: { ...template[type], url: template[type].staticUrl } };
            break;
          }
        }

        if (!mediaMessage) {
          throw 'Template message does not contain a supported media type';
        }
      } else {
        for (const type of TypeMediaMessage) {
          mediaMessage = msg.message[type];
          if (mediaMessage) {
            mediaType = type;
            break;
          }
        }

        if (!mediaMessage) {
          throw 'The message is not of the media type';
        }
      }

      if (typeof mediaMessage['mediaKey'] === 'object') {
        msg.message[mediaType].mediaKey = Uint8Array.from(Object.values(mediaMessage['mediaKey']));
      }

      let buffer: Buffer;

      try {
        buffer = await downloadMediaMessage(
          { key: msg?.key, message: msg?.message },
          'buffer',
          {},
          { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
        );
      } catch {
        this.logger.error('Download Media failed, trying to retry in 5 seconds...');
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const mediaType = Object.keys(msg.message).find((key) => key.endsWith('Message'));
        if (!mediaType) throw new Error('Could not determine mediaType for fallback');

        try {
          const media = await downloadContentFromMessage(
            {
              mediaKey: msg.message?.[mediaType]?.mediaKey,
              directPath: msg.message?.[mediaType]?.directPath,
              url: `https://mmg.whatsapp.net${msg?.message?.[mediaType]?.directPath}`,
            },
            await this.mapMediaType(mediaType),
            {},
          );
          const chunks = [];
          for await (const chunk of media) {
            chunks.push(chunk);
          }
          buffer = Buffer.concat(chunks);
          this.logger.info('Download Media with downloadContentFromMessage was successful!');
        } catch (fallbackErr) {
          this.logger.error('Download Media with downloadContentFromMessage also failed!');
          throw fallbackErr;
        }
      }
      const typeMessage = getContentType(msg.message);

      const ext = mimeTypes.extension(mediaMessage?.['mimetype']);
      const fileName = mediaMessage?.['fileName'] || `${msg.key.id}.${ext}` || `${v4()}.${ext}`;

      if (convertToMp4 && typeMessage === 'audioMessage') {
        try {
          const convert = await this.processAudioMp4(buffer.toString('base64'));

          if (Buffer.isBuffer(convert)) {
            const result = {
              mediaType,
              fileName,
              caption: mediaMessage['caption'],
              size: {
                fileLength: mediaMessage['fileLength'],
                height: mediaMessage['height'],
                width: mediaMessage['width'],
              },
              mimetype: 'audio/mp4',
              base64: convert.toString('base64'),
              buffer: getBuffer ? convert : null,
            };

            return result;
          }
        } catch (error) {
          this.logger.error('Error converting audio to mp4:');
          this.logger.error(error);
          throw new BadRequestException('Failed to convert audio to MP4');
        }
      }

      return {
        mediaType,
        fileName,
        caption: mediaMessage['caption'],
        size: { fileLength: mediaMessage['fileLength'], height: mediaMessage['height'], width: mediaMessage['width'] },
        mimetype: mediaMessage['mimetype'],
        base64: buffer.toString('base64'),
        buffer: getBuffer ? buffer : null,
      };
    } catch (error) {
      this.logger.error('Error processing media message:');
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  public async fetchPrivacySettings() {
    const privacy = await this.client.fetchPrivacySettings();

    return {
      readreceipts: privacy.readreceipts,
      profile: privacy.profile,
      status: privacy.status,
      online: privacy.online,
      last: privacy.last,
      groupadd: privacy.groupadd,
    };
  }

  public async updatePrivacySettings(settings: PrivacySettingDto) {
    try {
      await this.client.updateReadReceiptsPrivacy(settings.readreceipts);
      await this.client.updateProfilePicturePrivacy(settings.profile);
      await this.client.updateStatusPrivacy(settings.status);
      await this.client.updateOnlinePrivacy(settings.online);
      await this.client.updateLastSeenPrivacy(settings.last);
      await this.client.updateGroupsAddPrivacy(settings.groupadd);

      this.reloadConnection();

      return {
        update: 'success',
        data: {
          readreceipts: settings.readreceipts,
          profile: settings.profile,
          status: settings.status,
          online: settings.online,
          last: settings.last,
          groupadd: settings.groupadd,
        },
      };
    } catch (error) {
      throw new InternalServerErrorException('Error updating privacy settings', error.toString());
    }
  }

  public async fetchBusinessProfile(number: string): Promise<NumberBusiness> {
    try {
      const jid = number ? createJid(number) : this.instance.wuid;

      const profile = await this.client.getBusinessProfile(jid);

      if (!profile) {
        const info = await this.whatsappNumber({ numbers: [jid] });

        return { isBusiness: false, message: 'Not is business profile', ...info?.shift() };
      }

      return { isBusiness: true, ...profile };
    } catch (error) {
      throw new InternalServerErrorException('Error updating profile name', error.toString());
    }
  }

  public async updateProfileName(name: string) {
    try {
      await this.client.updateProfileName(name);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating profile name', error.toString());
    }
  }

  public async updateContact(data: UpdateContactDto) {
    const jid = createJid(data.number);

    if (isJidGroup(jid) || isJidNewsletter(jid) || isJidBroadcast(jid)) {
      throw new BadRequestException('Only individual contacts can be updated');
    }

    let pnJid: string | null = null;
    let lidJid: string | null = null;

    if (isLidUser(jid)) {
      lidJid = jid;
    } else {
      const onWhatsapp = (await this.whatsappNumber({ numbers: [jid] }))?.shift();

      if (!onWhatsapp?.exists) {
        throw new BadRequestException(onWhatsapp);
      }

      if (isLidUser(onWhatsapp.jid)) {
        lidJid = onWhatsapp.jid;
      } else {
        pnJid = onWhatsapp.jid;
      }
    }

    const lidMapping = this.client.signalRepository.lidMapping;
    if (!pnJid) {
      const pn = await lidMapping.getPNForLID(lidJid);
      pnJid = pn ? jidNormalizedUser(pn) : isPnUser(jid) ? jid : null;
    }
    if (!lidJid) {
      const lid = await lidMapping.getLIDForPN(pnJid);
      lidJid = lid ? jidNormalizedUser(lid) : null;
    }

    if (!pnJid) {
      throw new BadRequestException(`No phone number is known for ${lidJid}`);
    }

    // Same shape the phone uses when it syncs a contact: the phone number JID
    // goes in the patch index and the LID travels inside the action.
    const contact: proto.SyncActionValue.IContactAction = { fullName: data.fullName };
    if (data.firstName) contact.firstName = data.firstName;
    if (lidJid) contact.lidJid = lidJid;
    if (data.saveOnPrimaryAddressbook !== undefined) {
      contact.saveOnPrimaryAddressbook = data.saveOnPrimaryAddressbook;
    }

    try {
      await this.client.addOrEditContact(pnJid, contact);
    } catch (error) {
      throw new InternalServerErrorException('Error updating contact', error.toString());
    }

    // emitOwnEvents is off, so Baileys will not echo this change back to us.
    await this.contactHandle['contacts.update']([{ id: pnJid, name: data.fullName }]);

    // Chats that arrived addressed to the LID keep their own contact row.
    if (lidJid && this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
      await this.prismaRepository.contact.updateMany({
        where: { remoteJid: lidJid, instanceId: this.instanceId },
        data: { pushName: data.fullName },
      });
    }

    return { update: 'success', remoteJid: pnJid, lid: lidJid, fullName: data.fullName };
  }

  public async updateProfileStatus(status: string) {
    try {
      await this.client.updateProfileStatus(status);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating profile status', error.toString());
    }
  }

  public async updateProfilePicture(picture: string) {
    try {
      let pic: WAMediaUpload;
      if (isURL(picture)) {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(picture);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        let config: any = { responseType: 'arraybuffer', ...publicHttpAgents() };

        if (this.localProxy?.enabled) {
          config = {
            ...config,
            httpsAgent: makeProxyAgent({
              host: this.localProxy.host,
              port: this.localProxy.port,
              protocol: this.localProxy.protocol,
              username: this.localProxy.username,
              password: this.localProxy.password,
            }),
          };
        }

        pic = (await axios.get(url, config)).data;
      } else if (isBase64(picture)) {
        pic = Buffer.from(picture, 'base64');
      } else {
        throw new BadRequestException('"profilePicture" must be a url or a base64');
      }

      await this.client.updateProfilePicture(this.instance.wuid, pic);

      this.reloadConnection();

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating profile picture', error.toString());
    }
  }

  public async removeProfilePicture() {
    try {
      await this.client.removeProfilePicture(this.instance.wuid);

      this.reloadConnection();

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error removing profile picture', error.toString());
    }
  }

  public async blockUser(data: BlockUserDto) {
    try {
      const { number } = data;

      const isWA = (await this.whatsappNumber({ numbers: [number] }))?.shift();

      if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast')) {
        throw new BadRequestException(isWA);
      }

      const sender = isWA.jid;

      await this.client.updateBlockStatus(sender, data.status);

      return { block: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error blocking user', error.toString());
    }
  }

  private async formatUpdateMessage(data: UpdateMessageDto) {
    try {
      if (!this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
        return data;
      }

      const msg: any = await this.getMessage(data.key, true);

      if (msg?.messageType === 'conversation' || msg?.messageType === 'extendedTextMessage') {
        return { text: data.text };
      }

      if (msg?.messageType === 'imageMessage') {
        return { image: msg?.message?.imageMessage, caption: data.text };
      }

      if (msg?.messageType === 'videoMessage') {
        return { video: msg?.message?.videoMessage, caption: data.text };
      }

      return null;
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  public async updateMessage(data: UpdateMessageDto) {
    const jid = createJid(data.number);

    const options = await this.formatUpdateMessage(data);

    if (!options) {
      this.logger.error('Message not compatible');
      throw new BadRequestException('Message not compatible');
    }

    try {
      const oldMessage: any = await this.getMessage(data.key, true);
      if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
        if (!oldMessage) throw new NotFoundException('Message not found');
        if (oldMessage?.key?.remoteJid !== jid) {
          throw new BadRequestException('RemoteJid does not match');
        }
        if (oldMessage?.messageTimestamp > Date.now() + 900000) {
          // 15 minutes in milliseconds
          throw new BadRequestException('Message is older than 15 minutes');
        }
      }

      const messageSent = await this.client.sendMessage(jid, { ...(options as any), edit: data.key });
      if (messageSent) {
        const editedMessage =
          messageSent?.message?.protocolMessage || messageSent?.message?.editedMessage?.message?.protocolMessage;

        if (editedMessage) {
          this.sendDataWebhook(Events.SEND_MESSAGE_UPDATE, editedMessage);
          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled)
            this.chatwootService.eventWhatsapp(
              'send.message.update',
              { instanceName: this.instance.name, instanceId: this.instance.id },
              editedMessage,
            );

          const messageId = messageSent.message?.protocolMessage?.key?.id;
          if (messageId && this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
            let message = await this.prismaRepository.message.findFirst({
              where: { key: { path: jsonPath('id'), equals: messageId } },
            });
            if (!message) throw new NotFoundException('Message not found');

            if (!(message.key.valueOf() as any).fromMe) {
              new BadRequestException('You cannot edit others messages');
            }
            if ((message.key.valueOf() as any)?.deleted) {
              new BadRequestException('You cannot edit deleted messages');
            }

            if (oldMessage.messageType === 'conversation' || oldMessage.messageType === 'extendedTextMessage') {
              oldMessage.message.conversation = data.text;
            } else {
              oldMessage.message[oldMessage.messageType].caption = data.text;
            }
            message = await this.prismaRepository.message.update({
              where: { id: message.id },
              data: {
                message: oldMessage.message,
                status: 'EDITED',
                messageTimestamp: Math.floor(Date.now() / 1000), // Convert to int32 by dividing by 1000 to get seconds
              },
            });

            if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
              const messageUpdate: any = {
                messageId: message.id,
                keyId: messageId,
                remoteJid: messageSent.key.remoteJid,
                fromMe: messageSent.key.fromMe,
                participant: messageSent.key?.participant,
                status: 'EDITED',
                instanceId: this.instanceId,
              };
              await this.prismaRepository.messageUpdate.create({ data: messageUpdate });
            }
          }
        }
      }

      return messageSent;
    } catch (error) {
      this.logger.error(error);
      throw error;
    }
  }

  public async fetchLabels(): Promise<LabelDto[]> {
    const labels = await this.prismaRepository.label.findMany({ where: { instanceId: this.instanceId } });

    return labels.map((label) => ({
      color: label.color,
      name: label.name,
      id: label.labelId,
      predefinedId: label.predefinedId,
    }));
  }

  public async syncLabels(): Promise<LabelDto[]> {
    const collector = {
      observedLabelState: false,
      labelsByChatId: new Map<string, Set<string>>(),
    };

    this.labelAssociationSnapshotCollector = collector;
    try {
      // The socket reads the version through its cached key store: a write to the raw auth state
      // leaves the cached version in place and the resync stays incremental.
      await this.client.authState.keys.set({ 'app-state-sync-version': { regular: null } });
      await this.client.resyncAppState(['regular'], true);

      await this.eventProcessingQueue.catch(() => undefined);

      if (collector.observedLabelState) {
        await this.replaceChatLabelsFromSnapshot(this.instanceId, collector.labelsByChatId);
      } else {
        this.logger.warn(
          'labels sync snapshot finished without label state mutations; keeping existing chat label projection',
        );
      }
    } finally {
      this.labelAssociationSnapshotCollector = undefined;
    }

    return this.fetchLabels();
  }

  private collectLabelAssociationSnapshot(data: { association: LabelAssociation; type: 'remove' | 'add' }) {
    const collector = this.labelAssociationSnapshotCollector;
    if (!collector) {
      return;
    }

    collector.observedLabelState = true;
    if (data.association.type !== 'label_jid') {
      return;
    }

    const chatId = data.association.chatId;
    const labelId = data.association.labelId;
    const labels = collector.labelsByChatId.get(chatId) ?? new Set<string>();

    if (data.type === 'add') {
      labels.add(labelId);
    } else {
      labels.delete(labelId);
    }

    if (labels.size) {
      collector.labelsByChatId.set(chatId, labels);
    } else {
      collector.labelsByChatId.delete(chatId);
    }
  }

  private async replaceChatLabelsFromSnapshot(instanceId: string, labelsByChatId: Map<string, Set<string>>) {
    await this.prismaRepository.$transaction(async (transaction) => {
      await transaction.chat.updateMany({
        where: { instanceId },
        data: { labels: [] },
      });

      for (const [chatId, labelSet] of labelsByChatId) {
        const labels = [...labelSet].sort();
        if (!labels.length) {
          continue;
        }

        await transaction.chat.upsert({
          where: {
            instanceId_remoteJid: {
              instanceId,
              remoteJid: chatId,
            },
          },
          update: { labels },
          create: {
            id: cuid(),
            instanceId,
            remoteJid: chatId,
            labels,
          },
        });
      }
    });
  }

  public async handleLabel(data: HandleLabelDto) {
    const whatsappContact = await this.whatsappNumber({ numbers: [data.number] });
    if (whatsappContact.length === 0) {
      throw new NotFoundException('Number not found');
    }
    const contact = whatsappContact[0];
    if (!contact.exists) {
      throw new NotFoundException('Number is not on WhatsApp');
    }

    try {
      if (data.action === 'add') {
        await this.client.addChatLabel(contact.jid, data.labelId);
        await this.addLabel(data.labelId, this.instanceId, contact.jid);

        return { numberJid: contact.jid, labelId: data.labelId, add: true };
      }
      if (data.action === 'remove') {
        await this.client.removeChatLabel(contact.jid, data.labelId);
        await this.removeLabel(data.labelId, this.instanceId, contact.jid);

        return { numberJid: contact.jid, labelId: data.labelId, remove: true };
      }
    } catch (error) {
      throw new BadRequestException(`Unable to ${data.action} label to chat`, error.toString());
    }
  }

  // Group
  private async updateGroupMetadataCache(groupJid: string, metadata?: GroupMetadata) {
    try {
      const cacheConf = this.configService.get<CacheConf>('CACHE');

      // Without a cache the fetched metadata would be thrown away, and each fetch counts against the rate limit.
      if (!((cacheConf?.REDIS?.ENABLED && cacheConf?.REDIS?.URI !== '') || cacheConf?.LOCAL?.ENABLED)) return null;

      const meta = metadata ?? (await this.client.groupMetadata(groupJid));

      await groupMetadataCache.set(groupJid, { timestamp: Date.now(), data: meta });

      return meta;
    } catch (error) {
      this.logger.error(error);
      return null;
    }
  }

  // A group the instance was removed from would otherwise keep answering as existing from the cache.
  private async syncGroupMetadataCache(update: { id: string; participants: unknown[]; action: string }) {
    const ownJids = [this.instance.wuid, this.client?.user?.id, this.client?.user?.lid]
      .filter(Boolean)
      .map((jid) => jidNormalizedUser(jid));
    const removedSelf =
      update.action === 'remove' &&
      update.participants.some((participant: any) =>
        [participant, participant?.id, participant?.phoneNumber, participant?.lid].some(
          (jid) => typeof jid === 'string' && ownJids.includes(jidNormalizedUser(jid)),
        ),
      );

    if (!removedSelf) return this.updateGroupMetadataCache(update.id);

    await groupMetadataCache.delete(update.id).catch((error) => this.logger.error(error));
  }

  private getGroupMetadataCache = async (groupJid: string) => {
    if (!isJidGroup(groupJid)) return null;

    const cacheConf = this.configService.get<CacheConf>('CACHE');

    if ((cacheConf?.REDIS?.ENABLED && cacheConf?.REDIS?.URI !== '') || cacheConf?.LOCAL?.ENABLED) {
      if (await groupMetadataCache?.has(groupJid)) {
        const meta = await groupMetadataCache.get(groupJid);

        if (Date.now() - meta.timestamp > 3600000) {
          await this.updateGroupMetadataCache(groupJid);
        }

        return meta.data;
      }

      return await this.updateGroupMetadataCache(groupJid);
    }

    return await this.findGroup({ groupJid }, 'inner');
  };

  public async createGroup(create: CreateGroupDto) {
    try {
      const participants = (await this.whatsappNumber({ numbers: create.participants }))
        .filter((participant) => participant.exists)
        .map((participant) => participant.jid);
      const { id } = await this.client.groupCreate(create.subject, participants);

      if (create?.description) {
        await this.client.groupUpdateDescription(id, create.description);
      }

      if (create?.promoteParticipants) {
        await this.updateGParticipant({ groupJid: id, action: 'promote', participants: participants });
      }

      const group = await this.client.groupMetadata(id);

      return group;
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException('Error creating group', error.toString());
    }
  }

  public async updateGroupPicture(picture: GroupPictureDto) {
    try {
      let pic: WAMediaUpload;
      if (isURL(picture.image)) {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(picture.image);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        let config: any = { responseType: 'arraybuffer', ...publicHttpAgents() };

        if (this.localProxy?.enabled) {
          config = {
            ...config,
            httpsAgent: makeProxyAgent({
              host: this.localProxy.host,
              port: this.localProxy.port,
              protocol: this.localProxy.protocol,
              username: this.localProxy.username,
              password: this.localProxy.password,
            }),
          };
        }

        pic = (await axios.get(url, config)).data;
      } else if (isBase64(picture.image)) {
        pic = Buffer.from(picture.image, 'base64');
      } else {
        throw new BadRequestException('"profilePicture" must be a url or a base64');
      }
      await this.client.updateProfilePicture(picture.groupJid, pic);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error update group picture', error.toString());
    }
  }

  public async updateGroupSubject(data: GroupSubjectDto) {
    try {
      await this.client.groupUpdateSubject(data.groupJid, data.subject);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating group subject', error.toString());
    }
  }

  public async updateGroupDescription(data: GroupDescriptionDto) {
    try {
      await this.client.groupUpdateDescription(data.groupJid, data.description);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating group description', error.toString());
    }
  }

  public async findGroup(id: GroupJid, reply: 'inner' | 'out' = 'out') {
    try {
      const group = await this.client.groupMetadata(id.groupJid);

      if (!group) {
        this.logger.error('Group not found');
        return null;
      }

      const picture = await this.profilePicture(group.id);

      return {
        id: group.id,
        subject: group.subject,
        subjectOwner: group.subjectOwner,
        subjectTime: group.subjectTime,
        pictureUrl: picture.profilePictureUrl,
        size: group.participants?.length ?? 0,
        creation: group.creation,
        owner: group.owner,
        desc: group.desc,
        descId: group.descId,
        restrict: group.restrict,
        announce: group.announce,
        participants: group.participants ?? [],
        isCommunity: group.isCommunity,
        isCommunityAnnounce: group.isCommunityAnnounce,
        linkedParent: group.linkedParent,
      };
    } catch (error) {
      if (reply === 'inner') {
        return;
      }
      throw new NotFoundException('Error fetching group', error.toString());
    }
  }

  public async fetchAllGroups(getParticipants: GetParticipant) {
    // groupFetchAllParticipating() can resolve to undefined/null (for example when the Baileys
    // store is not synced yet right after a reconnection), which made Object.values throw
    // "Cannot convert undefined or null to object".
    const allGroups = await this?.client?.groupFetchAllParticipating();
    const fetch = allGroups ? Object.values(allGroups) : [];

    let groups = [];
    for (const group of fetch) {
      if (!group) continue;

      const picture = await this.profilePicture(group.id);

      const result = {
        id: group.id,
        subject: group.subject,
        subjectOwner: group.subjectOwner,
        subjectTime: group.subjectTime,
        pictureUrl: picture?.profilePictureUrl,
        size: group.participants?.length ?? 0,
        creation: group.creation,
        owner: group.owner,
        desc: group.desc,
        descId: group.descId,
        restrict: group.restrict,
        announce: group.announce,
        isCommunity: group.isCommunity,
        isCommunityAnnounce: group.isCommunityAnnounce,
        linkedParent: group.linkedParent,
      };

      if (getParticipants.getParticipants == 'true') {
        result['participants'] = group.participants ?? [];
      }

      groups = [...groups, result];
    }

    return groups;
  }

  public async inviteCode(id: GroupJid) {
    try {
      const code = await this.client.groupInviteCode(id.groupJid);
      return { inviteUrl: `https://chat.whatsapp.com/${code}`, inviteCode: code };
    } catch (error) {
      throw new NotFoundException('No invite code', error.toString());
    }
  }

  public async inviteInfo(id: GroupInvite) {
    try {
      return await this.client.groupGetInviteInfo(id.inviteCode);
    } catch {
      throw new NotFoundException('No invite info', id.inviteCode);
    }
  }

  public async sendInvite(id: GroupSendInvite) {
    try {
      const inviteCode = await this.inviteCode({ groupJid: id.groupJid });

      const inviteUrl = inviteCode.inviteUrl;

      const numbers = id.numbers.map((number) => createJid(number));
      const description = id.description ?? '';

      const msg = `${description}\n\n${inviteUrl}`;

      const message = { conversation: msg };

      for await (const number of numbers) {
        await this.sendMessageWithTyping(number, message);
      }

      return { send: true, inviteUrl };
    } catch {
      throw new NotFoundException('No send invite');
    }
  }

  public async acceptInviteCode(id: AcceptGroupInvite) {
    try {
      const groupJid = await this.client.groupAcceptInvite(id.inviteCode);
      return { accepted: true, groupJid: groupJid };
    } catch (error) {
      throw new NotFoundException('Accept invite error', error.toString());
    }
  }

  public async revokeInviteCode(id: GroupJid) {
    try {
      const inviteCode = await this.client.groupRevokeInvite(id.groupJid);
      return { revoked: true, inviteCode };
    } catch (error) {
      throw new NotFoundException('Revoke error', error.toString());
    }
  }

  public async findParticipants(id: GroupJid) {
    try {
      const participants = (await this.client.groupMetadata(id.groupJid)).participants;
      const contacts = await this.prismaRepository.contact.findMany({
        where: { instanceId: this.instanceId, remoteJid: { in: participants.map((p) => p.id) } },
      });
      const parsedParticipants = participants.map((participant) => {
        const contact = contacts.find((c) => c.remoteJid === participant.id);
        return {
          ...participant,
          name: participant.name ?? contact?.pushName,
          imgUrl: participant.imgUrl ?? contact?.profilePicUrl,
        };
      });

      const usersContacts = parsedParticipants.filter((c) => c.id.includes('@s.whatsapp'));
      if (usersContacts) {
        await saveOnWhatsappCache(usersContacts.map((c) => ({ remoteJid: c.id })));
      }

      return { participants: parsedParticipants };
    } catch (error) {
      console.error(error);
      throw new NotFoundException('No participants', error.toString());
    }
  }

  public async updateGParticipant(update: GroupUpdateParticipantDto) {
    try {
      const participants = update.participants.map((p) => createJid(p));
      const updateParticipants = (await this.client.groupParticipantsUpdate(
        update.groupJid,
        participants,
        update.action,
      )) as any[];

      if (update.action === 'add' && update.inviteOnAddFailure) {
        const metadata = await this.client.groupMetadata(update.groupJid).catch(() => null);

        for (const participant of updateParticipants) {
          if (participant.status !== '403') {
            continue;
          }

          const addRequest = getBinaryNodeChild(participant.content, 'add_request');
          const inviteCode = addRequest?.attrs?.code;
          const inviteExpiration = addRequest?.attrs?.expiration;

          if (!inviteCode || !inviteExpiration) {
            participant.invite = {
              sent: false,
              reason: 'missing_add_request',
            };
            continue;
          }

          try {
            await this.sendGroupInviteV4({
              groupJid: update.groupJid,
              recipientJid: participant.jid,
              inviteCode,
              inviteExpiration,
              groupName: metadata?.subject ?? '',
              caption: update.inviteCaption,
            });

            participant.invite = {
              sent: true,
              code: inviteCode,
              expiration: inviteExpiration,
            };
          } catch (error) {
            this.logger.error([
              'Failed to send WhatsApp group invite',
              {
                groupJid: update.groupJid,
                participantJid: participant.jid,
                error: error?.message ?? error?.toString(),
                stack: error?.stack,
              },
            ]);

            participant.invite = {
              sent: false,
              reason: 'send_failed',
            };
          }
        }
      }

      return { updateParticipants: updateParticipants };
    } catch (error) {
      throw new BadRequestException('Error updating participants', error.toString());
    }
  }

  private async sendGroupInviteV4(data: {
    groupJid: string;
    recipientJid: string;
    inviteCode: string;
    inviteExpiration: string | number;
    groupName: string;
    caption?: string;
  }) {
    await this.sendMessageWithTyping(data.recipientJid, {
      groupInviteMessage: {
        groupJid: data.groupJid,
        inviteCode: data.inviteCode,
        inviteExpiration: Number(data.inviteExpiration),
        groupName: data.groupName,
        caption: data.caption ?? 'You have been invited to join this WhatsApp group.',
      },
    });
  }

  public async updateGSetting(update: GroupUpdateSettingDto) {
    try {
      const updateSetting = await this.client.groupSettingUpdate(update.groupJid, update.action);
      return { updateSetting: updateSetting };
    } catch (error) {
      throw new BadRequestException('Error updating setting', error.toString());
    }
  }

  public async updateMemberAddMode(update: GroupUpdateMemberAddModeDto) {
    try {
      await this.client.groupMemberAddMode(update.groupJid, update.mode);
      return { update: 'success', mode: update.mode };
    } catch (error) {
      throw new BadRequestException('Error updating member add mode', error.toString());
    }
  }

  public async toggleEphemeral(update: GroupToggleEphemeralDto) {
    try {
      await this.client.groupToggleEphemeral(update.groupJid, update.expiration);
      return { success: true };
    } catch (error) {
      throw new BadRequestException('Error updating setting', error.toString());
    }
  }

  public async leaveGroup(id: GroupJid) {
    try {
      await this.client.groupLeave(id.groupJid);
      await groupMetadataCache.delete(id.groupJid).catch((error) => this.logger.error(error));
      return { groupJid: id.groupJid, leave: true };
    } catch (error) {
      throw new BadRequestException('Unable to leave the group', error.toString());
    }
  }

  public async templateMessage() {
    throw new Error('Method not available in the Baileys service');
  }

  private deserializeMessageBuffers(obj: any): any {
    if (obj === null || obj === undefined) {
      return obj;
    }

    if (typeof obj === 'object' && !Array.isArray(obj) && !Buffer.isBuffer(obj)) {
      const keys = Object.keys(obj);
      const isIndexedObject = keys.every((key) => !isNaN(Number(key)));

      if (isIndexedObject && keys.length > 0) {
        const values = keys.sort((a, b) => Number(a) - Number(b)).map((key) => obj[key]);
        return new Uint8Array(values);
      }
    }

    // Is Buffer?, converter to Uint8Array
    if (Buffer.isBuffer(obj)) {
      return new Uint8Array(obj);
    }

    // Process arrays recursively
    if (Array.isArray(obj)) {
      return obj.map((item) => this.deserializeMessageBuffers(item));
    }

    // Process objects recursively
    if (typeof obj === 'object') {
      const converted: any = {};
      for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          converted[key] = this.deserializeMessageBuffers(obj[key]);
        }
      }
      return converted;
    }

    return obj;
  }

  private prepareMessage(message: WAMessage): Message {
    const keyAny = message.key as any;

    const content = unwrapEphemeral(message.message);

    const messageRaw: any = {
      key: {
        ...message.key,
        remoteJid: keyAny.remoteJid?.replace(/:.*$/, ''),
        participant: keyAny.participant?.replace(/:.*$/, ''),
      },
      pushName:
        message.pushName ||
        (message.key.fromMe
          ? 'Você'
          : message?.participant || (message.key?.participant ? message.key.participant.split('@')[0] : null)),
      message: this.deserializeMessageBuffers({ ...content }),
      messageType: getContentType(content),
      messageTimestamp: Long.isLong(message.messageTimestamp)
        ? message.messageTimestamp.toNumber()
        : (message.messageTimestamp as number),
      source: getDevice(keyAny.id),
      instanceId: this.instanceId,
      status: status[message.status],
      contextInfo: this.deserializeMessageBuffers(content?.messageContextInfo ?? message.message?.messageContextInfo),
    };

    if (!messageRaw.status && message.key.fromMe === false) {
      messageRaw.status = status[3]; // DELIVERED MESSAGE
    }

    if (messageRaw.message.extendedTextMessage) {
      const { stanzaId, quotedMessage } = messageRaw.message.extendedTextMessage.contextInfo ?? {};
      if (stanzaId) {
        messageRaw.contextInfo = { ...messageRaw.contextInfo, stanzaId, quotedMessage };
      }
      messageRaw.messageType = 'conversation';
      messageRaw.message.conversation = messageRaw.message.extendedTextMessage.text;
      delete messageRaw.message.extendedTextMessage;
    }

    if (messageRaw.message.documentWithCaptionMessage) {
      messageRaw.messageType = 'documentMessage';
      messageRaw.message.documentMessage = messageRaw.message.documentWithCaptionMessage.message.documentMessage;
      delete messageRaw.message.documentWithCaptionMessage;
    }

    const quotedMessage = messageRaw?.contextInfo?.quotedMessage;
    if (quotedMessage) {
      if (quotedMessage.extendedTextMessage) {
        quotedMessage.conversation = quotedMessage.extendedTextMessage.text;
        delete quotedMessage.extendedTextMessage;
      }

      if (quotedMessage.documentWithCaptionMessage) {
        quotedMessage.documentMessage = quotedMessage.documentWithCaptionMessage.message.documentMessage;
        delete quotedMessage.documentWithCaptionMessage;
      }
    }

    if (isJidNewsletter(message.key.remoteJid) && message.key.fromMe) {
      messageRaw.status = status[3]; // DELIVERED MESSAGE TO NEWSLETTER CHANNEL
    }

    return messageRaw;
  }

  private async syncChatwootLostMessages() {
    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
      const chatwootConfig = await this.findChatwoot();
      const prepare = (message: any) => this.prepareMessage(message);
      this.chatwootService.syncLostMessages({ instanceName: this.instance.name }, chatwootConfig, prepare);

      // Generate ID for this cron task and store in cache
      const cronId = cuid();
      const cronKey = `chatwoot:syncLostMessages`;
      await this.chatwootService.getCache()?.hSet(cronKey, this.instance.name, cronId);

      const task = cron.schedule('0,30 * * * *', async () => {
        // Check ID before executing (only if cache is available)
        const cache = this.chatwootService.getCache();
        if (cache) {
          const storedId = await cache.hGet(cronKey, this.instance.name);
          if (storedId && storedId !== cronId) {
            this.logger.info(`Stopping syncChatwootLostMessages cron - ID mismatch: ${cronId} vs ${storedId}`);
            task.stop();
            return;
          }
        }
        this.chatwootService.syncLostMessages({ instanceName: this.instance.name }, chatwootConfig, prepare);
      });
      task.start();
    }
  }

  private async updateMessagesReadedByTimestamp(remoteJid: string, timestamp?: number): Promise<number> {
    if (timestamp === undefined || timestamp === null) return 0;

    const provider = this.configService.get<Database>('DATABASE').PROVIDER;
    let result: number;

    if (provider === 'mysql') {
      // MySQL version
      result = await this.prismaRepository.$executeRaw`
        UPDATE Message
        SET status = ${status[4]}
        WHERE instanceId = ${this.instanceId}
        AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.remoteJid')) = ${remoteJid}
        AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.fromMe')) = 'false'
        AND messageTimestamp <= ${timestamp}
        AND (status IS NULL OR status = ${status[3]})
      `;
    } else {
      // PostgreSQL version
      result = await this.prismaRepository.$executeRaw`
        UPDATE "Message"
        SET "status" = ${status[4]}
        WHERE "instanceId" = ${this.instanceId}
        AND "key"->>'remoteJid' = ${remoteJid}
        AND ("key"->>'fromMe')::boolean = false
        AND "messageTimestamp" <= ${timestamp}
        AND ("status" IS NULL OR "status" = ${status[3]})
      `;
    }

    if (result) {
      if (result > 0) {
        this.updateChatUnreadMessages(remoteJid);
      }

      return result;
    }

    return 0;
  }

  private async updateChatUnreadMessages(remoteJid: string): Promise<number> {
    const provider = this.configService.get<Database>('DATABASE').PROVIDER;

    let unreadMessagesPromise: Promise<number>;

    if (provider === 'mysql') {
      // MySQL version
      unreadMessagesPromise = this.prismaRepository.$queryRaw`
        SELECT COUNT(*) as count FROM Message
        WHERE instanceId = ${this.instanceId}
        AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.remoteJid')) = ${remoteJid}
        AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.fromMe')) = 'false'
        AND status = ${status[3]}
      `.then((result: any[]) => Number(result[0]?.count) || 0);
    } else {
      // PostgreSQL version
      unreadMessagesPromise = this.prismaRepository.$queryRaw`
        SELECT COUNT(*)::int as count FROM "Message"
        WHERE "instanceId" = ${this.instanceId}
        AND "key"->>'remoteJid' = ${remoteJid}
        AND ("key"->>'fromMe')::boolean = false
        AND "status" = ${status[3]}
      `.then((result: any[]) => result[0]?.count || 0);
    }

    const [chat, unreadMessages] = await Promise.all([
      this.prismaRepository.chat.findFirst({ where: { remoteJid } }),
      unreadMessagesPromise,
    ]);

    if (chat && chat.unreadMessages !== unreadMessages) {
      await this.prismaRepository.chat.update({ where: { id: chat.id }, data: { unreadMessages } });
    }

    return unreadMessages;
  }

  private async addLabel(labelId: string, instanceId: string, chatId: string) {
    const id = cuid();
    const provider = this.configService.get<Database>('DATABASE').PROVIDER;

    if (provider === 'mysql') {
      // MySQL version - use INSERT ... ON DUPLICATE KEY UPDATE
      await this.prismaRepository.$executeRawUnsafe(
        `INSERT INTO Chat (id, instanceId, remoteJid, labels, createdAt, updatedAt)
         VALUES (?, ?, ?, JSON_ARRAY(?), NOW(), NOW())
         ON DUPLICATE KEY UPDATE
           labels = IF(
             JSON_CONTAINS(COALESCE(labels, JSON_ARRAY()), JSON_QUOTE(?)),
             labels,
             JSON_ARRAY_APPEND(COALESCE(labels, JSON_ARRAY()), '$', ?)
           ),
           updatedAt = NOW()`,
        id,
        instanceId,
        chatId,
        labelId,
        labelId,
        labelId,
      );
    } else {
      // PostgreSQL version
      await this.prismaRepository.$executeRawUnsafe(
        `INSERT INTO "Chat" ("id", "instanceId", "remoteJid", "labels", "createdAt", "updatedAt")
         VALUES ($4, $2, $3, to_jsonb(ARRAY[$1]::text[]), NOW(), NOW()) ON CONFLICT ("instanceId", "remoteJid")
       DO
        UPDATE
            SET "labels" = (
            SELECT to_jsonb(array_agg(DISTINCT elem))
            FROM (
            SELECT jsonb_array_elements_text("Chat"."labels") AS elem
            UNION
            SELECT $1::text AS elem
            ) sub
            ),
            "updatedAt" = NOW();`,
        labelId,
        instanceId,
        chatId,
        id,
      );
    }
  }

  private async removeLabel(labelId: string, instanceId: string, chatId: string) {
    const id = cuid();
    const provider = this.configService.get<Database>('DATABASE').PROVIDER;

    if (provider === 'mysql') {
      // MySQL version - use INSERT ... ON DUPLICATE KEY UPDATE
      await this.prismaRepository.$executeRawUnsafe(
        `INSERT INTO Chat (id, instanceId, remoteJid, labels, createdAt, updatedAt)
         VALUES (?, ?, ?, JSON_ARRAY(), NOW(), NOW())
         ON DUPLICATE KEY UPDATE
           labels = IF(
             JSON_CONTAINS(COALESCE(labels, JSON_ARRAY()), JSON_QUOTE(?)),
             JSON_REMOVE(labels, JSON_UNQUOTE(JSON_SEARCH(labels, 'one', ?, '!'))),
             COALESCE(labels, JSON_ARRAY())
           ),
           updatedAt = NOW()`,
        id,
        instanceId,
        chatId,
        labelId,
        labelId.replace(/[!%_]/g, '!$&'),
      );
    } else {
      // PostgreSQL version
      await this.prismaRepository.$executeRawUnsafe(
        `INSERT INTO "Chat" ("id", "instanceId", "remoteJid", "labels", "createdAt", "updatedAt")
         VALUES ($4, $2, $3, '[]'::jsonb, NOW(), NOW()) ON CONFLICT ("instanceId", "remoteJid")
       DO
        UPDATE
            SET "labels" = COALESCE (
            (
            SELECT jsonb_agg(elem)
            FROM jsonb_array_elements_text("Chat"."labels") AS elem
            WHERE elem <> $1
            ),
            '[]'::jsonb
            ),
            "updatedAt" = NOW();`,
        labelId,
        instanceId,
        chatId,
        id,
      );
    }
  }

  public async baileysOnWhatsapp(jid: string) {
    const response = await this.client.onWhatsApp(jid);

    return response;
  }

  public async baileysProfilePictureUrl(jid: string, type: 'image' | 'preview', timeoutMs: number) {
    const response = await this.client.profilePictureUrl(jid, type, timeoutMs);

    return response;
  }

  public async baileysAssertSessions(jids: string[]) {
    const response = await this.client.assertSessions(jids);

    return response;
  }

  public async baileysCreateParticipantNodes(jids: string[], message: proto.IMessage, extraAttrs: any) {
    const response = await this.client.createParticipantNodes(jids, message, extraAttrs);

    const convertedResponse = {
      ...response,
      nodes: response.nodes.map((node: any) => ({
        ...node,
        content: node.content?.map((c: any) => ({
          ...c,
          content: c.content instanceof Uint8Array ? Buffer.from(c.content).toString('base64') : c.content,
        })),
      })),
    };

    return convertedResponse;
  }

  public async baileysSendNode(stanza: any) {
    console.log('stanza', JSON.stringify(stanza));
    const response = await this.client.sendNode(stanza);

    return response;
  }

  public async baileysGetUSyncDevices(jids: string[], useCache: boolean, ignoreZeroDevices: boolean) {
    const response = await this.client.getUSyncDevices(jids, useCache, ignoreZeroDevices);

    return response;
  }

  public async baileysGenerateMessageTag() {
    const response = await this.client.generateMessageTag();

    return response;
  }

  public async baileysSignalRepositoryDecryptMessage(jid: string, type: 'pkmsg' | 'msg', ciphertext: string) {
    try {
      const ciphertextBuffer = Buffer.from(ciphertext, 'base64');

      const response = await this.client.signalRepository.decryptMessage({ jid, type, ciphertext: ciphertextBuffer });

      return response instanceof Uint8Array ? Buffer.from(response).toString('base64') : response;
    } catch (error) {
      this.logger.error('Error decrypting message:');
      this.logger.error(error);
      throw error;
    }
  }

  public async baileysGetAuthState() {
    const response = { me: this.client.authState.creds.me, account: this.client.authState.creds.account };

    return response;
  }

  //Business Controller
  public async fetchCatalog(instanceName: string, data: getCollectionsDto) {
    const jid = data.number ? createJid(data.number) : this.client?.user?.id;
    const limit = data.limit || 10;
    const cursor = null;

    const onWhatsapp = (await this.whatsappNumber({ numbers: [jid] }))?.shift();

    if (!onWhatsapp.exists) {
      throw new BadRequestException(onWhatsapp);
    }

    try {
      const info = (await this.whatsappNumber({ numbers: [jid] }))?.shift();
      const business = await this.fetchBusinessProfile(info?.jid);

      let catalog = await this.getCatalog({ jid: info?.jid, limit, cursor });
      let nextPageCursor = catalog.nextPageCursor;
      let nextPageCursorJson = nextPageCursor ? JSON.parse(atob(nextPageCursor)) : null;
      let pagination = nextPageCursorJson?.pagination_cursor
        ? JSON.parse(atob(nextPageCursorJson.pagination_cursor))
        : null;
      let fetcherHasMore = pagination?.fetcher_has_more === true ? true : false;

      let productsCatalog = catalog.products || [];
      let countLoops = 0;
      while (fetcherHasMore && countLoops < 4) {
        catalog = await this.getCatalog({ jid: info?.jid, limit, cursor: nextPageCursor });
        nextPageCursor = catalog.nextPageCursor;
        nextPageCursorJson = nextPageCursor ? JSON.parse(atob(nextPageCursor)) : null;
        pagination = nextPageCursorJson?.pagination_cursor
          ? JSON.parse(atob(nextPageCursorJson.pagination_cursor))
          : null;
        fetcherHasMore = pagination?.fetcher_has_more === true ? true : false;
        productsCatalog = [...productsCatalog, ...catalog.products];
        countLoops++;
      }

      return {
        wuid: info?.jid || jid,
        numberExists: info?.exists,
        isBusiness: business.isBusiness,
        catalogLength: productsCatalog.length,
        catalog: productsCatalog,
      };
    } catch (error) {
      console.log(error);
      return { wuid: jid, name: null, isBusiness: false };
    }
  }

  public async getCatalog({
    jid,
    limit,
    cursor,
  }: GetCatalogOptions): Promise<{ products: Product[]; nextPageCursor: string | undefined }> {
    try {
      jid = jid ? createJid(jid) : this.instance.wuid;

      const catalog = await this.client.getCatalog({ jid, limit: limit, cursor: cursor });

      if (!catalog) {
        return { products: undefined, nextPageCursor: undefined };
      }

      return catalog;
    } catch (error) {
      throw new InternalServerErrorException('Error getCatalog', error.toString());
    }
  }

  public async fetchCollections(instanceName: string, data: getCollectionsDto) {
    const jid = data.number ? createJid(data.number) : this.client?.user?.id;
    const limit = data.limit <= 20 ? data.limit : 20; //(tem esse limite, não sei porque)

    const onWhatsapp = (await this.whatsappNumber({ numbers: [jid] }))?.shift();

    if (!onWhatsapp.exists) {
      throw new BadRequestException(onWhatsapp);
    }

    try {
      const info = (await this.whatsappNumber({ numbers: [jid] }))?.shift();
      const business = await this.fetchBusinessProfile(info?.jid);
      const collections = await this.getCollections(info?.jid, limit);

      return {
        wuid: info?.jid || jid,
        name: info?.name,
        numberExists: info?.exists,
        isBusiness: business.isBusiness,
        collectionsLength: collections?.length,
        collections: collections,
      };
    } catch {
      return { wuid: jid, name: null, isBusiness: false };
    }
  }

  public async getCollections(jid?: string | undefined, limit?: number): Promise<CatalogCollection[]> {
    try {
      jid = jid ? createJid(jid) : this.instance.wuid;

      const result = await this.client.getCollections(jid, limit);

      if (!result) {
        return [{ id: undefined, name: undefined, products: [], status: undefined }];
      }

      return result.collections;
    } catch (error) {
      throw new InternalServerErrorException('Error getCatalog', error.toString());
    }
  }

  public async fetchMessages(query: Query<Message>) {
    const keyFilters = query?.where?.key as ExtendedIMessageKey;

    const timestampFilter = {};
    if (query?.where?.messageTimestamp) {
      if (query.where.messageTimestamp['gte'] && query.where.messageTimestamp['lte']) {
        timestampFilter['messageTimestamp'] = {
          gte: Math.floor(new Date(query.where.messageTimestamp['gte']).getTime() / 1000),
          lte: Math.floor(new Date(query.where.messageTimestamp['lte']).getTime() / 1000),
        };
      }
    }

    const count = await this.prismaRepository.message.count({
      where: {
        instanceId: this.instanceId,
        id: query?.where?.id,
        source: query?.where?.source,
        messageType: query?.where?.messageType,
        ...timestampFilter,
        AND: [
          keyFilters?.id ? { key: { path: jsonPath('id'), equals: keyFilters?.id } } : {},
          keyFilters?.fromMe != null ? { key: { path: jsonPath('fromMe'), equals: keyFilters?.fromMe } } : {},
          keyFilters?.participant ? { key: { path: jsonPath('participant'), equals: keyFilters?.participant } } : {},
          {
            OR: [
              keyFilters?.remoteJid ? { key: { path: jsonPath('remoteJid'), equals: keyFilters?.remoteJid } } : {},
              keyFilters?.remoteJidAlt
                ? { key: { path: jsonPath('remoteJidAlt'), equals: keyFilters?.remoteJidAlt } }
                : {},
            ],
          },
        ],
      },
    });

    if (!query?.offset) {
      query.offset = 50;
    }

    if (!query?.page) {
      query.page = 1;
    }

    const messages = await this.prismaRepository.message.findMany({
      where: {
        instanceId: this.instanceId,
        id: query?.where?.id,
        source: query?.where?.source,
        messageType: query?.where?.messageType,
        ...timestampFilter,
        AND: [
          keyFilters?.id ? { key: { path: jsonPath('id'), equals: keyFilters?.id } } : {},
          keyFilters?.fromMe != null ? { key: { path: jsonPath('fromMe'), equals: keyFilters?.fromMe } } : {},
          keyFilters?.participant ? { key: { path: jsonPath('participant'), equals: keyFilters?.participant } } : {},
          {
            OR: [
              keyFilters?.remoteJid ? { key: { path: jsonPath('remoteJid'), equals: keyFilters?.remoteJid } } : {},
              keyFilters?.remoteJidAlt
                ? { key: { path: jsonPath('remoteJidAlt'), equals: keyFilters?.remoteJidAlt } }
                : {},
            ],
          },
        ],
      },
      orderBy: { messageTimestamp: 'desc' },
      skip: query.offset * (query?.page === 1 ? 0 : (query?.page as number) - 1),
      take: query.offset,
      select: {
        id: true,
        key: true,
        pushName: true,
        messageType: true,
        message: true,
        messageTimestamp: true,
        instanceId: true,
        source: true,
        contextInfo: true,
        MessageUpdate: { select: { status: true } },
      },
    });

    const formattedMessages = messages.map((message) => {
      const messageKey = message.key as { fromMe: boolean; remoteJid: string; id: string; participant?: string };

      if (!message.pushName) {
        if (messageKey.fromMe) {
          message.pushName = 'Você';
        } else if (message.contextInfo) {
          const contextInfo = message.contextInfo as { participant?: string };
          if (contextInfo.participant) {
            message.pushName = contextInfo.participant.split('@')[0];
          } else if (messageKey.participant) {
            message.pushName = messageKey.participant.split('@')[0];
          }
        }
      }

      return message;
    });

    return {
      messages: {
        total: count,
        pages: Math.ceil(count / query.offset),
        currentPage: query.page,
        records: formattedMessages,
      },
    };
  }

  public async baileysDecryptPollVote(pollCreationMessageKey: proto.IMessageKey) {
    try {
      this.logger.verbose('Starting poll vote decryption process');

      // Buscar a mensagem de criação da enquete
      const pollCreationMessage = (await this.getMessage(pollCreationMessageKey, true)) as proto.IWebMessageInfo;

      if (!pollCreationMessage) {
        throw new NotFoundException('Poll creation message not found');
      }

      // Extrair opções da enquete
      const pollOptions =
        (pollCreationMessage.message as any)?.pollCreationMessage?.options ||
        (pollCreationMessage.message as any)?.pollCreationMessageV3?.options ||
        [];

      if (!pollOptions || pollOptions.length === 0) {
        throw new NotFoundException('Poll options not found');
      }

      // Recuperar chave de criptografia
      const pollMessageSecret = (await this.getMessage(pollCreationMessageKey)) as any;
      let pollEncKey = pollMessageSecret?.messageContextInfo?.messageSecret;

      if (!pollEncKey) {
        throw new NotFoundException('Poll encryption key not found');
      }

      // Normalizar chave de criptografia
      if (typeof pollEncKey === 'string') {
        pollEncKey = Buffer.from(pollEncKey, 'base64');
      } else if (pollEncKey?.type === 'Buffer' && Array.isArray(pollEncKey.data)) {
        pollEncKey = Buffer.from(pollEncKey.data);
      }

      if (Buffer.isBuffer(pollEncKey) && pollEncKey.length === 44) {
        pollEncKey = Buffer.from(pollEncKey.toString('utf8'), 'base64');
      }

      // Buscar todas as mensagens de atualização de votos
      const allPollUpdateMessages = await this.prismaRepository.message.findMany({
        where: {
          instanceId: this.instanceId,
          messageType: 'pollUpdateMessage',
        },
        select: {
          id: true,
          key: true,
          message: true,
          messageTimestamp: true,
        },
      });

      this.logger.verbose(`Found ${allPollUpdateMessages.length} pollUpdateMessage messages in database`);

      // Filtrar apenas mensagens relacionadas a esta enquete específica
      const pollUpdateMessages = allPollUpdateMessages.filter((msg) => {
        const pollUpdate = (msg.message as any)?.pollUpdateMessage;
        if (!pollUpdate) return false;

        const creationKey = pollUpdate.pollCreationMessageKey;
        if (!creationKey) return false;

        return (
          creationKey.id === pollCreationMessageKey.id &&
          jidNormalizedUser(creationKey.remoteJid || '') === jidNormalizedUser(pollCreationMessageKey.remoteJid || '')
        );
      });

      this.logger.verbose(`Filtered to ${pollUpdateMessages.length} matching poll update messages`);

      // Preparar candidatos de JID para descriptografia
      const creatorCandidates = [
        this.instance.wuid,
        this.client.user?.lid,
        pollCreationMessage.key.participant,
        (pollCreationMessage.key as any).participantAlt,
        pollCreationMessage.key.remoteJid,
        (pollCreationMessage.key as any).remoteJidAlt,
      ].filter(Boolean);

      const uniqueCreators = [...new Set(creatorCandidates.map((id) => jidNormalizedUser(id)))];

      // Processar votos
      const votesByUser = new Map<string, { timestamp: number; selectedOptions: string[]; voterJid: string }>();

      this.logger.verbose(`Processing ${pollUpdateMessages.length} poll update messages for decryption`);

      for (const pollUpdateMsg of pollUpdateMessages) {
        const pollVote = (pollUpdateMsg.message as any)?.pollUpdateMessage?.vote;
        if (!pollVote) continue;

        const key = pollUpdateMsg.key as any;
        const voterCandidates = [
          this.instance.wuid,
          this.client.user?.lid,
          key.participant,
          key.participantAlt,
          key.remoteJidAlt,
          key.remoteJid,
        ].filter(Boolean);

        const uniqueVoters = [...new Set(voterCandidates.map((id) => jidNormalizedUser(id)))];

        let selectedOptionNames: string[] = [];
        let successfulVoterJid: string | undefined;

        // Verificar se o voto já está descriptografado
        if (pollVote.selectedOptions && Array.isArray(pollVote.selectedOptions)) {
          const selectedOptions = pollVote.selectedOptions;
          this.logger.verbose('Vote already has selectedOptions, checking format');

          // Verificar se são strings (já descriptografado) ou buffers (precisa descriptografar)
          if (selectedOptions.length > 0 && typeof selectedOptions[0] === 'string') {
            // Já está descriptografado como nomes de opções
            selectedOptionNames = selectedOptions;
            successfulVoterJid = uniqueVoters[0];
            this.logger.verbose(
              `Using already decrypted vote: voter=${successfulVoterJid}, options=${selectedOptionNames.join(',')}`,
            );
          } else {
            // Está como hash, precisa converter para nomes
            selectedOptionNames = pollOptions
              .filter((option: any) => {
                const hash = createHash('sha256').update(option.optionName).digest();
                return selectedOptions.some((selected: any) => {
                  if (Buffer.isBuffer(selected)) {
                    return Buffer.compare(selected, hash) === 0;
                  }
                  return false;
                });
              })
              .map((option: any) => option.optionName);
            successfulVoterJid = uniqueVoters[0];
          }
        } else if (pollVote.encPayload && pollEncKey) {
          // Tentar descriptografar
          let decryptedVote: any = null;

          for (const creator of uniqueCreators) {
            for (const voter of uniqueVoters) {
              try {
                decryptedVote = decryptPollVote(pollVote, {
                  pollCreatorJid: creator,
                  pollMsgId: pollCreationMessage.key.id,
                  pollEncKey,
                  voterJid: voter,
                } as any);

                if (decryptedVote) {
                  successfulVoterJid = voter;
                  break;
                }
              } catch {
                // Continue tentando outras combinações
              }
            }
            if (decryptedVote) break;
          }

          if (decryptedVote && decryptedVote.selectedOptions) {
            // Converter hashes para nomes de opções
            selectedOptionNames = pollOptions
              .filter((option: any) => {
                const hash = createHash('sha256').update(option.optionName).digest();
                return decryptedVote.selectedOptions.some((selected: any) => {
                  if (Buffer.isBuffer(selected)) {
                    return Buffer.compare(selected, hash) === 0;
                  }
                  return false;
                });
              })
              .map((option: any) => option.optionName);

            this.logger.verbose(
              `Successfully decrypted vote for voter: ${successfulVoterJid}, creator: ${uniqueCreators[0]}`,
            );
          } else {
            this.logger.warn(`Failed to decrypt vote. Last error: Could not decrypt with any combination`);
            continue;
          }
        } else {
          this.logger.warn('Vote has no encPayload and no selectedOptions, skipping');
          continue;
        }

        if (selectedOptionNames.length > 0 && successfulVoterJid) {
          const normalizedVoterJid = jidNormalizedUser(successfulVoterJid);
          const existingVote = votesByUser.get(normalizedVoterJid);

          // Manter apenas o voto mais recente de cada usuário
          if (!existingVote || pollUpdateMsg.messageTimestamp > existingVote.timestamp) {
            votesByUser.set(normalizedVoterJid, {
              timestamp: pollUpdateMsg.messageTimestamp,
              selectedOptions: selectedOptionNames,
              voterJid: successfulVoterJid,
            });
          }
        }
      }

      // Agrupar votos por opção
      const results: Record<string, { votes: number; voters: string[] }> = {};

      // Inicializar todas as opções com zero votos
      pollOptions.forEach((option: any) => {
        results[option.optionName] = {
          votes: 0,
          voters: [],
        };
      });

      // Agregar votos
      votesByUser.forEach((voteData) => {
        voteData.selectedOptions.forEach((optionName) => {
          if (results[optionName]) {
            results[optionName].votes++;
            if (!results[optionName].voters.includes(voteData.voterJid)) {
              results[optionName].voters.push(voteData.voterJid);
            }
          }
        });
      });

      // Obter nome da enquete
      const pollName =
        (pollCreationMessage.message as any)?.pollCreationMessage?.name ||
        (pollCreationMessage.message as any)?.pollCreationMessageV3?.name ||
        'Enquete sem nome';

      // Calcular total de votos únicos
      const totalVotes = votesByUser.size;

      return {
        poll: {
          name: pollName,
          totalVotes,
          results,
        },
      };
    } catch (error) {
      this.logger.error(`Error decrypting poll votes: ${error}`);
      throw new InternalServerErrorException('Error decrypting poll votes', error.toString());
    }
  }

  public async fetchChannels(query: Query<Contact>) {
    const page = Number((query as any)?.page ?? 1);
    const limit = Number((query as any)?.limit ?? (query as any)?.rows ?? 50);
    const skip = (page - 1) * limit;

    const messages = await this.prismaRepository.message.findMany({
      where: {
        instanceId: this.instanceId,
        AND: [{ key: { path: jsonPath('remoteJid'), not: null } }],
      },
      orderBy: { messageTimestamp: 'desc' },
      select: {
        key: true,
        messageTimestamp: true,
      },
    });

    const channelMap = new Map<string, { remoteJid: string; pushName: undefined; lastMessageTimestamp: number }>();

    for (const msg of messages) {
      const key = msg.key as any;
      const remoteJid = key?.remoteJid as string | undefined;
      if (!remoteJid || !isJidNewsletter(remoteJid)) continue;

      if (!channelMap.has(remoteJid)) {
        channelMap.set(remoteJid, {
          remoteJid,
          pushName: undefined, // Push name is never stored for channels, so we set it as undefined
          lastMessageTimestamp: msg.messageTimestamp,
        });
      }
    }

    const allChannels = Array.from(channelMap.values());

    const total = allChannels.length;
    const pages = Math.ceil(total / limit);
    const records = allChannels.slice(skip, skip + limit);

    return {
      total,
      pages,
      currentPage: page,
      limit,
      records,
    };
  }
}
