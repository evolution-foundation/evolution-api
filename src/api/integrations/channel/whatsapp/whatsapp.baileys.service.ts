import { isDeepStrictEqual } from 'node:util';

import { getCollectionsDto } from '@api/dto/business.dto';
import { OfferCallDto } from '@api/dto/call.dto';
import {
  ArchiveChatDto,
  BlockUserDto,
  DeleteMessage,
  getBase64FromMediaMessageDto,
  LastMessage,
  MarkChatUnreadDto,
  NumberBusiness,
  OnWhatsAppDto,
  PrivacySettingDto,
  ReadMessageDto,
  RequestGroupHistoryDto,
  SendPresenceDto,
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
  GroupUpdateParticipantDto,
  GroupUpdateSettingDto,
} from '@api/dto/group.dto';
import { InstanceDto, SetPresenceDto } from '@api/dto/instance.dto';
import { HandleLabelDto, LabelDto } from '@api/dto/label.dto';
import {
  Button,
  ContactMessage,
  KeyType,
  MediaMessage,
  Metadata,
  Options,
  SendAlbumContainerDto,
  SendAlbumDto,
  SendAudioDto,
  SendButtonsDto,
  SendContactDto,
  SendListDto,
  SendLocationDto,
  SendMediaDto,
  SendPollDto,
  SendPtvDto,
  SendReactionDto,
  SendStatusDto,
  SendStickerDto,
  SendTextDto,
  StatusMessage,
  TypeButton,
} from '@api/dto/sendMessage.dto';
import { waitForChatwootDelivery } from '@api/integrations/channel/whatsapp/whatsapp-ingest-delivery';
import {
  ownerReadRunner,
  WHATSAPP_INGEST_CHATWOOT_WAIT_MS,
  WHATSAPP_MEDIA_DOWNLOAD_TIMED_OUT,
  WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS,
  whatsappIngestRunner,
} from '@api/integrations/channel/whatsapp/whatsapp-ingest-runner';
import {
  AvatarPicture,
  classifyProfilePictureError,
  reusableWhatsappUrl,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-avatar-sync';
import {
  assertWhatsappMentionParticipants,
  normalizeWhatsappJid,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-channel-mentions';
import {
  shouldEnrichChatwootContacts,
  shouldForwardChatwootMessageUpsert,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-contact-sync';
import { toCanonicalHistoryJid } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-sync';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import { isNativeRetransmission } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-native-source';
import {
  compactChatwootIngressContext,
  mergeChatwootIngressContext,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-ingress-scope';
import {
  isUsableArchiveMessageKey,
  resolveArchiveChatJid,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-native-guards';
import { outboundMediaPrefetch } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-media-prefetch';
import {
  buildWhatsAppReadCursor,
  newestOwnerReadRow,
  OwnerReadRow,
  selectOwnerReadRows,
  selectWhatsAppOwnerGroupReads,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-read-state';
import * as s3Service from '@api/integrations/storage/s3/libs/minio.server';
import { ProviderFiles } from '@api/provider/sessions';
import { PrismaRepository, Query } from '@api/repository/repository.service';
import { chatbotController, waMonitor } from '@api/server.module';
import { CacheService } from '@api/services/cache.service';
import { ChannelStartupService } from '@api/services/channel.service';
import { attachOutboundProvenance, OutboundMessageProvenance } from '@api/types/outbound-provenance';
import { Events, MessageSubtype, TypeMediaMessage, wa } from '@api/types/wa.types';
import { createHistorySyncAcquisitionKey, normalizeHistorySyncOwnerJid } from '@api/utils/history-sync-source';
import { CacheEngine } from '@cache/cacheengine';
import {
  AudioConverter,
  BaileysConfig,
  CacheConf,
  Chatwoot,
  ConfigService,
  configService,
  ConfigSessionPhone,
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
import { Instance, Message, Prisma } from '@prisma/client';
import { buildContactVcard } from '@utils/contact-vcard';
import { createJid } from '@utils/createJid';
import { fetchLatestWaWebVersion } from '@utils/fetchLatestWaWebVersion';
import { formatCaughtError } from '@utils/formatCaughtError';
import { waitAtMost } from '@utils/keyed-serial-runner';
import { makeProxyAgent, makeProxyAgentUndici } from '@utils/makeProxyAgent';
import { getOnWhatsappCache, saveOnWhatsappCache } from '@utils/onWhatsappCache';
import { status } from '@utils/renderStatus';
import { sendTelemetry } from '@utils/sendTelemetry';
import useMultiFileAuthStatePrisma from '@utils/use-multi-file-auth-state-prisma';
import { AuthStateProvider } from '@utils/use-multi-file-auth-state-provider-files';
import { useMultiFileAuthStateRedisDb } from '@utils/use-multi-file-auth-state-redis-db';
import { fitVarChar, replaceableWhatsappName, whatsappProfileName } from '@utils/whatsapp-contact-name';
import axios from 'axios';
import makeWASocket, {
  AnyMessageContent,
  BufferedEventData,
  BufferJSON,
  CatalogCollection,
  Chat,
  ConnectionState,
  Contact,
  decryptPollVote,
  DEFAULT_CACHE_TTLS,
  delay,
  DisconnectReason,
  downloadContentFromMessage,
  downloadMediaMessage,
  generateMessageIDV2,
  generateWAMessageFromContent,
  getAggregateVotesInPollMessage,
  GetCatalogOptions,
  getContentType,
  getDevice,
  GroupMetadata,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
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
  UserFacingSocketConfig,
  WABrowserDescription,
  WAMediaUpload,
  WAMessage,
  WAMessageKey,
  WAPresence,
  WASocket,
} from 'baileys';
import { Label } from 'baileys/lib/Types/Label';
import { LabelAssociation } from 'baileys/lib/Types/LabelAssociation';
import { spawn } from 'child_process';
import { isArray, isBase64, isURL } from 'class-validator';
import { createHash } from 'crypto';
import EventEmitter2 from 'eventemitter2';
import ffmpeg from 'fluent-ffmpeg';
import FormData from 'form-data';
import Long from 'long';
import mimeTypes from 'mime-types';
import NodeCache from 'node-cache';
import cron from 'node-cron';
import { release } from 'os';
import { join } from 'path';
import P from 'pino';
import qrcode, { QRCodeToDataURLOptions } from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import sharp from 'sharp';
import { PassThrough, Readable } from 'stream';
import { v4 } from 'uuid';

import { recordApiSentMessage } from './api-sent-messages';
import { BaileysMessageProcessor } from './baileysMessage.processor';
import { BaileysTransportOptions, buildBaileysTransportOptions } from './chatwoot-transport-options';
import { formatMediaPreparationErrorLog, resolveMediaMessageMetadata } from './media-message-metadata';
import { nativeForwardSource } from './native-forward-content';
import { expiredNativeMediaStatus, nativeMediaBytes, refreshExpiredNativeMedia } from './native-media-refresh';
import {
  LAST_WHATSAPP_PROVIDER_EDIT_TIMESTAMP,
  nativeWhatsappEditIdentity,
  NativeWhatsappEditQueue,
  nativeWhatsappEditVersion,
  normalizedWhatsappEdit,
  projectNativeWhatsappEdit,
  qualifyNativeWhatsappEditKey,
} from './normalized-whatsapp-edit';
import { persistNativeForwardMessage } from './persist-native-forward-message';
import { RecentOutboundMessages } from './recent-outbound-messages';
import { SendRecipientCache } from './send-recipient-cache';
import { StanzaTrace, traceBaileysLogger } from './stanza-trace';
import { useVoiceCallsBaileys } from './voiceCalls/useVoiceCallsBaileys';
import {
  ORIGINAL_WHATSAPP_TIMESTAMP,
  originalWhatsappTimestamp,
  whatsappEditAllowed,
} from './whatsapp-edit-restrictions';
import { EventStepQueue, eventStepStallMs } from './whatsapp-event-queue';
import {
  BAILEYS_OPENS_MESSAGE_ADDONS,
  decryptWhatsappSecretEdit,
  decryptWhatsappSecretReaction,
  encryptedWhatsappEdit,
  encryptedWhatsappReaction,
  liveEncryptedWhatsappEdit,
  liveEncryptedWhatsappReaction,
  plainWhatsappReaction,
} from './whatsapp-secret-edit';

export interface ExtendedIMessageKey extends proto.IMessageKey {
  remoteJidAlt?: string;
  participantAlt?: string;
  server_id?: string;
  isViewOnce?: boolean;
}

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

// Defense-in-depth group sender-key-memory reset interval (see refreshGroupSenderKey).
export const GROUP_SENDER_KEY_RESET_INTERVAL_MS = 10 * 60_000;

export class BaileysStartupService extends ChannelStartupService {
  private readonly nativeEditQueue = new NativeWhatsappEditQueue();
  // encReactionMessage envelopes Baileys will open and emit on messages.reaction (newer Baileys).
  private readonly encryptedReactionEnvelopes = new Map<string, { pushName?: string; messageTimestamp: number }>();
  private messageProcessor = new BaileysMessageProcessor();
  private readonly recentOutboundMessages = new RecentOutboundMessages();
  private readonly groupSenderKeyRepairs = new WeakMap<
    WASocket,
    Map<string, Promise<{ groupJid: string; participantCount: number; deviceCount: number; sessionCount: number }>>
  >();
  // Last defense-in-depth sender-key-memory reset per group, per socket.
  private groupSenderKeyResets?: WeakMap<WASocket, Map<string, number>>;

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
  private readonly msgRetryCounterCache = new NodeCache({
    stdTTL: DEFAULT_CACHE_TTLS.MSG_RETRY,
    checkperiod: 300,
    useClones: false,
  });
  private readonly userDevicesCache = new NodeCache({
    stdTTL: DEFAULT_CACHE_TTLS.USER_DEVICES,
    checkperiod: 60,
    useClones: false,
  });

  // Positive single-recipient resolutions for sends; cleared on every connection change.
  private sendRecipientCache?: SendRecipientCache<OnWhatsAppDto>;
  private get sendRecipients() {
    return (this.sendRecipientCache ??= new SendRecipientCache<OnWhatsAppDto>());
  }

  public resourceCacheStats() {
    return { devices: this.userDevicesCache.getStats().keys, retries: this.msgRetryCounterCache.getStats().keys };
  }
  private endSession = false;
  private historySyncFullRequestedForSocket = false;
  private logBaileys = this.configService.get<Log>('LOG').BAILEYS;

  // Diagnostic stanza trace for the 50-min status-ack stream errors (logging only).
  // On unless EVO_STANZA_TRACE=false.
  private stanzaTraceState: StanzaTrace | null = null;
  private stanzaTraceTimer: NodeJS.Timeout | null = null;
  private stanzaTraceEnabled(): boolean {
    return process.env.EVO_STANZA_TRACE !== 'false';
  }
  private stanzaTrace(): StanzaTrace {
    if (!this.stanzaTraceState) {
      this.stanzaTraceState = new StanzaTrace(this.instance?.name ?? 'unknown', (line) => this.logger.info(line));
      this.stanzaTraceTimer = setInterval(() => this.stanzaTraceState?.report(), 10 * 60_000);
      this.stanzaTraceTimer.unref?.();
    }
    return this.stanzaTraceState;
  }
  private clientGeneration = 0;

  // Cache TTL constants (in seconds)
  private readonly MESSAGE_CACHE_TTL_SECONDS = 5 * 60; // 5 minutes - avoid duplicate message processing
  private readonly UPDATE_CACHE_TTL_SECONDS = 30 * 60; // 30 minutes - avoid duplicate status updates

  public stateConnection: wa.StateConnection = { state: 'close' };

  public phoneNumber: string;

  public get connectionStatus() {
    return this.stateConnection;
  }

  public async logoutInstance() {
    this.messageProcessor.onDestroy();
    await this.client?.logout('Log out instance: ' + this.instanceName);

    this.client?.ws?.close();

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
      code: this.instance.qrcode?.code,
      base64: this.instance.qrcode?.base64,
      count: this.instance.qrcode?.count,
    };
  }

  private async connectionUpdate(
    { qr, connection, lastDisconnect }: Partial<ConnectionState>,
    clientGeneration = this.clientGeneration,
  ) {
    if (clientGeneration !== this.clientGeneration) {
      return;
    }

    if (qr) {
      if (this.instance.qrcode.count === this.configService.get<QrCode>('QRCODE').LIMIT) {
        this.sendDataWebhook(Events.QRCODE_UPDATED, {
          message: 'QR code limit reached, please login again',
          statusCode: DisconnectReason.badSession,
        });

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          this.chatwootService.eventWhatsapp(
            Events.QRCODE_UPDATED,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            { message: 'QR code limit reached, please login again', statusCode: DisconnectReason.badSession },
          );
        }

        this.sendDataWebhook(Events.CONNECTION_UPDATE, {
          instance: this.instance.name,
          state: 'refused',
          statusReason: DisconnectReason.connectionClosed,
          wuid: this.instance.wuid,
          profileName: await this.getProfileName(),
          profilePictureUrl: this.instance.profilePictureUrl,
        });

        this.endSession = true;

        return this.eventEmitter.emit('no.connection', this.instance.name);
      }

      this.instance.qrcode.count++;

      const color = this.configService.get<QrCode>('QRCODE').COLOR;

      const optsQrcode: QRCodeToDataURLOptions = {
        margin: 3,
        scale: 4,
        errorCorrectionLevel: 'H',
        color: { light: '#ffffff', dark: color },
      };

      if (this.phoneNumber) {
        await delay(1000);
        this.instance.qrcode.pairingCode = await this.client.requestPairingCode(this.phoneNumber);
      } else {
        this.instance.qrcode.pairingCode = null;
      }

      qrcode.toDataURL(qr, optsQrcode, (error, base64) => {
        if (error) {
          this.logger.error('Qrcode generate failed:' + error.toString());
          return;
        }

        this.instance.qrcode.base64 = base64;
        this.instance.qrcode.code = qr;

        this.sendDataWebhook(Events.QRCODE_UPDATED, {
          qrcode: { instance: this.instance.name, pairingCode: this.instance.qrcode.pairingCode, code: qr, base64 },
        });

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          this.chatwootService.eventWhatsapp(
            Events.QRCODE_UPDATED,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            {
              qrcode: { instance: this.instance.name, pairingCode: this.instance.qrcode.pairingCode, code: qr, base64 },
            },
          );
        }
      });

      qrcodeTerminal.generate(qr, { small: true }, (qrcode) =>
        this.logger.log(
          `\n{ instance: ${this.instance.name} pairingCode: ${this.instance.qrcode.pairingCode}, qrcodeCount: ${this.instance.qrcode.count} }\n` +
            qrcode,
        ),
      );

      await this.prismaRepository.instance.update({
        where: { id: this.instanceId },
        data: { connectionStatus: 'connecting' },
      });
    }

    if (connection) {
      this.sendRecipients.clear();
      this.stateConnection = {
        state: connection,
        statusReason: (lastDisconnect?.error as Boom)?.output?.statusCode ?? 200,
      };
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const codesToNotReconnect = [DisconnectReason.loggedOut, DisconnectReason.forbidden, 402, 406];
      const shouldReconnect = !codesToNotReconnect.includes(statusCode);
      if (shouldReconnect) {
        await this.connectToWhatsapp(this.phoneNumber);
      } else {
        this.sendDataWebhook(Events.STATUS_INSTANCE, {
          instance: this.instance.name,
          status: 'closed',
          disconnectionAt: new Date(),
          disconnectionReasonCode: statusCode,
          disconnectionObject: JSON.stringify(lastDisconnect),
        });

        await this.prismaRepository.instance.update({
          where: { id: this.instanceId },
          data: {
            connectionStatus: 'close',
            disconnectionAt: new Date(),
            disconnectionReasonCode: statusCode,
            disconnectionObject: JSON.stringify(lastDisconnect),
          },
        });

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
      this.instance.wuid = this.client.user.id.replace(/:\d+/, '');
      const currentOwnerJid = jidNormalizedUser(this.instance.wuid);
      this.instance.ownerJid = currentOwnerJid;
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

      await this.prismaRepository.instance.update({
        where: { id: this.instanceId },
        data: {
          ownerJid: this.instance.wuid,
          profileName: (await this.getProfileName()) as string,
          profilePicUrl: this.instance.profilePictureUrl,
          connectionStatus: 'open',
        },
      });

      const fullHistoryWasRequested = this.historySyncFullRequestedForSocket;
      await this.prepareHistorySyncLifecycle(this.instance.wuid);
      if (!fullHistoryWasRequested && this.historySyncFullRequestedForSocket) {
        this.logger.warn('WhatsApp source identity changed; reconnecting once for full history acquisition');
        this.client.end(new Error('WhatsApp history source identity changed'));
        return;
      }

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
        this.chatwootService.eventWhatsapp(
          Events.CONNECTION_UPDATE,
          { instanceName: this.instance.name, instanceId: this.instanceId },
          { instance: this.instance.name, status: 'open' },
        );
        this.syncChatwootLostMessages(this.historySyncFullRequestedForSocket);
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
    }
  }

  private async applyNativeWhatsappEdit(key: unknown, body: unknown, timestamp: number): Promise<void> {
    const edit = normalizedWhatsappEdit(key, body, timestamp);
    const rows = await this.prismaRepository.message.findMany({
      where: {
        instanceId: this.instanceId,
        AND: [
          { key: { path: ['id'], equals: edit.key.id } },
          { key: { path: ['fromMe'], equals: edit.key.fromMe } },
          {
            OR: [
              { key: { path: ['remoteJid'], equals: edit.key.remoteJid } },
              { key: { path: ['remoteJidAlt'], equals: edit.key.remoteJid } },
            ],
          },
        ],
      },
      take: 2,
    });
    if (rows.length !== 1) throw new Error('Native normalized edit source is missing or ambiguous');
    qualifyNativeWhatsappEditKey(rows[0].key as Record<string, any>, edit.key);
    const identity = nativeWhatsappEditIdentity(this.instanceId, { ...edit, key: rows[0].key as any });
    await this.nativeEditQueue.run(identity, async () => {
      const fresh = await this.prismaRepository.message.findMany({
        where: { id: rows[0].id, instanceId: this.instanceId },
        take: 2,
      });
      if (fresh.length !== 1 || !isDeepStrictEqual(fresh[0].key, rows[0].key))
        throw new Error('Native normalized edit source identity changed before persistence');
      const source = fresh[0];
      const sourceKey = source.key as Record<string, any>;
      qualifyNativeWhatsappEditKey(sourceKey, edit.key);
      if (source.contextInfo && (typeof source.contextInfo !== 'object' || Array.isArray(source.contextInfo)))
        throw new Error('Native normalized edit original context is unavailable');
      const context = (source.contextInfo || {}) as Record<string, any>;
      const lastEdit = context[LAST_WHATSAPP_PROVIDER_EDIT_TIMESTAMP];
      if (lastEdit !== undefined && (!Number.isSafeInteger(lastEdit) || lastEdit <= 0))
        throw new Error('Native normalized edit previous epoch is unavailable');
      if (Number.isSafeInteger(lastEdit) && edit.timestamp < lastEdit) return;
      const message = projectNativeWhatsappEdit(source.message as Record<string, any>, edit);
      const version = nativeWhatsappEditVersion(edit);
      const cacheKey = `native_edit_${createHash('sha256').update(identity).digest('hex')}`;
      if (
        (await this.baileysCache.get(cacheKey)) === version &&
        lastEdit === edit.timestamp &&
        isDeepStrictEqual(source.message, message)
      )
        return;
      const previous = await this.prismaRepository.messageUpdate.findFirst({
        where: { messageId: source.id, instanceId: this.instanceId, status: 'EDITED' },
      });
      const originalTimestamp = originalWhatsappTimestamp(source, !!previous || source.status === 'EDITED');
      if (!originalTimestamp) throw new Error('Native normalized edit original timestamp is unavailable');
      if (!isDeepStrictEqual(source.message, message) || !previous || lastEdit !== edit.timestamp) {
        await this.prismaRepository.$transaction(async (transaction) => {
          const saved = await transaction.message.updateMany({
            where: {
              id: source.id,
              instanceId: this.instanceId,
              key: { equals: source.key },
              message: { equals: source.message },
              // Prisma reads both SQL NULL and JSON null (inbound rows store the latter) as null.
              contextInfo: { equals: source.contextInfo ?? Prisma.AnyNull },
              messageTimestamp: source.messageTimestamp,
              status: source.status,
            },
            data: {
              message,
              contextInfo: {
                ...context,
                [ORIGINAL_WHATSAPP_TIMESTAMP]: originalTimestamp,
                [LAST_WHATSAPP_PROVIDER_EDIT_TIMESTAMP]: edit.timestamp,
              },
              status: 'EDITED',
            },
          });
          if (saved.count !== 1) throw new Error('Native normalized edit source changed before persistence');
          await transaction.messageUpdate.create({
            data: {
              fromMe: edit.key.fromMe,
              keyId: edit.key.id,
              remoteJid: sourceKey.remoteJid,
              status: 'EDITED',
              instanceId: this.instanceId,
              messageId: source.id,
            },
          });
        });
      }
      let destinationAcknowledged = false;
      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
        const result = await this.chatwootService.eventWhatsapp(
          'messages.edit',
          { instanceName: this.instance.name, instanceId: this.instanceId },
          { key: sourceKey, editedMessage: edit.message },
        );
        if (!(result as any)?.providerEditApplied)
          throw new Error('Native normalized edit Chatwoot ACK is unavailable');
        destinationAcknowledged = true;
      }
      const current = await this.prismaRepository.message.findMany({
        where: { id: source.id, instanceId: this.instanceId },
        take: 2,
      });
      if (
        current.length !== 1 ||
        !isDeepStrictEqual(current[0].key, source.key) ||
        current[0].messageTimestamp !== source.messageTimestamp ||
        !isDeepStrictEqual(current[0].message, message) ||
        (current[0].contextInfo as any)?.[LAST_WHATSAPP_PROVIDER_EDIT_TIMESTAMP] !== edit.timestamp
      )
        throw new Error('Native normalized edit source changed before ACK');
      await this.sendDataWebhook(Events.MESSAGES_EDITED, { key: sourceKey, editedMessage: edit.message });
      if (destinationAcknowledged) await this.baileysCache.set(cacheKey, version, this.UPDATE_CACHE_TTL_SECONDS);
    });
  }

  private async findAddonOriginal(targetId: string, remoteJid: string, fromMe?: boolean) {
    const originals = await this.prismaRepository.message.findMany({
      where: {
        instanceId: this.instanceId,
        AND: [
          { key: { path: ['id'], equals: targetId } },
          ...(fromMe === undefined ? [] : [{ key: { path: ['fromMe'], equals: fromMe } }]),
          {
            OR: [
              { key: { path: ['remoteJid'], equals: remoteJid } },
              { key: { path: ['remoteJidAlt'], equals: remoteJid } },
            ],
          },
        ],
      },
      take: 2,
    });
    if (originals.length !== 1) throw new Error('Encrypted add-on original is missing or ambiguous');
    return originals[0];
  }

  private ownWhatsappJids(): string[] {
    const user = this.client?.user as { id?: string; lid?: string } | undefined;
    return [user?.id, user?.lid, this.instance.wuid].filter((jid): jid is string => typeof jid === 'string');
  }

  // Older Baileys: open an encReactionMessage into the plain reactionMessage it stands for,
  // so the envelope then takes the plain reaction path (store + Chatwoot reaction).
  private async openEncryptedWhatsappReaction(received: WAMessage): Promise<Record<string, any>> {
    const encrypted = encryptedWhatsappReaction(received.message);
    const key = received.key as Record<string, any>;
    const targetId = encrypted?.targetMessageKey?.id;
    if (!targetId || typeof key?.remoteJid !== 'string') throw new Error('Encrypted reaction identity is unavailable');
    const original = await this.findAddonOriginal(targetId, key.remoteJid);
    return decryptWhatsappSecretReaction({
      envelopeKey: key,
      encrypted,
      original: { key: original.key as any, message: original.message as any },
      ownJids: this.ownWhatsappJids(),
    });
  }

  // Newer Baileys: it opened an encReactionMessage and emitted it on messages.reaction. Only
  // envelopes remembered by messages.upsert are taken; plain reactions already went that way.
  private async forwardOpenedWhatsappReactions(items: { key: WAMessageKey; reaction: any }[]): Promise<void> {
    for (const { key: target, reaction } of items || []) {
      const envelopeKey = reaction?.key as Record<string, any>;
      const envelope = envelopeKey?.id ? this.encryptedReactionEnvelopes.get(envelopeKey.id) : undefined;
      if (!envelope || !target?.id) continue;
      this.encryptedReactionEnvelopes.delete(envelopeKey.id);
      try {
        const original = await this.findAddonOriginal(target.id, envelopeKey.remoteJid);
        const reactionMessage = plainWhatsappReaction(envelopeKey, original.key as any, reaction);
        const messageRaw = this.prepareMessage({
          key: envelopeKey,
          message: { reactionMessage },
          messageTimestamp: envelope.messageTimestamp,
          pushName: envelope.pushName,
        } as any);
        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          const admitted = await this.chatwootService.admitWhatsappEvent(
            Events.MESSAGES_UPSERT,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            messageRaw,
          );
          await admitted?.delivery;
        }
        // After the envelope's own insert (same chat lane): store it as the reaction it is.
        await whatsappIngestRunner.run(`${this.instanceId}|${envelopeKey.remoteJid}`, async () => {
          await this.prismaRepository.message.updateMany({
            where: {
              instanceId: this.instanceId,
              messageType: 'encReactionMessage',
              key: { path: ['id'], equals: envelopeKey.id },
            },
            data: { message: messageRaw.message, messageType: 'reactionMessage' },
          });
        });
      } catch (error) {
        this.logger.warn(
          JSON.stringify({
            event: 'whatsapp_encrypted_reaction_unforwarded',
            instanceId: this.instanceId,
            reason: String((error as Error)?.message || error).slice(0, 120),
          }),
        );
      }
    }
  }

  // A secretEncryptedMessage edit (secretEncType MESSAGE_EDIT) carries the edit encrypted
  // with the original's messageSecret; open it and apply it like a plaintext edit.
  private async applyEncryptedWhatsappEdit(received: WAMessage): Promise<void> {
    const encrypted = encryptedWhatsappEdit(received.message);
    const key = received.key as Record<string, any>;
    const targetId = encrypted?.targetMessageKey?.id;
    if (!encrypted || !targetId || typeof key?.remoteJid !== 'string' || typeof key.fromMe !== 'boolean')
      throw new Error('Encrypted edit identity is unavailable');
    const originals = await this.prismaRepository.message.findMany({
      where: {
        instanceId: this.instanceId,
        AND: [
          { key: { path: ['id'], equals: targetId } },
          { key: { path: ['fromMe'], equals: key.fromMe } },
          {
            OR: [
              { key: { path: ['remoteJid'], equals: key.remoteJid } },
              { key: { path: ['remoteJidAlt'], equals: key.remoteJid } },
            ],
          },
        ],
      },
      take: 2,
    });
    if (originals.length !== 1) throw new Error('Encrypted edit original is missing or ambiguous');
    const user = this.client?.user as { id?: string; lid?: string } | undefined;
    const edit = decryptWhatsappSecretEdit({
      envelopeKey: key,
      encrypted,
      envelopeTimestamp: Number(received.messageTimestamp),
      original: { key: originals[0].key as any, message: originals[0].message as any },
      ownJids: [user?.id, user?.lid, this.instance.wuid].filter((jid): jid is string => typeof jid === 'string'),
    });
    await this.applyNativeWhatsappEdit(edit.key, edit.message, edit.timestamp);
  }

  private async getMessage(key: proto.IMessageKey, full = false) {
    if (!full) {
      // Baileys resends from here (participant-hash recovery, retry receipts).
      // A message sent moments ago may not be in the database yet.
      const recent = this.recentOutboundMessages?.get(key?.id);
      if (recent) return recent;
    }
    try {
      // Use raw SQL to avoid JSON path issues
      const webMessageInfo = (await this.prismaRepository.$queryRaw`
        SELECT * FROM "Message"
        WHERE "instanceId" = ${this.instanceId}
        AND "key"->>'id' = ${key.id}
      `) as proto.IWebMessageInfo[];

      if (full) {
        return webMessageInfo[0];
      }
      // Never answer with placeholder content: Baileys would resend it under the
      // original id, and WhatsApp shows that as an empty bubble (for a reaction,
      // whose id is not a chat message, the phone keeps it as a new message).
      if (!webMessageInfo[0]?.message) return undefined;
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
    } catch (error) {
      this.logger.warn(`getMessage failed for ${key?.id}: ${(error as Error)?.message}`);
      return undefined;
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

  private isChatwootHistorySource(): boolean {
    return (
      this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
      this.localChatwoot?.enabled === true &&
      this.localChatwoot?.importMessages === true
    );
  }

  private isManagedHistoryReconciliation(): boolean {
    return (
      this.isChatwootHistorySource() && this.configService.get<Chatwoot>('CHATWOOT').MANAGED_HISTORY_RECONCILIATION
    );
  }

  private async prepareHistorySyncLifecycle(ownerJid?: string): Promise<void> {
    this.historySyncFullRequestedForSocket = this.localSettings.syncFullHistory === true;
    if (!this.isChatwootHistorySource() || !this.localSettings.syncFullHistory) return;

    const normalizedOwner = normalizeHistorySyncOwnerJid(
      ownerJid ?? this.instance.authState?.state?.creds?.me?.id ?? this.instance.ownerJid,
    );
    const currentKey = normalizedOwner ? createHistorySyncAcquisitionKey(this.instanceId, normalizedOwner) : null;

    if (currentKey && !this.localSettings.historySyncSourceKey) {
      await this.prismaRepository.setting.update({
        where: { instanceId: this.instanceId },
        data: { historySyncSourceKey: currentKey },
      });
      this.localSettings.historySyncSourceKey = currentKey;
    } else if (currentKey && this.localSettings.historySyncSourceKey !== currentKey) {
      await this.prismaRepository.setting.update({
        where: { instanceId: this.instanceId },
        data: {
          historySyncSourceKey: currentKey,
          historySyncBootstrapCompletedAt: null,
        },
      });
      this.localSettings.historySyncSourceKey = currentKey;
      this.localSettings.historySyncBootstrapCompletedAt = null;
    }

    this.historySyncFullRequestedForSocket = !this.localSettings.historySyncBootstrapCompletedAt;
  }

  private async completeHistorySyncBootstrap(
    progress?: number,
    syncType?: number | null,
    verifiedLegacyImport = false,
  ): Promise<void> {
    if (
      !this.historySyncFullRequestedForSocket ||
      progress !== 100 ||
      syncType !== proto.HistorySync.HistorySyncType.FULL ||
      (!this.isManagedHistoryReconciliation() && !verifiedLegacyImport)
    ) {
      return;
    }

    const completedAt = new Date();
    await this.prismaRepository.setting.update({
      where: { instanceId: this.instanceId },
      data: { historySyncBootstrapCompletedAt: completedAt },
    });
    this.localSettings.historySyncBootstrapCompletedAt = completedAt;
    this.logger.info('Completed one-shot WhatsApp history acquisition bootstrap');
  }

  private async createClient(number?: string): Promise<WASocket> {
    this.instance.authState = await this.defineAuthState();
    await this.prepareHistorySyncLifecycle();
    this.logger.info(
      `WhatsApp history strategy: ${this.historySyncFullRequestedForSocket ? 'full for a new source' : 'incremental for an existing source'}`,
    );

    const session = this.configService.get<ConfigSessionPhone>('CONFIG_SESSION_PHONE');

    let browserOptions = {};

    if (number || this.phoneNumber) {
      this.phoneNumber = number;

      this.logger.info(`Phone number: ${number}`);
    } else {
      const browser: WABrowserDescription = [session.CLIENT, session.NAME, release()];
      browserOptions = { browser };

      this.logger.info(`Browser: ${browser}`);
    }

    const baileysVersion = await fetchLatestWaWebVersion({});
    const version = baileysVersion.version;
    const log = `Baileys version: ${version.join('.')}`;

    this.logger.info(log);

    this.logger.info(`Group Ignore: ${this.localSettings.groupsIgnore}`);

    let options;

    if (this.localProxy?.enabled) {
      this.logger.info('Proxy enabled: ' + this.localProxy?.host);

      if (this.localProxy?.host?.includes('proxyscrape')) {
        try {
          const response = await axios.get(this.localProxy?.host);
          const text = response.data;
          const proxyUrls = text.split('\r\n');
          const rand = Math.floor(Math.random() * Math.floor(proxyUrls.length));
          const proxyUrl = 'http://' + proxyUrls[rand];
          options = { agent: makeProxyAgent(proxyUrl), fetchAgent: makeProxyAgentUndici(proxyUrl) };
        } catch {
          this.localProxy.enabled = false;
        }
      } else {
        options = {
          agent: makeProxyAgent({
            host: this.localProxy.host,
            port: this.localProxy.port,
            protocol: this.localProxy.protocol,
            username: this.localProxy.username,
            password: this.localProxy.password,
          }),
          fetchAgent: makeProxyAgentUndici({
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
      logger: this.stanzaTraceEnabled()
        ? traceBaileysLogger(P({ level: this.logBaileys }), (args) => this.stanzaTrace().baileysDebug(args))
        : P({ level: this.logBaileys }),
      printQRInTerminal: false,
      auth: {
        creds: this.instance.authState.state.creds,
        keys: makeCacheableSignalKeyStore(this.instance.authState.state.keys, P({ level: 'error' }) as any),
      },
      msgRetryCounterCache: this.msgRetryCounterCache,
      generateHighQualityLinkPreview: true,
      getMessage: async (key) => (await this.getMessage(key)) as Promise<proto.IMessage>,
      ...browserOptions,
      markOnlineOnConnect: this.localSettings.alwaysOnline,
      retryRequestDelayMs: 350,
      maxMsgRetryCount: 4,
      fireInitQueries: true,
      connectTimeoutMs: 30_000,
      keepAliveIntervalMs: 30_000,
      qrTimeout: 45_000,
      emitOwnEvents: false,
      shouldIgnoreJid: (jid) => {
        if (this.historySyncFullRequestedForSocket && isJidGroup(jid)) {
          return false;
        }

        const isGroupJid = this.localSettings.groupsIgnore && isJidGroup(jid);
        const isBroadcast = !this.localSettings.readStatus && isJidBroadcast(jid);
        const isNewsletter = isJidNewsletter(jid);

        return isGroupJid || isBroadcast || isNewsletter;
      },
      syncFullHistory: this.historySyncFullRequestedForSocket,
      shouldSyncHistoryMessage: (msg: proto.Message.IHistorySyncNotification) => {
        return this.historySyncNotification(msg);
      },
      cachedGroupMetadata: this.getGroupMetadataCache,
      userDevicesCache: this.userDevicesCache,
      transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 },
      patchMessageBeforeSending(message) {
        if (
          message.deviceSentMessage?.message?.listMessage?.listType === proto.Message.ListMessage.ListType.PRODUCT_LIST
        ) {
          message = JSON.parse(JSON.stringify(message));

          message.deviceSentMessage.message.listMessage.listType = proto.Message.ListMessage.ListType.SINGLE_SELECT;
        }

        if (message.listMessage?.listType == proto.Message.ListMessage.ListType.PRODUCT_LIST) {
          message = JSON.parse(JSON.stringify(message));

          message.listMessage.listType = proto.Message.ListMessage.ListType.SINGLE_SELECT;
        }

        return message;
      },
    };

    this.endSession = false;

    this.clientGeneration++;
    const clientGeneration = this.clientGeneration;
    this.client = makeWASocket(socketConfig);
    if (this.stanzaTraceEnabled()) {
      const trace = this.stanzaTrace();
      this.client.ws.on('frame', (frame) => trace.inbound(frame));
      this.client.ws.on('CB:stream:error', (node) => trace.streamError(node));
    }

    if (this.localSettings.wavoipToken && this.localSettings.wavoipToken.length > 0) {
      useVoiceCallsBaileys(this.localSettings.wavoipToken, this.client, this.connectionStatus.state as any, true);
    }

    this.eventHandler(clientGeneration);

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

    // Task 28: WhatsApp's server ack of our message stanza (Baileys only acts on
    // error acks). It ends the Chatwoot no-ack watch for that message.
    this.client.ws.on('CB:ack,class:message', (node) => {
      const attrs = (node as any)?.attrs;
      if (!attrs || attrs.error || typeof attrs.id !== 'string') return;
      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled)
        this.chatwootService.noteWhatsappProviderAck(
          { instanceName: this.instance.name, instanceId: this.instanceId },
          attrs.id,
        );
    });

    this.phoneNumber = number;

    return this.client;
  }

  public async connectToWhatsapp(number?: string): Promise<WASocket> {
    try {
      await Promise.all([this.loadChatwoot(), this.loadSettings(), this.loadWebhook(), this.loadProxy()]);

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

  private readonly chatHandle = {
    'chats.upsert': async (chats: Chat[]) => {
      const existingChatIds = await this.prismaRepository.chat.findMany({
        where: { instanceId: this.instanceId },
        select: { remoteJid: true },
      });

      const existingChatIdSet = new Set(existingChatIds.map((chat) => chat.remoteJid));

      const chatsToInsert = chats
        .filter((chat) => !existingChatIdSet?.has(chat.id))
        .map((chat) => ({
          remoteJid: chat.id,
          instanceId: this.instanceId,
          name: fitVarChar(chat.name),
          unreadMessages: chat.unreadCount !== undefined ? chat.unreadCount : 0,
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
      const chatsRaw = chats.map((chat) => {
        return {
          remoteJid: chat.id,
          instanceId: this.instanceId,
          muteEndTime: (chat as any).muteEndTime ?? (chat as any).muteEndTimestamp ?? null,
          pinned: (chat as any).pinned ?? null,
          archived: (chat as any).archived ?? null,
        };
      });

      this.sendDataWebhook(Events.CHATS_UPDATE, chatsRaw);

      for (const chat of chats) {
        await this.prismaRepository.chat.updateMany({
          where: { instanceId: this.instanceId, remoteJid: chat.id, name: chat.name },
          data: { remoteJid: chat.id },
        });

        const muteEnd = (chat as any).muteEndTime ?? (chat as any).muteEndTimestamp;
        const pinned = (chat as any).pinned;
        const archived = (chat as any).archived;
        const hasChatStateUpdate = muteEnd !== undefined || pinned !== undefined || archived !== undefined;

        if (chat.id && hasChatStateUpdate && this.localChatwoot?.enabled) {
          await this.chatwootService.eventWhatsapp(
            'chats.update',
            { instanceName: this.instanceName, instanceId: this.instanceId } as any,
            {
              id: chat.id,
              muteEndTime: muteEnd,
              pinned,
              archived,
            },
          );
        }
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
    'contacts.upsert': async (contacts: Contact[], options: { enrich?: boolean } = {}) => {
      try {
        const contactsRaw: any = contacts.map((contact) => ({
          remoteJid: contact.id,
          pushName: whatsappProfileName(contact) || contact.id.split('@')[0],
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
          await chatwootImport.importHistoryContacts(
            { instanceName: this.instance.name, instanceId: this.instance.id },
            this.localChatwoot,
          );
        }

        if (!shouldEnrichChatwootContacts(contacts.length, options.enrich !== false)) {
          this.logger.info(`Skipping per-contact enrichment for bulk/history contact batch (${contacts.length})`);
          return;
        }

        const updatedContacts = [];
        for (const contact of contacts) {
          updatedContacts.push({
            remoteJid: contact.id,
            pushName: whatsappProfileName(contact) || contact.id.split('@')[0],
            profilePicUrl: (await this.profilePicture(contact.id)).profilePictureUrl,
            instanceId: this.instanceId,
          });
        }

        if (updatedContacts.length > 0) {
          const usersContacts = updatedContacts.filter((c) => c.remoteJid.includes('@s.whatsapp'));
          if (usersContacts) {
            await saveOnWhatsappCache(usersContacts.map((c) => ({ remoteJid: c.remoteJid })));
          }

          this.sendDataWebhook(Events.CONTACTS_UPDATE, updatedContacts);
          for (const contact of updatedContacts) {
            if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
              await this.prismaRepository.contact.updateMany({
                where: { remoteJid: contact.remoteJid, instanceId: this.instanceId },
                data: { profilePicUrl: contact.profilePicUrl },
              });
            }

            if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
              const instance = { instanceName: this.instance.name, instanceId: this.instance.id };

              const findParticipant = await this.chatwootService.findContact(instance, contact.remoteJid.split('@')[0]);

              if (!findParticipant) {
                continue;
              }

              await this.chatwootService.updateContact(instance, findParticipant.id, {
                ...(replaceableWhatsappName(findParticipant.name, contact.remoteJid.split('@')[0]) && {
                  name: contact.pushName,
                }),
                avatar_url: contact.profilePicUrl,
              });
            }
          }
        }
      } catch (error) {
        console.error(error);
        this.logger.error(`Error: ${error.message}`);
      }
    },

    'contacts.update': async (contacts: Partial<Contact>[]) => {
      const contactsRaw: { remoteJid: string; pushName?: string; profilePicUrl?: string; instanceId: string }[] = [];
      for (const contact of contacts) {
        this.logger.debug(() => `Updating contact: ${JSON.stringify(contact, null, 2)}`);
        // No WhatsApp query here: app-state syncs deliver contacts.update in bursts of
        // hundreds. Only a picture notification (imgUrl) means the avatar changed; the
        // throttled Chatwoot avatar sync fetches it and updates the stored URL.
        contactsRaw.push({
          remoteJid: contact.id,
          pushName: whatsappProfileName(contact),
          instanceId: this.instanceId,
        });
        if (contact.id && contact.imgUrl !== undefined) {
          void this.forgetCachedProfilePictureUrl(contact.id);
          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
            this.chatwootService.enqueueAvatarSync(
              { instanceName: this.instance.name, instanceId: this.instanceId },
              { jid: contact.id, lane: 'live', force: true, reason: `picture-${contact.imgUrl || 'changed'}` },
            );
          }
        }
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
        if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
          this.logger.info(`Received on-demand history sync: ${messages.length} messages`);
        }
        console.log(
          `recv ${chats.length} chats, ${contacts.length} contacts, ${messages.length} msgs (is latest: ${isLatest}, progress: ${progress}%), type: ${syncType}`,
        );

        const instance: InstanceDto = { instanceName: this.instance.name, instanceId: this.instanceId };

        let timestampLimitToImport = null;

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED) {
          const daysLimitToImport = this.localChatwoot?.enabled ? this.localChatwoot.daysLimitImportMessages : 1000;

          const date = new Date();
          timestampLimitToImport = new Date(date.setDate(date.getDate() - daysLimitToImport)).getTime() / 1000;

          const maxBatchTimestamp = messages.reduce(
            (max, message) => Math.max(max, Number(message.messageTimestamp)),
            -Infinity,
          );

          const processBatch = maxBatchTimestamp >= timestampLimitToImport;

          if (!processBatch) {
            await this.completeHistorySyncBootstrap(progress, syncType);
            return;
          }
        }

        const contactsMap = new Map();

        for (const contact of contacts) {
          if (contact.id && (contact.notify || contact.name)) {
            contactsMap.set(contact.id, { name: whatsappProfileName(contact), jid: contact.id });
          }
        }

        const chatsRaw: { remoteJid: string; instanceId: string; name?: string }[] = [];
        const chatsRepository = new Set(
          (
            await this.prismaRepository.chat.findMany({
              where: { instanceId: this.instanceId, remoteJid: { in: chats.map((chat) => chat.id) } },
              select: { remoteJid: true },
            })
          ).map((chat) => chat.remoteJid),
        );

        for (const chat of chats) {
          if (chatsRepository?.has(chat.id)) {
            continue;
          }

          chatsRaw.push({ remoteJid: chat.id, instanceId: this.instanceId, name: fitVarChar(chat.name) });
        }

        this.sendDataWebhook(Events.CHATS_SET, chatsRaw);

        if (this.configService.get<Database>('DATABASE').SAVE_DATA.HISTORIC) {
          await this.prismaRepository.chat.createMany({ data: chatsRaw, skipDuplicates: true });
        }

        let messagesRaw: any[] = [];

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

        if (this.configService.get<Database>('DATABASE').SAVE_DATA.HISTORIC) {
          messagesRaw = await this.chatwootService.persistReceivedHistory(instance, messagesRaw);
        }

        this.sendDataWebhook(Events.MESSAGES_SET, messagesRaw, true, undefined, { isLatest, progress });

        await this.contactHandle['contacts.upsert'](
          contacts.filter((c) => !!whatsappProfileName(c)).map((c) => ({ id: c.id, name: whatsappProfileName(c) })),
          { enrich: false },
        );

        await this.completeHistorySyncBootstrap(progress, syncType);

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
      const ingressReceivedAt = Date.now();
      for (const received of messages) {
        try {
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
            // Never dump the payload: it carries message content and key material.
            this.logger.warn(
              JSON.stringify({
                event: 'whatsapp_undecryptable_ignored',
                instanceId: this.instanceId,
                stub: received.messageStubParameters?.find((param) => typeof param === 'string')?.slice(0, 80) ?? null,
              }),
            );
            continue;
          }
          if (received.message?.conversation || received.message?.extendedTextMessage?.text) {
            const text = received.message?.conversation || received.message?.extendedTextMessage?.text;

            if (text == 'requestPlaceholder' && !requestId) {
              const messageId = await this.client.requestPlaceholderResend(received.key);

              console.log('requested placeholder resync, id=', messageId);
            } else if (requestId) {
              this.logger.info(JSON.stringify({ event: 'whatsapp_placeholder_resend_received', requestId }));
            }

            if (text == 'onDemandHistSync') {
              const messageId = await this.client.fetchMessageHistory(50, received.key, received.messageTimestamp!);
              console.log('requested on-demand sync, id=', messageId);
            }
          }

          if (liveEncryptedWhatsappEdit(received?.message)) {
            // Older Baileys only (newer ones emit the opened edit on messages.update).
            // The envelope is still stored below as before (history recovery reads it).
            try {
              await this.applyEncryptedWhatsappEdit(received);
            } catch (error) {
              this.logger.warn(
                JSON.stringify({
                  event: 'whatsapp_encrypted_edit_unapplied',
                  instanceId: this.instanceId,
                  reason: String((error as Error)?.message || error).slice(0, 120),
                }),
              );
            }
          }

          if (liveEncryptedWhatsappReaction(received?.message)) {
            try {
              received.message = { reactionMessage: await this.openEncryptedWhatsappReaction(received) } as any;
            } catch (error) {
              this.logger.warn(
                JSON.stringify({
                  event: 'whatsapp_encrypted_reaction_unopened',
                  instanceId: this.instanceId,
                  reason: String((error as Error)?.message || error).slice(0, 120),
                }),
              );
            }
          } else if (
            BAILEYS_OPENS_MESSAGE_ADDONS &&
            received?.key?.id &&
            encryptedWhatsappReaction(received?.message)
          ) {
            if (this.encryptedReactionEnvelopes.size >= 1000)
              this.encryptedReactionEnvelopes.delete(this.encryptedReactionEnvelopes.keys().next().value);
            this.encryptedReactionEnvelopes.set(received.key.id, {
              pushName: received.pushName ?? undefined,
              messageTimestamp: Number(received.messageTimestamp),
            });
          }

          const protocol =
            received?.message?.protocolMessage || received?.message?.editedMessage?.message?.protocolMessage;
          const editedMessage = protocol?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ? protocol : null;

          if (editedMessage) {
            if (received.key?.id && editedMessage.key?.id) {
              await this.baileysCache.set(`protocol_${received.key.id}`, editedMessage.key.id, 60 * 60 * 24);
            }

            // The protocol key is the sender's view (fromMe, chat); like Baileys, address the
            // original from this envelope's key with the edited message id.
            await this.applyNativeWhatsappEdit(
              { ...received.key, id: editedMessage.key?.id },
              editedMessage.editedMessage,
              editedMessage.timestampMs
                ? Math.floor(Number(editedMessage.timestampMs) / 1000)
                : Number(received.messageTimestamp),
            );
          }

          if ((type !== 'notify' && type !== 'append') || protocol || !received?.message) {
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
                  data: { name: fitVarChar(received.pushName) },
                });
              } catch {
                console.log(`Chat insert record ignored: ${received.key.remoteJid} - ${this.instanceId}`);
              }
            }
          }

          const messageRaw = this.prepareMessage(received);
          if (type === 'append' && this.configService.get<Database>('DATABASE').SAVE_DATA.HISTORIC) {
            const saved = await this.chatwootService.persistReceivedHistory(
              { instanceName: this.instance.name, instanceId: this.instanceId },
              [messageRaw],
            );
            if (
              this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE &&
              this.configService.get<S3>('S3').ENABLE
            ) {
              const sources = await this.prismaRepository.message.findMany({
                where: {
                  instanceId: this.instanceId,
                  AND: [
                    { key: { path: ['id'], equals: received.key.id } },
                    { key: { path: ['remoteJid'], equals: received.key.remoteJid } },
                    { key: { path: ['fromMe'], equals: received.key.fromMe } },
                  ],
                },
                take: 2,
              });
              if (sources.length !== 1) throw new Error('InboundNativeSourceAmbiguous');
              if (
                !(await this.prismaRepository.media.findFirst({
                  where: { instanceId: this.instanceId, messageId: sources[0].id },
                }))
              )
                await this.retainNativeMessageMedia(received, messageRaw, sources[0]);
            }
            if (saved.length) this.sendDataWebhook(Events.MESSAGES_SET, saved);
            continue;
          }

          const ingressContextKey = `chatwoot_ingress_context:${received.key.remoteJid}:${received.key.id}`;
          const cachedIngressContext = type === 'notify' ? await this.baileysCache.get(ingressContextKey) : null;
          const ingressContext = compactChatwootIngressContext(messageRaw.contextInfo);
          if (ingressContext) {
            await this.baileysCache.set(ingressContextKey, ingressContext, this.MESSAGE_CACHE_TTL_SECONDS);
          }
          if (type === 'notify') {
            const mergedIngressContext = mergeChatwootIngressContext(messageRaw.contextInfo, cachedIngressContext);
            if (mergedIngressContext) messageRaw.contextInfo = mergedIngressContext;
          }

          if (messageRaw.messageType === 'pollUpdateMessage') {
            const pollCreationKey = messageRaw.message.pollUpdateMessage.pollCreationMessageKey;
            const pollMessage = (await this.getMessage(pollCreationKey, true)) as proto.IWebMessageInfo;
            const pollMessageSecret = (await this.getMessage(pollCreationKey)) as any;

            if (pollMessage) {
              const pollOptions =
                (pollMessage.message as any).pollCreationMessage?.options ||
                (pollMessage.message as any).pollCreationMessageV3?.options ||
                [];
              const pollVote = messageRaw.message.pollUpdateMessage.vote;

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

              messageRaw.message.pollUpdateMessage.vote.selectedOptions = selectedOptionNames;

              const pollUpdates = pollOptions.map((option) => ({
                name: option.optionName,
                voters: selectedOptionNames.includes(option.optionName) ? [successfulVoterJid] : [],
              }));

              messageRaw.pollUpdates = pollUpdates;
            }
          }

          const isMedia =
            received?.message?.imageMessage ||
            received?.message?.videoMessage ||
            received?.message?.stickerMessage ||
            received?.message?.documentMessage ||
            received?.message?.documentWithCaptionMessage ||
            received?.message?.ptvMessage ||
            received?.message?.audioMessage;

          if (this.localSettings.readMessages && received.key.remoteJid !== 'status@broadcast') {
            await this.client.readMessages([received.key]);
          }

          if (this.localSettings.readStatus && received.key.remoteJid === 'status@broadcast') {
            await this.client.readMessages([received.key]);
          }

          let chatwootDelivery: Promise<any> | null = null;
          let deliveryStartedAt = 0;
          const logForwardFailure = (error: any) =>
            this.logger.error(
              JSON.stringify({
                event: 'chatwoot_ingress_forward_failed',
                instanceId: this.instanceId,
                errorClass: /^Inbound[A-Za-z]+$/.test(error?.message || '') ? error.message : error?.name || 'Error',
              }),
            );
          if (
            shouldForwardChatwootMessageUpsert(type) &&
            this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
            this.localChatwoot?.enabled &&
            !received.key.id.includes('@broadcast')
          ) {
            deliveryStartedAt = Date.now();
            // Only the durable ledger commit is awaited here. The Chatwoot write runs in
            // this chat's ingest lane below, so other chats of the batch do not wait.
            const admitted = await this.chatwootService
              .admitWhatsappEvent(
                Events.MESSAGES_UPSERT,
                { instanceName: this.instance.name, instanceId: this.instanceId },
                messageRaw,
              )
              .catch((error) => {
                logForwardFailure(error);
                return null;
              });
            chatwootDelivery = admitted?.delivery ?? null;
          }

          const ingestKey = `${received.key.remoteJid}`;
          void whatsappIngestRunner.run(`${this.instanceId}|${ingestKey}`, async (lane) => {
            try {
              // The native row never waits for Chatwoot without bound (task 67: a
              // delivery that never settled held this chat's lane for a day). Past
              // the limit the row is written without Chatwoot ids; a late ack still
              // fills them in (the bus outcome does the same for bus deliveries).
              let nativeRowId: string | null = null;
              lane.stage('chatwoot_delivery');
              const chatwootSentMessage = await waitForChatwootDelivery<any>(
                chatwootDelivery,
                WHATSAPP_INGEST_CHATWOOT_WAIT_MS,
                {
                  onFailure: logForwardFailure,
                  onTimeout: () => {
                    this.logger.warn(
                      JSON.stringify({
                        event: 'whatsapp_ingest_delivery_timeout',
                        instanceId: this.instanceId,
                        waitedMs: WHATSAPP_INGEST_CHATWOOT_WAIT_MS,
                      }),
                    );
                  },
                  onLate: (ack) => {
                    if (!(ack?.id > 0)) return;
                    const ids = {
                      chatwootMessageId: ack.id,
                      chatwootInboxId: ack.inbox_id,
                      chatwootConversationId: ack.conversation_id,
                    };
                    // Before the insert: it carries them. After: fill them in.
                    if (!nativeRowId) Object.assign(messageRaw, ids);
                    else
                      void this.prismaRepository.message
                        .updateMany({ where: { id: nativeRowId, chatwootMessageId: null }, data: ids })
                        .catch(() => undefined);
                  },
                },
              );
              if (chatwootSentMessage?.id) {
                messageRaw.chatwootMessageId = chatwootSentMessage.id;
                messageRaw.chatwootInboxId = chatwootSentMessage.inbox_id;
                messageRaw.chatwootConversationId = chatwootSentMessage.conversation_id;
                const providerTimestamp = Number(received.messageTimestamp);
                this.logger.info(
                  JSON.stringify({
                    event: 'chatwoot_ingress_timing',
                    instanceId: this.instanceId,
                    inboxId: chatwootSentMessage.inbox_id,
                    destinationId: chatwootSentMessage.id,
                    upsertType: type,
                    providerAgeAtReceiptSeconds: Number.isFinite(providerTimestamp)
                      ? (ingressReceivedAt - providerTimestamp * 1000) / 1000
                      : null,
                    beforeDeliveryMs: deliveryStartedAt - ingressReceivedAt,
                    destinationDeliveryMs: Date.now() - deliveryStartedAt,
                  }),
                );
              }

              lane.stage('speech_to_text');
              if (this.configService.get<Openai>('OPENAI').ENABLED && received?.message?.audioMessage) {
                const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
                  where: { instanceId: this.instanceId },
                  include: { OpenaiCreds: true },
                });

                if (
                  openAiDefaultSettings &&
                  openAiDefaultSettings.openaiCredsId &&
                  openAiDefaultSettings.speechToText
                ) {
                  messageRaw.message.speechToText = `[audio] ${await this.openaiService.speechToText(received, this)}`;
                }
              }

              lane.stage('native_row');
              if (
                this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE &&
                (await this.isStoredRetransmission(type, messageRaw))
              ) {
                this.logger.info(
                  JSON.stringify({
                    event: 'native_retransmission_not_stored',
                    instanceId: this.instanceId,
                    messageType: messageRaw.messageType,
                  }),
                );
              } else if (
                this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE &&
                lane.timedOut &&
                (await this.hasNativeRowForKey(messageRaw))
              ) {
                // The lane gave up on this task and moved on; the row of this key was
                // written meanwhile (retransmission or recovery): never a second one.
                this.logger.warn(
                  JSON.stringify({ event: 'whatsapp_ingest_late_row_skipped', instanceId: this.instanceId }),
                );
                return;
              } else if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
                // eslint-disable-next-line @typescript-eslint/no-unused-vars
                const { pollUpdates, ...messageData } = messageRaw;
                const msg = await this.prismaRepository.message.create({ data: messageData });
                nativeRowId = msg.id;
                if (lane.timedOut) {
                  // Late task: the media and unread work below is what lagged; the row is in.
                  this.logger.warn(
                    JSON.stringify({ event: 'whatsapp_ingest_late_row_written', instanceId: this.instanceId }),
                  );
                }

                const { remoteJid } = received.key;
                const timestamp = msg.messageTimestamp;
                const fromMe = received.key.fromMe.toString();
                const messageKey = this.messageSecondKey(remoteJid, timestamp, fromMe);

                const cachedTimestamp = await this.baileysCache.get(messageKey);

                if (!received.key.fromMe && msg.status === status[4]) {
                  // Arrived already read: it names itself.
                  this.logger.log(`Update readed messages ${remoteJid} - ${timestamp}`);
                  await this.applyOwnerRead([msg as unknown as OwnerReadRow], remoteJid, timestamp);
                } else if (!cachedTimestamp) {
                  if (!received.key.fromMe) {
                    if (msg.status === status[3]) {
                      this.logger.log(`Update not read messages ${remoteJid}`);
                      await this.updateChatUnreadMessages(remoteJid);
                    }
                  } else {
                    // is send message by me
                    this.logger.log(`Update readed messages ${remoteJid} - ${timestamp}`);
                    await this.applyOwnReplyRead(remoteJid, timestamp);
                  }

                  await this.baileysCache.set(messageKey, true, this.MESSAGE_CACHE_TTL_SECONDS);
                } else {
                  this.logger.info(`Update readed messages duplicated ignored [avoid deadlock]: ${messageKey}`);
                }

                lane.stage('native_media');
                await this.retainNativeMessageMedia(received, messageRaw, msg);
              }

              lane.stage('webhook');
              if (this.localWebhook.enabled) {
                if (isMedia && this.localWebhook.webhookBase64) {
                  try {
                    const buffer = await downloadMediaMessage(
                      { key: received.key, message: received?.message },
                      'buffer',
                      {},
                      { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
                    );

                    if (buffer) {
                      messageRaw.message.base64 = buffer.toString('base64');
                    } else {
                      // retry to download media
                      const buffer = await downloadMediaMessage(
                        { key: received.key, message: received?.message },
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

              this.logger.verbose(messageRaw);

              sendTelemetry(`received.message.${messageRaw.messageType ?? 'unknown'}`);
              if (messageRaw.key.remoteJid?.includes('@lid') && messageRaw.key.remoteJidAlt) {
                messageRaw.key.remoteJid = messageRaw.key.remoteJidAlt;
              }
              this.sendDataWebhook(Events.MESSAGES_UPSERT, messageRaw);

              await chatbotController.emit({
                instance: { instanceName: this.instance.name, instanceId: this.instanceId },
                remoteJid: messageRaw.key.remoteJid,
                msg: messageRaw,
                pushName: messageRaw.pushName,
              });

              if (received.key.remoteJid === 'status@broadcast') return;

              lane.stage('contact');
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
                // Our own messages carry our name, not the peer's: keep the stored one.
                pushName: received.key.fromMe === false ? received.pushName : (contact?.pushName ?? ''),
                // Never ask WhatsApp on the message path: cached or stored URL only.
                profilePicUrl: await this.peekCachedProfilePictureUrl(received.key.remoteJid, contact?.profilePicUrl),
                instanceId: this.instanceId,
              };

              if (contactRaw.remoteJid.includes('@s.whatsapp') || contactRaw.remoteJid.includes('@lid')) {
                await saveOnWhatsappCache([
                  {
                    remoteJid:
                      messageRaw.key.addressingMode === 'lid' ? messageRaw.key.remoteJidAlt : messageRaw.key.remoteJid,
                    remoteJidAlt: messageRaw.key.remoteJidAlt,
                    lid: messageRaw.key.addressingMode === 'lid' ? 'lid' : null,
                  },
                ]);
              }

              if (contact) {
                // Most messages come from a known, unchanged contact: no event, no write.
                if (
                  contact.pushName === (contactRaw.pushName ?? null) &&
                  contact.profilePicUrl === (contactRaw.profilePicUrl ?? null)
                )
                  return;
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
                    where: {
                      remoteJid_instanceId: { remoteJid: contactRaw.remoteJid, instanceId: contactRaw.instanceId },
                    },
                    create: contactRaw,
                    update: contactRaw,
                  });

                return;
              }

              this.sendDataWebhook(Events.CONTACTS_UPSERT, contactRaw);

              if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS)
                await this.prismaRepository.contact.upsert({
                  where: {
                    remoteJid_instanceId: { remoteJid: contactRaw.remoteJid, instanceId: contactRaw.instanceId },
                  },
                  update: contactRaw,
                  create: contactRaw,
                });
            } catch (error) {
              this.logger.error(error);
            }
          });
        } catch (error) {
          this.logger.error(error);
        }
      }
    },

    'messages.update': async (args: { update: Partial<WAMessage>; key: WAMessageKey }[], settings: any) => {
      this.logger.verbose(`Update messages (${args.length})`);

      const readChatToUpdate: Record<string, true> = {}; // {remoteJid: true}
      // MessageUpdate rows of this event, written in one statement at the end.
      const messageUpdates: any[] = [];
      // Messages the phone owner read, per chat: one read of each chat, after the loop.
      const ownerReads = new Map<string, { rows: OwnerReadRow[]; readTimestamp: number }>();

      for await (const { key, update } of args) {
        if (settings?.groupsIgnore && key.remoteJid?.includes('@g.us')) {
          continue;
        }

        // Baileys normalizes protocol edits into this event, with no delivery status.
        // They must not share the status/timestamp dedup key below.
        if (update.message?.editedMessage) {
          await this.applyNativeWhatsappEdit(
            key,
            update.message.editedMessage.message,
            Number(update.messageTimestamp),
          );
          continue;
        }

        // Baileys exposes negative-ACK codes via stub parameters. Persist only a
        // bounded numeric code, never arbitrary provider text or key material.
        const errorParameter = update.messageStubParameters?.[0];
        const providerErrorCode =
          status[update.status] === 'ERROR' && typeof errorParameter === 'string' && /^\d{1,6}$/.test(errorParameter)
            ? errorParameter
            : undefined;
        const updateKey = `${this.instance.id}_${key.id}_${update.status}${providerErrorCode ? `_${providerErrorCode}` : ''}`;

        const cached = await this.baileysCache.get(updateKey);

        const secondsSinceEpoch = Math.floor(Date.now() / 1000);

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

        // Task 28: any receipt proves WhatsApp took our message (ends the no-ack
        // watch); DELIVERY_ACK marks it delivered in Chatwoot. Group delivery
        // acks come per participant as message-receipt.update, not here.
        if (key.fromMe && this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          const receipt = status[update.status];
          const chatwootInstance = { instanceName: this.instance.name, instanceId: this.instanceId };
          if (receipt === 'SERVER_ACK' || receipt === 'DELIVERY_ACK' || receipt === 'READ' || receipt === 'PLAYED')
            this.chatwootService.noteWhatsappProviderAck(chatwootInstance, key.id);
          if (receipt === 'DELIVERY_ACK' && !isJidGroup(key.remoteJid || ''))
            this.chatwootService.noteWhatsappDelivered(chatwootInstance, key);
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

          const message: any = {
            keyId: key.id,
            remoteJid: key?.remoteJid,
            fromMe: key.fromMe,
            participant: key?.participant,
            status: status[update.status] ?? 'SERVER_ACK',
            ...(providerErrorCode ? { providerErrorCode } : {}),
            pollUpdates,
            instanceId: this.instanceId,
          };

          if (update.message) {
            message.message = update.message;
          }

          if (message.status === 'ERROR') {
            this.logger.warn(
              JSON.stringify({
                event: 'whatsapp_delivery_error',
                instanceId: this.instanceId,
                providerMessageId: key.id,
                group: isJidGroup(key.remoteJid || ''),
                providerErrorCode: providerErrorCode || null,
              }),
            );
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

            // Only the columns the receipt needs: SELECT * detoasted the whole message JSON.
            // An id can repeat in another chat, so a read takes the rows of its own chat.
            const messages = (await this.prismaRepository.$queryRaw`
              SELECT id, status, "messageTimestamp", "key", "chatwootMessageId", "chatwootConversationId" FROM "Message"
              WHERE "instanceId" = ${this.instanceId}
              AND "key"->>'id' = ${searchId}
              LIMIT 5
            `) as any[];
            findMessage = messages[0] || null;

            if (messages.length && status[update.status] === status[4] && !key.fromMe && key.remoteJid) {
              const rows = await this.ownerReadRowsOfChat(messages, key.remoteJid);
              const read = ownerReads.get(key.remoteJid) ?? { rows: [], readTimestamp: 0 };
              read.rows.push(...rows);
              read.readTimestamp = Math.max(read.readTimestamp, Number(update.messageTimestamp) || 0);
              ownerReads.set(key.remoteJid, read);
              findMessage = rows[0] ?? findMessage;
            }

            if (!findMessage?.id) {
              this.logger.warn(`Original message not found for update. Skipping. Key: ${JSON.stringify(key)}`);
              continue;
            }
            message.messageId = findMessage.id;
          }

          if (update.message === null && update.status === undefined) {
            this.sendDataWebhook(Events.MESSAGES_DELETE, { ...key, status: 'DELETED' });

            if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE)
              await this.prismaRepository.messageUpdate.create({ data: message });

            if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
              this.chatwootService.eventWhatsapp(
                Events.MESSAGES_DELETE,
                { instanceName: this.instance.name, instanceId: this.instanceId },
                { key: key },
              );
            }

            continue;
          }

          if (findMessage && update.status !== undefined && status[update.status] !== findMessage.status) {
            if (!key.fromMe && key.remoteJid) {
              readChatToUpdate[key.remoteJid] = true;

              if (status[update.status] !== status[4]) {
                const messageKey = this.messageSecondKey(key.remoteJid, findMessage.messageTimestamp, 'false');

                if (!(await this.baileysCache.get(messageKey))) {
                  await this.prismaRepository.message.update({
                    where: { id: findMessage.id },
                    data: { status: status[update.status] },
                  });
                } else {
                  this.logger.info(`Update message status duplicated ignored in message.update: ${messageKey}`);
                }
              }
            }
          }

          this.sendDataWebhook(Events.MESSAGES_UPDATE, message);

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { message: _msg, ...messageData } = message;
            messageUpdates.push(messageData);
          }

          const existingChat = await this.prismaRepository.chat.findFirst({
            where: { instanceId: this.instanceId, remoteJid: message.remoteJid },
            select: { id: true, unreadMessages: true },
          });

          // Receipts (mostly delivery acks of our own sends) rarely change the
          // unread count: write and announce the chat only when it does.
          if (existingChat && existingChat.unreadMessages !== 0) {
            const chatToInsert = { remoteJid: message.remoteJid, instanceId: this.instanceId, unreadMessages: 0 };

            this.sendDataWebhook(Events.CHATS_UPSERT, [chatToInsert]);
            if (this.configService.get<Database>('DATABASE').SAVE_DATA.CHATS) {
              try {
                await this.prismaRepository.chat.update({ where: { id: existingChat.id }, data: chatToInsert });
              } catch {
                console.log(`Chat insert record ignored: ${chatToInsert.remoteJid} - ${chatToInsert.instanceId}`);
              }
            }
          }
        }
      }

      if (messageUpdates.length) {
        try {
          await this.prismaRepository.messageUpdate.createMany({ data: messageUpdates });
        } catch (error) {
          this.logger.warn(
            JSON.stringify({
              event: 'message_update_batch_failed',
              instanceId: this.instanceId,
              rows: messageUpdates.length,
              errorClass: error?.name || 'Error',
            }),
          );
        }
      }

      await Promise.all(
        [...ownerReads].map(([remoteJid, { rows, readTimestamp }]) =>
          this.applyOwnerRead(rows, remoteJid, readTimestamp, readChatToUpdate),
        ),
      );
      await Promise.all(Object.keys(readChatToUpdate).map((remoteJid) => this.updateChatUnreadMessages(remoteJid)));
    },
  };

  private readonly groupHandler = {
    'groups.upsert': (groupMetadata: GroupMetadata[]) => {
      void this.chatwootService.eventWhatsapp(Events.GROUPS_UPSERT, { instanceName: this.instanceName }, groupMetadata);
      this.sendDataWebhook(Events.GROUPS_UPSERT, groupMetadata);
    },

    'groups.update': (groupMetadataUpdate: Partial<GroupMetadata>[]) => {
      this.sendDataWebhook(Events.GROUPS_UPDATE, groupMetadataUpdate);

      groupMetadataUpdate.forEach((group) => {
        if (isJidGroup(group.id)) {
          this.updateGroupMetadataCache(group.id);
        }
      });
    },

    'group-participants.update': async (participantsUpdate: {
      id: string;
      participants: string[];
      action: ParticipantAction;
    }) => {
      void this.chatwootService.eventWhatsapp(
        Events.GROUP_PARTICIPANTS_UPDATE,
        { instanceName: this.instanceName },
        participantsUpdate,
      );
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

      this.updateGroupMetadataCache(participantsUpdate.id);
    },
  };

  private readonly labelHandle = {
    [Events.LABELS_EDIT]: async (label: Label) => {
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

  private eventHandler(clientGeneration = this.clientGeneration) {
    // One queue per socket: a step stalled on an old socket never blocks the next one.
    const queue = new EventStepQueue({
      stallMs: eventStepStallMs(process.env.EVO_EVENT_STEP_STALL_MS),
      onStall: (report) =>
        this.logger.error(
          JSON.stringify({ event: 'whatsapp_event_step_stalled', instanceId: this.instanceId, ...report }),
        ),
      onLateSettle: (report) =>
        this.logger.warn(
          JSON.stringify({ event: 'whatsapp_event_step_settled_late', instanceId: this.instanceId, ...report }),
        ),
      onError: (error, report) =>
        this.logger.error(
          `Baileys event step failed (${report.events.join(',')} at ${report.stage}): ${formatCaughtError(error)}`,
        ),
    });

    this.client.ev.process(async (events) => {
      if (this.endSession) return;

      // Connection state and credentials never wait behind message processing: a
      // stalled data step must not hide a close (restart/reconnect) or lose new keys.
      if (events['connection.update']) {
        void this.connectionUpdate(events['connection.update'], clientGeneration).catch((error) =>
          this.logger.error(`Connection update failed: ${formatCaughtError(error)}`),
        );
      }

      if (events['creds.update']) {
        void Promise.resolve()
          .then(() => this.instance.authState.saveCreds())
          .catch((error) => this.logger.error(`Unable to save credentials: ${formatCaughtError(error)}`));
      }

      const names = Object.keys(events).filter((name) => name !== 'connection.update' && name !== 'creds.update');
      if (!names.length) return;

      void queue.push(names, async (stage) => {
        if (this.endSession) return;
        const database = this.configService.get<Database>('DATABASE');
        stage('settings');
        const settings = await this.findSettings();

        // Each event type is isolated: a failing history batch must not drop the live
        // messages.upsert that Baileys flushed in the same buffer.
        const step = async (name: string, work: () => unknown) => {
          stage(name);
          try {
            await work();
          } catch (error) {
            this.logger.error(`Baileys ${name} failed: ${formatCaughtError(error)}`);
          }
        };

        if (events.call) {
          await step('call', async () => {
            const call = events.call[0];

            if (settings?.rejectCall && call.status == 'offer') {
              this.client.rejectCall(call.id, call.from);
            }

            if (settings?.msgCall?.trim().length > 0 && call.status == 'offer') {
              if (call.from.endsWith('@lid')) {
                call.from = await this.client.signalRepository.lidMapping.getPNForLID(call.from as string);
              }
              const msg = await this.client.sendMessage(call.from, { text: settings.msgCall });

              this.client.ev.emit('messages.upsert', { messages: [msg], type: 'notify' });
            }

            this.sendDataWebhook(Events.CALL, call);
          });
        }

        if (events['lid-mapping.update'] && this.configService.get<Chatwoot>('CHATWOOT').ENABLED) {
          const mapping = events['lid-mapping.update'];
          // Off the serialized event queue: a re-pair burst of mappings is
          // coalesced and paced for the Chatwoot API (it answered 429 inline).
          await step('lid-mapping.update', () =>
            this.chatwootService.scheduleLidIdentityReconcile(
              { instanceName: this.instance.name },
              mapping.lid,
              mapping.pn,
            ),
          );
        }

        if (events['identity-change']) {
          const recovery = events['identity-change'];
          this.logger.info(
            `Identity recovery for ${recovery.jid}: ${recovery.refreshedSessions} sessions refreshed, ` +
              `${recovery.deviceEntriesRemoved} sender-key entries removed from ${recovery.groupsUpdated}/` +
              `${recovery.groupsChecked} groups`,
          );
        }

        // Live messages first: a slow or failing history batch must not hold them.
        if (events['messages.upsert']) {
          await step('messages.upsert', () =>
            this.messageHandle['messages.upsert'](events['messages.upsert'], settings),
          );
        }

        if (events['messaging-history.set']) {
          await step('messaging-history.set', () =>
            this.messageHandle['messaging-history.set'](events['messaging-history.set']),
          );
        }

        if (events['messages.update']) {
          await step('messages.update', () =>
            this.messageHandle['messages.update'](events['messages.update'], settings),
          );
        }

        // After messages.upsert, which remembers the encrypted reaction envelopes.
        if (events['messages.reaction']) {
          await step('messages.reaction', () => this.forwardOpenedWhatsappReactions(events['messages.reaction']));
        }

        if (events['message-receipt.update']) {
          await step('message-receipt.update', async () => {
            const payload = events['message-receipt.update'] as MessageUserReceiptUpdate[];

            await Promise.all(
              selectWhatsAppOwnerGroupReads(payload).map(async ({ remoteJid, messageIds, readTimestamp }) => {
                const named = (await this.prismaRepository.$queryRaw`
                  SELECT id, status, "messageTimestamp", "key", "chatwootMessageId", "chatwootConversationId"
                  FROM "Message"
                  WHERE "instanceId" = ${this.instanceId}
                  AND "key"->>'id' = ANY(${messageIds}::text[])
                `) as OwnerReadRow[];
                const rows = await this.ownerReadRowsOfChat(named, remoteJid);
                // Counts how often a group read names a message EVO never stored.
                if (rows.length < messageIds.length && !this.localSettings.groupsIgnore)
                  this.logger.info(
                    JSON.stringify({
                      event: 'whatsapp_group_read_unstored',
                      instanceId: this.instanceId,
                      named: messageIds.length,
                      stored: rows.length,
                    }),
                  );
                // None stored (undecryptable, for example): the named time is unknown, so the
                // read covers everything up to itself, as before, instead of getting lost.
                if (rows.length) await this.applyOwnerRead(rows, remoteJid, readTimestamp);
                else await this.applyReadUpTo(remoteJid, readTimestamp + 1, readTimestamp);
              }),
            );
          });
        }

        if (events['presence.update']) {
          const payload = events['presence.update'];

          if (!(settings?.groupsIgnore && payload.id.includes('@g.us'))) {
            this.sendDataWebhook(Events.PRESENCE_UPDATE, payload);
          }
        }

        if (!settings?.groupsIgnore) {
          if (events['groups.upsert']) {
            const payload = events['groups.upsert'];
            void step('groups.upsert', () => this.groupHandler['groups.upsert'](payload));
          }

          if (events['groups.update']) {
            const payload = events['groups.update'];
            void step('groups.update', () => this.groupHandler['groups.update'](payload));
          }

          if (events['group-participants.update']) {
            const payload = events['group-participants.update'] as any;
            void step('group-participants.update', () => this.groupHandler['group-participants.update'](payload));
          }
        }

        if (events['chats.upsert']) {
          const payload = events['chats.upsert'];
          void step('chats.upsert', () => this.chatHandle['chats.upsert'](payload));
        }

        if (events['chats.update']) {
          await step('chats.update', () => this.chatHandle['chats.update'](events['chats.update']));
        }

        if (events['chats.delete']) {
          const payload = events['chats.delete'];
          void step('chats.delete', () => this.chatHandle['chats.delete'](payload));
        }

        if (events['contacts.upsert']) {
          await step('contacts.upsert', () => this.contactHandle['contacts.upsert'](events['contacts.upsert']));
        }

        if (events['contacts.update']) {
          await step('contacts.update', () => this.contactHandle['contacts.update'](events['contacts.update']));
        }

        if (events[Events.LABELS_ASSOCIATION]) {
          const payload = events[Events.LABELS_ASSOCIATION];
          void step(Events.LABELS_ASSOCIATION, () => this.labelHandle[Events.LABELS_ASSOCIATION](payload, database));
        }

        if (events[Events.LABELS_EDIT]) {
          const payload = events[Events.LABELS_EDIT];
          void step(Events.LABELS_EDIT, () => this.labelHandle[Events.LABELS_EDIT](payload));
        }
      });
    });
  }

  private historySyncNotification(msg: proto.Message.IHistorySyncNotification) {
    const instance: InstanceDto = { instanceName: this.instance.name };

    if (
      this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
      !this.isManagedHistoryReconciliation() &&
      this.localChatwoot?.enabled &&
      this.localChatwoot.importMessages &&
      this.isSyncNotificationFromUsedSyncType(msg)
    ) {
      if (msg.chunkOrder === 1) {
        this.chatwootService.startImportHistoryMessages(instance);
      }

      if (msg.progress === 100) {
        setTimeout(async () => {
          try {
            const imported = await this.chatwootService.importHistoryMessages(instance);
            if (Number.isInteger(imported)) {
              await this.completeHistorySyncBootstrap(msg.progress, msg.syncType, true);
              await this.chatwootService.syncLostMessages(instance);
            }
          } catch (error) {
            this.logger.error(`Unable to complete legacy Chatwoot full-history import: ${error}`);
          }
        }, 10000);
      }
    }

    return true;
  }

  private isSyncNotificationFromUsedSyncType(msg: proto.Message.IHistorySyncNotification) {
    return (
      (this.historySyncFullRequestedForSocket && msg?.syncType === 2) ||
      (!this.historySyncFullRequestedForSocket && msg?.syncType === 3)
    );
  }

  private static readonly PROFILE_PICTURE_TTL_SECONDS = 6 * 60 * 60;

  /**
   * Avatar URL for message ingest without a WhatsApp query: the cached URL
   * (an empty string caches "no picture"), else the stored one. Fresh values come
   * from the throttled Chatwoot avatar sync (fetchProfilePictureForSync).
   */
  private async peekCachedProfilePictureUrl(jid: string, stored?: string | null): Promise<string | null> {
    try {
      const cached = await this.baileysCache.get(`profile_picture_url:${jid}`);
      if (typeof cached === 'string') return cached || null;
    } catch {
      // A cache outage falls back to the stored URL.
    }
    return stored ?? null;
  }

  private async forgetCachedProfilePictureUrl(jid: string) {
    try {
      await this.baileysCache.delete(`profile_picture_url:${jid}`);
    } catch {
      // Best effort.
    }
  }

  /** Free avatar lookup for the sync queue: cached or stored URL that has not expired. */
  public async peekProfilePictureForSync(jid: string): Promise<AvatarPicture | null> {
    try {
      const cached = await this.baileysCache.get(`profile_picture_url:${jid}`);
      if (cached === '') return { kind: 'none', source: 'cache' };
      if (typeof cached === 'string' && reusableWhatsappUrl(cached, Date.now()))
        return { kind: 'picture', url: cached, source: 'cache' };
    } catch {
      // Fall through to the stored URL.
    }
    const stored = await this.prismaRepository.contact
      .findUnique({
        where: { remoteJid_instanceId: { remoteJid: jid, instanceId: this.instanceId } },
        select: { profilePicUrl: true },
      })
      .catch((): null => null);
    if (stored?.profilePicUrl && reusableWhatsappUrl(stored.profilePicUrl, Date.now()))
      return { kind: 'picture', url: stored.profilePicUrl, source: 'stored' };
    return null;
  }

  /**
   * One WhatsApp profile picture query for the avatar sync queue (which paces
   * it). The result refreshes the ingest cache and the stored contact URL.
   */
  public async fetchProfilePictureForSync(jid: string): Promise<AvatarPicture> {
    if (!this.client || this.stateConnection?.state !== 'open') return { kind: 'error', message: 'not-connected' };
    let url: string | null = null;
    try {
      url = (await this.client.profilePictureUrl(jid, 'image', 15_000)) || null;
    } catch (error) {
      const kind = classifyProfilePictureError(error);
      if (kind === 'rate-limited') return { kind };
      if (kind === 'error') return { kind, message: String(error?.message ?? error) };
    }
    try {
      await this.baileysCache.set(
        `profile_picture_url:${jid}`,
        url ?? '',
        BaileysStartupService.PROFILE_PICTURE_TTL_SECONDS,
      );
    } catch {
      // Best effort.
    }
    if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
      await this.prismaRepository.contact
        .updateMany({ where: { remoteJid: jid, instanceId: this.instanceId }, data: { profilePicUrl: url } })
        .catch(() => undefined);
    }
    return url ? { kind: 'picture', url, source: 'whatsapp' } : { kind: 'none', source: 'whatsapp' };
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

  private async refreshGroupSenderKey(groupJid: string): Promise<boolean> {
    const baileysConfig = this.configService.get<BaileysConfig>('BAILEYS');

    if (!baileysConfig.FORCE_GROUP_SENDER_KEY_REFRESH) return false;
    if (baileysConfig.FORCE_GROUP_SENDER_KEY_REFRESH_SKIP?.includes(this.instance.name)) return false;

    let clientRepairs = this.groupSenderKeyRepairs.get(this.client);
    if (!clientRepairs) {
      clientRepairs = new Map();
      this.groupSenderKeyRepairs.set(this.client, clientRepairs);
    }

    let repair = clientRepairs.get(groupJid);
    const isFirstRepairForConnection = !repair;

    if (!repair) {
      repair = this.client.repairGroupSenderKeyDistribution(groupJid).catch((error) => {
        clientRepairs.delete(groupJid);
        throw error;
      });
      clientRepairs.set(groupJid, repair);
    }

    if (isFirstRepairForConnection) {
      const result = await repair;
      this.logger.info(
        `Fully repaired sender keys for group ${groupJid}: ${result.participantCount} participants, ` +
          `${result.deviceCount} devices, ${result.sessionCount} sessions`,
      );
      return true;
    }

    await repair;

    // Baileys can retain stale device identities in sender-key-memory after a
    // group member changes phones. Use the client's cache-aware key store so
    // the next send redistributes the group sender key to current devices.
    // See docs/operations/baileys-group-sender-key-refresh.md. Identity
    // changes and participant-hash mismatches are repaired by the fork on
    // their own, so this fallback runs at most once per interval per group:
    // a burst of staff replies no longer re-fans the key to every device.
    this.groupSenderKeyResets ??= new WeakMap();
    let clientResets = this.groupSenderKeyResets.get(this.client);
    if (!clientResets) {
      clientResets = new Map();
      this.groupSenderKeyResets.set(this.client, clientResets);
    }
    const lastReset = clientResets.get(groupJid);
    if (lastReset !== undefined && Date.now() - lastReset < GROUP_SENDER_KEY_RESET_INTERVAL_MS) return false;
    clientResets.set(groupJid, Date.now());
    await this.client.authState.keys.set({
      'sender-key-memory': {
        [groupJid]: null,
      },
    });

    this.logger.debug(`Reset sender-key-memory for group ${groupJid}`);
    return false;
  }

  private async groupTransportOptions(jid: string): Promise<MiscMessageGenerationOptions> {
    if (!isJidGroup(jid)) return {};
    const usedFreshGroupMetadata = await this.refreshGroupSenderKey(jid);
    return { useCachedGroupMetadata: !usedFreshGroupMetadata };
  }

  private async sendMessage(
    sender: string,
    message: any,
    transport: BaileysTransportOptions,
    // participants?: GroupParticipant[],
  ) {
    sender = sender.toLowerCase();

    const {
      mentions,
      linkPreview,
      quoted,
      messageId,
      ephemeralExpiration,
      contextInfo,
      beforeTransport,
      signal,
      albumParentKey,
    } = transport;

    const option: any = { quoted, ...(await this.groupTransportOptions(sender)) };

    if (ephemeralExpiration) option.ephemeralExpiration = ephemeralExpiration;

    // NOTE: NÃO DEVEMOS GERAR O messageId AQUI, SOMENTE SE VIER INFORMADO POR PARAMETRO. A GERAÇÃO ANTERIOR IMPEDE O WZAP DE IDENTIFICAR A SOURCE.
    if (messageId) option.messageId = messageId;

    if (signal?.aborted) {
      const error = new Error('Outbound operation aborted before transport');
      error.name = 'OutboundOperationAborted';
      throw error;
    }
    await beforeTransport?.(sender);
    if (signal?.aborted) {
      const error = new Error('Outbound operation aborted after transport fencing');
      error.name = 'OutboundOperationAborted';
      throw error;
    }

    if (message['viewOnceMessage']) {
      const m = generateWAMessageFromContent(sender, message, {
        timestamp: new Date(),
        userJid: this.instance.wuid,
        messageId,
        quoted,
      });
      const id = await this.client.relayMessage(sender, message, { messageId });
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

    // Album container: Baileys builds albumMessage{expectedImageCount, expectedVideoCount}.
    if (message['album']) {
      return await this.client.sendMessage(
        sender,
        { album: message['album'] } as unknown as AnyMessageContent,
        option as unknown as MiscMessageGenerationOptions,
      );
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

    if (!message['audio'] && !message['poll'] && !message['sticker'] && sender != 'status@broadcast') {
      return await this.client.sendMessage(
        sender,
        {
          forward: { key: { remoteJid: this.instance.wuid, fromMe: true }, message },
          mentions,
          contextInfo: message['contextInfo'],
          ...(albumParentKey ? { albumParentKey } : {}),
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
    provenance?: OutboundMessageProvenance,
  ) {
    const isWA = await this.sendRecipients.resolve(
      number,
      async () =>
        (await this.cachedGroupRecipient(number)) ?? (await this.whatsappNumber({ numbers: [number] }))?.shift(),
      (resolved) => resolved?.exists === true,
    );

    if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast')) {
      throw new BadRequestException(isWA);
    }

    const sender = isWA.jid.toLowerCase();

    // we:Digital (owner, 2026-11-16): an API send (not Chatwoot's) gets its WhatsApp id planned and recorded
    // before transport, so the fromMe echo is told apart from a phone/linked-device message (origin api/native).
    if (!isIntegration) {
      const messageId = options?.messageId || generateMessageIDV2(this.client?.user?.id);
      options = { ...(options ?? {}), messageId } as Options;
      try {
        await recordApiSentMessage(this.prismaRepository as any, this.instanceId, messageId);
      } catch (error) {
        // The send never waits on attribution: without the record the echo is judged native.
        this.logger.error(`API sent-message record failed: ${error?.message ?? error}`);
      }
    }

    this.logger.verbose(`Sending message to ${sender}`);
    const albumParentKey = options?.albumParentKey
      ? { ...options.albumParentKey, remoteJid: options.albumParentKey.remoteJid || sender }
      : undefined;

    try {
      if (options?.delay) {
        this.logger.verbose(`Typing for ${options.delay}ms to ${sender}`);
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

      const linkPreview = options?.linkPreview != false ? undefined : false;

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
          if (options?.mentioned?.length) group = await this.client.groupMetadata(sender);
          else if (!cache.REDIS.ENABLED && !cache.LOCAL.ENABLED)
            group = await this.findGroup({ groupJid: sender }, 'inner');
          else group = await this.getGroupMetadataCache(sender);
          // group = await this.findGroup({ groupJid: sender }, 'inner');
        } catch {
          throw new NotFoundException('Group not found');
        }

        if (!group) {
          throw new NotFoundException('Group not found');
        }

        if (options?.mentionsEveryOne) {
          mentions = group.participants.map((participant) => participant.id);
        } else if (options?.mentioned?.length) {
          assertWhatsappMentionParticipants(options.mentioned.map(normalizeWhatsappJid), group.participants);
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
          buildBaileysTransportOptions({
            mentions,
            linkPreview,
            quoted,
            messageId: options?.messageId,
            ephemeralExpiration: group?.ephemeralDuration,
            beforeTransport: options?.beforeTransport,
            signal: options?.signal,
            albumParentKey,
          }),
        );
      } else {
        if (options?.mentioned?.length) throw new BadRequestException('WhatsApp mentions require a group');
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
          buildBaileysTransportOptions({
            mentions,
            linkPreview,
            quoted,
            messageId: options?.messageId,
            contextInfo,
            beforeTransport: options?.beforeTransport,
            signal: options?.signal,
            albumParentKey,
          }),
        );
      }

      this.recentOutboundMessages?.remember(messageSent);

      // Commit API delivery proof before optional history, media and webhook work.
      await options?.afterTransport?.(messageSent);

      if (Long.isLong(messageSent?.messageTimestamp)) {
        messageSent.messageTimestamp = messageSent.messageTimestamp?.toNumber();
      }

      const messageRaw = attachOutboundProvenance(this.prepareMessage(messageSent), provenance);

      const isMedia =
        messageSent?.message?.imageMessage ||
        messageSent?.message?.videoMessage ||
        messageSent?.message?.stickerMessage ||
        messageSent?.message?.ptvMessage ||
        messageSent?.message?.documentMessage ||
        messageSent?.message?.documentWithCaptionMessage ||
        messageSent?.message?.ptvMessage ||
        messageSent?.message?.audioMessage;

      const isVideo = messageSent?.message?.videoMessage;

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled && !isIntegration) {
        this.chatwootService.eventWhatsapp(
          Events.SEND_MESSAGE,
          { instanceName: this.instance.name, instanceId: this.instanceId },
          messageRaw,
        );
      }

      if (this.configService.get<Openai>('OPENAI').ENABLED && messageRaw?.message?.audioMessage) {
        const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
          where: { instanceId: this.instanceId },
          include: { OpenaiCreds: true },
        });

        if (openAiDefaultSettings && openAiDefaultSettings.openaiCredsId && openAiDefaultSettings.speechToText) {
          messageRaw.message.speechToText = `[audio] ${await this.openaiService.speechToText(messageRaw, this)}`;
        }
      }

      if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
        const msg = await this.prismaRepository.message.create({ data: messageRaw });

        if (isMedia && this.configService.get<S3>('S3').ENABLE) {
          try {
            if (isVideo && !this.configService.get<S3>('S3').SAVE_VIDEO) {
              throw new Error('Video upload is disabled.');
            }

            const message: any = messageRaw;

            // Verificação adicional para garantir que há conteúdo de mídia real
            const hasRealMedia = this.hasValidMediaContent(message);

            if (!hasRealMedia) {
              this.logger.warn('Message detected as media but contains no valid media content');
            } else {
              const media = await this.getBase64FromMediaMessage({ message }, true);

              if (!media) {
                this.logger.verbose('No valid media to upload (messageContextInfo only), skipping MinIO');
                return;
              }

              const { buffer, mediaType, fileName, size } = media;

              const mimetype = mimeTypes.lookup(fileName).toString();

              const fullName = join(
                `${this.instance.id}`,
                messageRaw.key.remoteJid,
                `${messageRaw.key.id}`,
                mediaType,
                fileName,
              );

              await s3Service.uploadFile(fullName, buffer, size.fileLength?.low, { 'Content-Type': mimetype });

              await this.prismaRepository.media.create({
                data: { messageId: msg.id, instanceId: this.instanceId, type: mediaType, fileName: fullName, mimetype },
              });

              const mediaUrl = await s3Service.getObjectUrl(fullName);

              messageRaw.message.mediaUrl = mediaUrl;

              await this.prismaRepository.message.update({ where: { id: msg.id }, data: messageRaw });
            }
          } catch (error) {
            this.logger.error(['Error on upload file to minio', error?.message, error?.stack]);
          }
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

      this.logger.verbose(messageSent);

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
      this.sendRecipients.delete(number);
      this.logger.error(JSON.stringify({ event: 'whatsapp_send_error', errorClass: error?.name || 'Error' }));
      if (
        ['OutboundBindingMismatch', 'OutboundMessageDeleted', 'OutboundOperationAborted', 'WhatsappNotReady'].includes(
          error?.name,
        )
      )
        throw error;
      throw new BadRequestException(error.toString());
    }
  }

  // Instance Controller
  public async sendPresence(data: SendPresenceDto) {
    try {
      const { number } = data;

      const isWA = (await this.whatsappNumber({ numbers: [number] }))?.shift();

      if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast')) {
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
  public async textMessage(data: SendTextDto, isIntegration = false, provenance?: OutboundMessageProvenance) {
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
        beforeTransport: data?.beforeTransport,
        afterTransport: data?.afterTransport,
        signal: data?.signal,
      },
      isIntegration,
      provenance,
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
        content: { image: { url: status.content }, caption: status.caption },
        option: { statusJidList: status.statusJidList },
      };
    }

    if (status.type === 'video') {
      return {
        content: { video: { url: status.content }, caption: status.caption },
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

  private async prepareMediaMessage(mediaMessage: MediaMessage) {
    try {
      this.throwIfOutboundAborted(mediaMessage.signal);
      const type = mediaMessage.mediatype === 'ptv' ? 'video' : mediaMessage.mediatype;

      let mediaInput: any;
      let responseContentType: unknown;
      if (mediaMessage.mediatype === 'image') {
        let imageBuffer: Buffer;
        if (isURL(mediaMessage.media)) {
          let config: any = { responseType: 'arraybuffer', signal: mediaMessage.signal };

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

          const prefetched = await outboundMediaPrefetch.take(mediaMessage.media);
          if (prefetched) {
            responseContentType = prefetched.contentType;
            imageBuffer = prefetched.data;
          } else {
            const response = await axios.get(mediaMessage.media, config);
            responseContentType = response.headers?.['content-type'];
            imageBuffer = Buffer.from(response.data, 'binary');
          }
          this.throwIfOutboundAborted(mediaMessage.signal);
        } else {
          imageBuffer = Buffer.from(mediaMessage.media, 'base64');
        }

        // A JPEG goes as is: re-encoding cost CPU on the send path, lost quality and
        // dropped the EXIF orientation. Other formats are still converted for WhatsApp.
        const isJpeg =
          imageBuffer.length > 3 && imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8 && imageBuffer[2] === 0xff;
        mediaInput = isJpeg ? imageBuffer : await sharp(imageBuffer).jpeg().toBuffer();
        this.throwIfOutboundAborted(mediaMessage.signal);
        mediaMessage.fileName ??= 'image.jpg';
        mediaMessage.mimetype = 'image/jpeg';
      } else {
        if (isURL(mediaMessage.media)) {
          let config: any = { responseType: 'arraybuffer', signal: mediaMessage.signal };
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
          const prefetched = await outboundMediaPrefetch.take(mediaMessage.media);
          if (prefetched) {
            responseContentType = prefetched.contentType;
            mediaInput = prefetched.data;
          } else {
            const response = await axios.get(mediaMessage.media, config);
            responseContentType = response.headers?.['content-type'];
            mediaInput = Buffer.from(response.data, 'binary');
          }
          this.throwIfOutboundAborted(mediaMessage.signal);
        } else {
          mediaInput = Buffer.from(mediaMessage.media, 'base64');
        }
      }

      const prepareMedia = await prepareWAMessageMedia(
        {
          [type]: mediaInput,
        } as any,
        { upload: this.client.waUploadToServer },
      );
      this.throwIfOutboundAborted(mediaMessage.signal);

      const mediaType = mediaMessage.mediatype + 'Message';
      const metadata = resolveMediaMessageMetadata({
        mediaType: mediaMessage.mediatype,
        mediaUrl: isURL(mediaMessage.media) ? mediaMessage.media : undefined,
        fileName: mediaMessage.fileName,
        mimetype: mediaMessage.mimetype,
        responseContentType,
      });
      mediaMessage.fileName = metadata.fileName;
      let mimetype = metadata.mimetype;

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
          if (error?.name === 'OutboundBindingMismatch' || error?.name === 'OutboundOperationAborted') throw error;
          this.logger.error(formatMediaPreparationErrorLog('whatsapp_media_duration_error', error));
          throw new Error(`Failed to get video duration: ${error.message}`);
        }
      }

      prepareMedia[mediaType].caption = mediaMessage?.caption;
      prepareMedia[mediaType].mimetype = mimetype;
      prepareMedia[mediaType].fileName = mediaMessage.fileName;

      if (mediaMessage.mediatype === 'video') {
        prepareMedia[mediaType].gifPlayback = false;
      }

      return generateWAMessageFromContent(
        '',
        { [mediaType]: { ...prepareMedia[mediaType] } },
        { userJid: this.instance.wuid },
      );
    } catch (error) {
      this.throwIfOutboundAborted(mediaMessage.signal);
      if (error?.name === 'OutboundBindingMismatch' || error?.name === 'OutboundOperationAborted') throw error;
      this.logger.error(formatMediaPreparationErrorLog('whatsapp_media_prepare_error', error));
      throw new InternalServerErrorException('Failed to prepare media message');
    }
  }

  private throwIfOutboundAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const error = new Error('Outbound operation aborted during media preparation');
    error.name = 'OutboundOperationAborted';
    throw error;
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

        let config: any = { responseType: 'arraybuffer' };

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
    if (buffer.length < 12) return false;

    return buffer.indexOf(Buffer.from('ANIM')) !== -1;
  }

  private isAnimated(image: string, buffer: Buffer): boolean {
    const lowerCaseImage = image.toLowerCase();

    if (lowerCaseImage.includes('.gif')) return true;

    if (lowerCaseImage.includes('.webp')) return this.isAnimatedWebp(buffer);

    return false;
  }

  public async mediaSticker(data: SendStickerDto, file?: any) {
    const mediaData: SendStickerDto = { ...data };

    if (file) mediaData.sticker = file.buffer.toString('base64');

    const convert = data?.notConvertSticker
      ? Buffer.from(data.sticker, 'base64')
      : await this.convertToWebP(data.sticker);
    const gifPlayback = data.sticker.includes('.gif');
    const result = await this.sendMessageWithTyping(
      data.number,
      { sticker: convert, gifPlayback },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );

    return result;
  }

  public async mediaMessage(
    data: SendMediaDto,
    file?: any,
    isIntegration = false,
    provenance?: OutboundMessageProvenance,
  ) {
    const mediaData: SendMediaDto = { ...data };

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
        beforeTransport: data?.beforeTransport,
        afterTransport: data?.afterTransport,
        signal: data?.signal,
        albumParentKey: data?.albumParentKey,
      },
      isIntegration,
      provenance,
    );

    return mediaSent;
  }

  // Only the albumMessage header; its media follow as mediaMessage with albumParentKey.
  public async albumContainerMessage(
    data: SendAlbumContainerDto,
    isIntegration = false,
    provenance?: OutboundMessageProvenance,
  ) {
    return await this.sendMessageWithTyping(
      data.number,
      { album: { expectedImageCount: data.expectedImageCount, expectedVideoCount: data.expectedVideoCount } } as any,
      {
        delay: data?.delay,
        presence: 'composing',
        messageId: data?.messageId,
        beforeTransport: data?.beforeTransport,
        afterTransport: data?.afterTransport,
        signal: data?.signal,
      },
      isIntegration,
      provenance,
    );
  }

  // A WhatsApp album: one albumMessage container, then every item as a normal media
  // message tied to it by messageContextInfo.messageAssociation (MEDIA_ALBUM).
  // Captions stay per item; the quote goes on the first item.
  public async albumMessage(data: SendAlbumDto, isIntegration = false, provenance?: OutboundMessageProvenance) {
    const items = data.items || [];
    const prepared = [];
    for (const item of items) {
      prepared.push(
        await this.prepareMediaMessage({
          number: data.number,
          mediatype: item.mediatype,
          mimetype: item.mimetype,
          media: item.media,
          caption: item.caption,
          fileName: item.fileName,
        } as SendMediaDto),
      );
    }

    const expectedImageCount = items.filter((item) => item.mediatype === 'image').length;
    const expectedVideoCount = items.filter((item) => item.mediatype === 'video').length;
    const album = await this.sendMessageWithTyping(
      data.number,
      { album: { expectedImageCount, expectedVideoCount } } as any,
      { delay: data?.delay, presence: 'composing' },
      isIntegration,
      provenance,
    );
    const albumParentKey = { remoteJid: album.key.remoteJid, fromMe: true, id: album.key.id };

    const sent = [];
    for (const [index, generate] of prepared.entries()) {
      sent.push(
        await this.sendMessageWithTyping(
          data.number,
          { ...generate.message },
          {
            quoted: index === 0 ? data?.quoted : undefined,
            mentionsEveryOne: index === 0 ? data?.mentionsEveryOne : undefined,
            mentioned: index === 0 ? data?.mentioned : undefined,
            albumParentKey,
          },
          isIntegration,
          provenance,
        ),
      );
    }

    return { album, items: sent };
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

  public async processAudio(audio: string, signal?: AbortSignal): Promise<Buffer> {
    this.throwIfOutboundAborted(signal);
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
        signal,
      });
      this.throwIfOutboundAborted(signal);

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

        const config: any = { responseType: 'stream', signal };

        const response = await axios.get(url, config);
        this.throwIfOutboundAborted(signal);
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
          if (signal?.aborted) {
            const error = new Error('Outbound operation aborted during audio preparation');
            error.name = 'OutboundOperationAborted';
            reject(error);
            return;
          }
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
          .audioBitrate('128k')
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

  public async audioWhatsapp(
    data: SendAudioDto,
    file?: any,
    isIntegration = false,
    provenance?: OutboundMessageProvenance,
  ) {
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
      let convert: Buffer;
      try {
        convert = await this.processAudio(mediaData.audio, data.signal);
      } catch (error) {
        this.throwIfOutboundAborted(data.signal);
        if (error?.name === 'OutboundBindingMismatch' || error?.name === 'OutboundOperationAborted') throw error;
        throw error;
      }
      this.throwIfOutboundAborted(data.signal);

      if (Buffer.isBuffer(convert)) {
        const result = this.sendMessageWithTyping<AnyMessageContent>(
          data.number,
          { audio: convert, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
          {
            presence: 'recording',
            delay: data?.delay,
            messageId: data?.messageId,
            beforeTransport: data?.beforeTransport,
            signal: data?.signal,
          },
          isIntegration,
          provenance,
        );

        return result;
      } else {
        throw new InternalServerErrorException('Failed to convert audio');
      }
    }

    return await this.sendMessageWithTyping<AnyMessageContent>(
      data.number,
      {
        audio: isURL(data.audio) ? { url: data.audio } : Buffer.from(data.audio, 'base64'),
        ptt: true,
        mimetype: 'audio/ogg; codecs=opus',
      },
      {
        presence: 'recording',
        delay: data?.delay,
        messageId: data?.messageId,
        beforeTransport: data?.beforeTransport,
        afterTransport: data?.afterTransport,
        signal: data?.signal,
      },
      isIntegration,
      provenance,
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
    if (data.buttons.length === 0) {
      throw new BadRequestException('At least one button is required');
    }

    const hasReplyButtons = data.buttons.some((btn) => btn.type === 'reply');

    const hasPixButton = data.buttons.some((btn) => btn.type === 'pix');

    const hasOtherButtons = data.buttons.some((btn) => btn.type !== 'reply' && btn.type !== 'pix');

    if (hasReplyButtons) {
      if (data.buttons.length > 3) {
        throw new BadRequestException('Maximum of 3 reply buttons allowed');
      }
      if (hasOtherButtons) {
        throw new BadRequestException('Reply buttons cannot be mixed with other button types');
      }
    }

    if (hasPixButton) {
      if (data.buttons.length > 1) {
        throw new BadRequestException('Only one PIX button is allowed');
      }
      if (hasOtherButtons) {
        throw new BadRequestException('PIX button cannot be mixed with other button types');
      }

      const message: proto.IMessage = {
        viewOnceMessage: {
          message: {
            interactiveMessage: {
              nativeFlowMessage: {
                buttons: [{ name: this.mapType.get('pix'), buttonParamsJson: this.toJSONString(data.buttons[0]) }],
                messageParamsJson: JSON.stringify({ from: 'api', templateId: v4() }),
              },
            },
          },
        },
      };

      return await this.sendMessageWithTyping(data.number, message, {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      });
    }

    const generate = await (async () => {
      if (data?.thumbnailUrl) {
        return await this.prepareMediaMessage({ mediatype: 'image', media: data.thumbnailUrl });
      }
    })();

    const buttons = data.buttons.map((value) => {
      return { name: this.mapType.get(value.type), buttonParamsJson: this.toJSONString(value) };
    });

    const message: proto.IMessage = {
      viewOnceMessage: {
        message: {
          interactiveMessage: {
            body: {
              text: (() => {
                let t = '*' + data.title + '*';
                if (data?.description) {
                  t += '\n\n';
                  t += data.description;
                  t += '\n';
                }
                return t;
              })(),
            },
            footer: { text: data?.footer },
            header: (() => {
              if (generate?.message?.imageMessage) {
                return {
                  hasMediaAttachment: !!generate.message.imageMessage,
                  imageMessage: generate.message.imageMessage,
                };
              }
            })(),
            nativeFlowMessage: {
              buttons: buttons,
              messageParamsJson: JSON.stringify({ from: 'api', templateId: v4() }),
            },
          },
        },
      },
    };

    return await this.sendMessageWithTyping(data.number, message, {
      delay: data?.delay,
      presence: 'composing',
      quoted: data?.quoted,
      mentionsEveryOne: data?.mentionsEveryOne,
      mentioned: data?.mentioned,
    });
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
    return await this.sendMessageWithTyping(
      data.number,
      {
        listMessage: {
          title: data.title,
          description: data.description,
          buttonText: data?.buttonText,
          footerText: data?.footerText,
          sections: data.sections,
          listType: 2,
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
   * One contact card (name + numbers) from a Chatwoot reply. Same transport
   * options as textMessage, so the durable queue keeps its planned WhatsApp id.
   */
  public async contactCardMessage(
    data: Metadata & { name: string; phones: string[] },
    isIntegration = false,
    provenance?: OutboundMessageProvenance,
  ) {
    if (!data.name?.trim() || !data.phones?.length)
      throw new BadRequestException('Contact name and number are required');
    return await this.sendMessageWithTyping(
      data.number,
      { contactMessage: { displayName: data.name.trim(), vcard: buildContactVcard(data.name, data.phones) } },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        messageId: data?.messageId,
        beforeTransport: data?.beforeTransport,
        afterTransport: data?.afterTransport,
        signal: data?.signal,
      },
      isIntegration,
      provenance,
    );
  }

  public async reactionMessage(data: SendReactionDto) {
    return await this.sendMessageWithTyping(data.key.remoteJid, {
      reactionMessage: { key: data.key, text: data.reaction },
    });
  }

  public async nativeForwardMessage(
    number: string,
    source: WAMessage,
    options?: Pick<Options, 'messageId' | 'beforeTransport' | 'signal'>,
  ) {
    const jid = createJid(number);
    const forward = nativeForwardSource(source);
    if (options?.signal?.aborted) {
      const error = new Error('Outbound operation aborted before native forward transport');
      error.name = 'OutboundOperationAborted';
      throw error;
    }
    // Native forwarding needs the same device/session/key freshness as ordinary
    // group sends. Complete preparation before crossing the durable send fence.
    const transportOptions = await this.groupTransportOptions(jid);
    if (options?.signal?.aborted) {
      const error = new Error('Outbound operation aborted during native forward preparation');
      error.name = 'OutboundOperationAborted';
      throw error;
    }
    await options?.beforeTransport?.();
    if (options?.signal?.aborted) {
      const error = new Error('Outbound operation aborted after native forward transport fencing');
      error.name = 'OutboundOperationAborted';
      throw error;
    }
    const messageSent = await this.client.sendMessage(
      jid,
      {
        forward,
        force: true,
      },
      { ...transportOptions, ...(options?.messageId ? { messageId: options.messageId } : {}) },
    );
    if (!messageSent?.key?.id) {
      throw new BadRequestException('Native forward returned empty message key');
    }
    this.recentOutboundMessages?.remember(messageSent);
    if (Long.isLong(messageSent.messageTimestamp)) {
      messageSent.messageTimestamp = messageSent.messageTimestamp.toNumber();
    }

    if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
      try {
        await persistNativeForwardMessage({
          repository: this.prismaRepository,
          instanceId: this.instanceId,
          messageRaw: this.prepareMessage(messageSent),
        });
      } catch (error) {
        this.logger.error(
          JSON.stringify({
            event: 'native_forward_persistence_deferred',
            providerMessageId: messageSent.key.id,
            errorClass: error?.name || 'Error',
          }),
        );
      }
    }

    return messageSent;
  }

  // Chat Controller
  public async whatsappNumber(data: WhatsAppNumberDto) {
    const jids: {
      groups: { number: string; jid: string }[];
      broadcast: { number: string; jid: string }[];
      users: { number: string; jid: string; name?: string }[];
    } = { groups: [], broadcast: [], users: [] };

    data.numbers.forEach((number) => {
      const jid = createJid(number);

      if (isJidGroup(jid)) {
        jids.groups.push({ number, jid });
      } else if (jid === 'status@broadcast') {
        jids.broadcast.push({ number, jid });
      } else {
        jids.users.push({ number, jid });
      }
    });

    const onWhatsapp: OnWhatsAppDto[] = [];

    // BROADCAST
    onWhatsapp.push(...jids.broadcast.map(({ jid, number }) => new OnWhatsAppDto(jid, false, number)));

    // GROUPS
    const groups = await Promise.all(
      jids.groups.map(async ({ jid, number }) => {
        const group = await this.findGroup({ groupJid: jid }, 'inner');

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
          this.logger.verbose(`Number ${user.number} found in cache`);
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
      const verifiedJids = new Set(verify.filter((v) => v.exists).map((v) => v.jid));
      await saveOnWhatsappCache(
        numbersToCache.map((user) => ({
          remoteJid: user.jid,
          lid: user.lid === 'lid' ? 'lid' : undefined,
          verified: verifiedJids.has(user.jid),
        })),
      );
    }

    return onWhatsapp;
  }

  public async markMessageAsRead(data: ReadMessageDto) {
    try {
      const keys: proto.IMessageKey[] = [];
      data.readMessages.forEach((read) => {
        if (isJidGroup(read.remoteJid) || isPnUser(read.remoteJid)) {
          keys.push({ remoteJid: read.remoteJid, fromMe: read.fromMe, id: read.id });
        }
      });
      await this.client.readMessages(keys);
      return { message: 'Read messages', read: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Read messages fail', error.toString());
    }
  }

  public async getLastMessage(number: string) {
    const jid = createJid(number);
    const candidates = Array.from(new Set([jid, number].filter(Boolean)));

    // When chat id is a phone JID, also try mapped @lid (and vice versa) for store lookup.
    try {
      if (typeof (this as any).resolvePhoneJidForLid === 'function' && String(jid).endsWith('@lid')) {
        const phone = await this.resolvePhoneJidForLid(jid);
        if (phone) candidates.push(phone);
      }
      if (String(jid).endsWith('@s.whatsapp.net') && this.client?.signalRepository?.lidMapping?.getLIDsForPNs) {
        const mappings = await this.client.signalRepository.lidMapping.getLIDsForPNs([jid]);
        const lid = mappings?.[0]?.lid;
        if (lid) candidates.push(lid);
      }
    } catch {
      // Mapping optional — fall through to stored candidates.
    }

    for (const remoteJid of Array.from(new Set(candidates.filter(Boolean)))) {
      // key->>'remoteJid' uses Msg_instance_remotejid_id_idx; Prisma's JSON path
      // filter compiles to key #> '{remoteJid}', which no index covers, and walked
      // every message of the instance.
      const latest = (await this.prismaRepository.$queryRaw`
        SELECT id FROM "Message"
        WHERE "instanceId" = ${this.instance.id} AND "key"->>'remoteJid' = ${remoteJid}
        ORDER BY "messageTimestamp" DESC
        LIMIT 1
      `) as { id: string }[];
      const messages = latest.length
        ? await this.prismaRepository.message.findMany({ where: { id: latest[0].id }, take: 1 })
        : [];
      if (messages.length > 0) {
        return messages[0] as unknown as LastMessage;
      }

      // Some WA builds store the alternate addressing mode on remoteJidAlt.
      const altMessages = await this.prismaRepository.message.findMany({
        where: { key: { path: ['remoteJidAlt'], equals: remoteJid }, instanceId: this.instance.id },
        orderBy: { messageTimestamp: 'desc' },
        take: 1,
      });
      if (altMessages.length > 0) {
        return altMessages[0] as unknown as LastMessage;
      }
    }

    // Last resort: Chatwoot contact_inbox source_id binding (phone / lid / jid string).
    for (const sourceId of Array.from(new Set([number, jid].filter(Boolean)))) {
      const bySource = await this.prismaRepository.message.findFirst({
        where: {
          instanceId: this.instance.id,
          chatwootContactInboxSourceId: sourceId,
        },
        orderBy: { messageTimestamp: 'desc' },
      });
      if (bySource) {
        return bySource as unknown as LastMessage;
      }
    }

    throw new NotFoundException('Messages not found');
  }

  public async archiveChat(data: ArchiveChatDto) {
    try {
      let last_message = data.lastMessage;
      let number = data.chat;

      if (!last_message && number) {
        last_message = await this.getLastMessage(number);
      } else if (last_message) {
        last_message.messageTimestamp = last_message?.messageTimestamp ?? Math.floor(Date.now() / 1000);
        number = last_message?.key?.remoteJid || number;
      }

      if (!last_message || Object.keys(last_message).length === 0) {
        throw new NotFoundException('Last message not found for archive');
      }

      // Refuse synthetic / stub keys — WhatsApp archive requires a real stored message.
      const lastKeyId = String((last_message as any)?.key?.id || '');
      if (!isUsableArchiveMessageKey(lastKeyId)) {
        throw new NotFoundException('Last message not found for archive');
      }

      // Must archive under the same JID as the stored last message (PN vs LID).
      const archiveJid = resolveArchiveChatJid({
        chat: number,
        lastMessageRemoteJid: (last_message as any)?.key?.remoteJid,
      });
      if (!archiveJid) {
        throw new NotFoundException('Last message not found for archive');
      }

      const minimalLastMessage = {
        key: (last_message as any).key,
        messageTimestamp: Number((last_message as any).messageTimestamp) || Math.floor(Date.now() / 1000),
      };

      await this.client.chatModify(
        { archive: data.archive, lastMessages: [minimalLastMessage] },
        createJid(archiveJid),
      );

      return { chatId: createJid(archiveJid), archived: data.archive };
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      throw new InternalServerErrorException({
        archived: false,
        message: ['An error occurred while archiving the chat. Open a calling.', error.toString()],
      });
    }
  }

  /** Mute / unmute a 1:1 or group chat. `mute` is mute-until ms timestamp, or null to unmute. */
  public async muteChat(data: { number: string; mute: number | null }) {
    const jid = createJid(data.number);
    await this.client.chatModify({ mute: data.mute }, jid);
    return { chatId: jid, muted: data.mute != null };
  }

  /** Pin / unpin a 1:1 or group chat. */
  public async pinChat(data: { number: string; pin: boolean }) {
    const jid = createJid(data.number);
    await this.client.chatModify({ pin: data.pin }, jid);
    return { chatId: jid, pinned: data.pin };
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
            where: { instanceId: this.instanceId, key: { path: ['id'], equals: messageId } },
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

  // Baileys' download never settles when the CDN stream fails mid-body: it pipes
  // the HTTP body into the decipher with .pipe(), which does not forward source
  // errors, so `for await` over the output waits forever (task 67: a 52 MB group
  // video held 12 instances' Chatwoot deliveries and their chat lanes for a day).
  // Every download is bounded; a timeout is a transient media failure.
  public async getBase64FromMediaMessage(data: getBase64FromMediaMessageDto, getBuffer = false) {
    const started = Date.now();
    const result = await waitAtMost(
      this.getBase64FromMediaMessageUnbounded(data, getBuffer),
      WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS,
    );
    if (result.settled) return result.value;
    this.logger.error(
      JSON.stringify({
        event: 'whatsapp_media_download_timeout',
        instanceId: this.instanceId,
        messageType:
          typeof (data?.message as any)?.messageType === 'string' ? (data.message as any).messageType : undefined,
        waitedMs: Date.now() - started,
      }),
    );
    throw new Error(WHATSAPP_MEDIA_DOWNLOAD_TIMED_OUT);
  }

  private async getBase64FromMediaMessageUnbounded(data: getBase64FromMediaMessageDto, getBuffer = false) {
    try {
      const m = data?.message;
      const convertToMp4 = data?.convertToMp4 ?? false;

      const msg = m?.message ? m : ((await this.getMessage(m.key, true)) as proto.IWebMessageInfo);

      if (!msg) {
        throw 'Message not found';
      }

      const nativeMediaEnvelope = structuredClone(msg);

      for (const subtype of MessageSubtype) {
        if (msg.message[subtype]) {
          msg.message = msg.message[subtype].message;
        }
      }

      if ('messageContextInfo' in msg.message && Object.keys(msg.message).length === 1) {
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

      // Stored and frozen payloads carry protobuf bytes as base64 strings,
      // numeric-key objects or Buffer JSON. Baileys derives keys with HKDF over
      // raw bytes (a string or Buffer JSON yields a wrong key: "bad decrypt").
      for (const field of ['mediaKey', 'fileSha256', 'fileEncSha256']) {
        const bytes = nativeMediaBytes(mediaMessage[field]);
        if (bytes) msg.message[mediaType][field] = bytes;
      }

      let buffer: Buffer;

      try {
        buffer = await downloadMediaMessage({ key: msg?.key, message: msg?.message }, 'buffer', {});
      } catch (error) {
        if (expiredNativeMediaStatus(error)) {
          buffer = await refreshExpiredNativeMedia({
            error,
            instanceId: this.instanceId,
            original: nativeMediaEnvelope,
            requestedKey: m?.key,
            message: { ...msg, key: msg.key as WAMessageKey },
            type: mediaType,
            readSource: () =>
              this.prismaRepository.message.findMany({
                where: {
                  instanceId: this.instanceId,
                  AND: [
                    { key: { path: ['id'], equals: nativeMediaEnvelope.key.id } },
                    { key: { path: ['remoteJid'], equals: nativeMediaEnvelope.key.remoteJid } },
                    { key: { path: ['fromMe'], equals: nativeMediaEnvelope.key.fromMe } },
                  ],
                },
                take: 2,
              }),
            refresh: (message) => this.client.updateMediaMessage(message),
            persistPointers: async (source, pointers) => {
              const message = structuredClone(source.message) as Record<string, any>;
              message[mediaType] = { ...message[mediaType], ...pointers };
              const saved = await this.prismaRepository.message.updateMany({
                where: {
                  id: source.id,
                  instanceId: this.instanceId,
                  key: { equals: source.key },
                  message: { equals: source.message },
                  messageType: source.messageType,
                  messageTimestamp: source.messageTimestamp,
                },
                data: { message },
              });
              if (saved.count !== 1) throw new Error('native_media_refresh_persistence_CAS_refused');
            },
            download: async (message, byteLimit) => {
              const stream = await downloadMediaMessage(message, 'stream', {});
              const chunks: Buffer[] = [];
              let bytes = 0;
              try {
                for await (const chunk of stream) {
                  bytes += chunk.length;
                  if (bytes > byteLimit) throw new Error('native_media_refresh_bytes_exceeded');
                  chunks.push(Buffer.from(chunk));
                }
                return Buffer.concat(chunks);
              } catch (failure) {
                stream.destroy();
                throw failure;
              }
            },
          });
        } else {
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

        let config: any = { responseType: 'arraybuffer' };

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

  public async updateMessage(data: UpdateMessageDto, mentioned: string[] = []) {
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
      }

      const previousEdit = oldMessage?.id
        ? await this.prismaRepository.messageUpdate.findFirst({
            where: { messageId: oldMessage.id, instanceId: this.instanceId, status: 'EDITED' },
          })
        : null;
      const legacyOperation =
        previousEdit && !oldMessage?.contextInfo?.[ORIGINAL_WHATSAPP_TIMESTAMP]
          ? await this.prismaRepository.chatwootOutboundOperation.findFirst({
              where: {
                instanceId: this.instanceId,
                plannedWhatsappMessageId: data.key.id,
                state: 'completed',
                transportOutcomeUnresolved: false,
              },
              select: { sentAt: true },
            })
          : null;
      const originalTimestamp = originalWhatsappTimestamp(
        oldMessage,
        !!previousEdit || oldMessage?.status === 'EDITED',
        legacyOperation?.sentAt,
      );
      if (!whatsappEditAllowed(oldMessage, originalTimestamp)) {
        const expired = originalTimestamp !== null && Math.floor(Date.now() / 1000) - originalTimestamp >= 15 * 60;
        throw new BadRequestException(expired ? 'whatsapp_edit_time_expired' : 'whatsapp_edit_restricted');
      }

      if (mentioned.length) {
        if (!isJidGroup(jid)) throw new BadRequestException('WhatsApp mentions require a group');
        const group = await this.client.groupMetadata(jid);
        assertWhatsappMentionParticipants(mentioned, group.participants);
      }
      const messageSent = await this.client.sendMessage(jid, {
        ...(options as any),
        mentions: mentioned,
        edit: oldMessage.key,
      });
      if (messageSent) {
        const editedMessage =
          messageSent?.message?.protocolMessage || messageSent?.message?.editedMessage?.message?.protocolMessage;

        if (editedMessage) {
          this.sendDataWebhook(Events.SEND_MESSAGE_UPDATE, editedMessage);

          const messageId = editedMessage.key?.id;
          if (messageId && this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
            let message = await this.prismaRepository.message.findFirst({
              where: { instanceId: this.instanceId, key: { path: ['id'], equals: messageId } },
            });
            if (!message) throw new NotFoundException('Message not found');

            if (!(message.key.valueOf() as any).fromMe) {
              throw new BadRequestException('You cannot edit others messages');
            }
            if ((message.key.valueOf() as any)?.deleted) {
              throw new BadRequestException('You cannot edit deleted messages');
            }

            if (oldMessage.messageType === 'extendedTextMessage') {
              oldMessage.message.extendedTextMessage.text = data.text;
            } else if (oldMessage.messageType === 'conversation') {
              oldMessage.message.conversation = data.text;
            } else {
              oldMessage.message[oldMessage.messageType].caption = data.text;
            }
            message = await this.prismaRepository.message.update({
              where: { id: message.id },
              data: {
                message: oldMessage.message,
                status: 'EDITED',
                contextInfo: { ...(oldMessage.contextInfo || {}), [ORIGINAL_WHATSAPP_TIMESTAMP]: originalTimestamp },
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
          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled)
            await this.chatwootService.eventWhatsapp(
              'send.message.update',
              { instanceName: this.instance.name, instanceId: this.instance.id },
              editedMessage,
            );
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
  private async updateGroupMetadataCache(groupJid: string) {
    try {
      const meta = await this.client.groupMetadata(groupJid);

      const cacheConf = this.configService.get<CacheConf>('CACHE');

      if ((cacheConf?.REDIS?.ENABLED && cacheConf?.REDIS?.URI !== '') || cacheConf?.LOCAL?.ENABLED) {
        this.logger.verbose(`Updating cache for group: ${groupJid}`);
        await groupMetadataCache.set(groupJid, { timestamp: Date.now(), data: meta });
      }

      return meta;
    } catch (error) {
      this.logger.error(error);
      return null;
    }
  }

  // A group send only needs to know the group exists: answer from the cached
  // metadata (the same source Baileys uses for the send) instead of a live
  // groupMetadata plus profile-picture query. A miss falls back to whatsappNumber.
  private async cachedGroupRecipient(number: string): Promise<OnWhatsAppDto | undefined> {
    const jid = createJid(number);
    if (!isJidGroup(jid)) return undefined;
    const group = await this.getGroupMetadataCache(jid).catch((): null => null);
    return group?.id ? new OnWhatsAppDto(group.id, true, number, group.subject) : undefined;
  }

  private getGroupMetadataCache = async (groupJid: string) => {
    if (!isJidGroup(groupJid)) return null;

    const cacheConf = this.configService.get<CacheConf>('CACHE');

    if ((cacheConf?.REDIS?.ENABLED && cacheConf?.REDIS?.URI !== '') || cacheConf?.LOCAL?.ENABLED) {
      if (await groupMetadataCache?.has(groupJid)) {
        console.log(`Cache request for group: ${groupJid}`);
        const meta = await groupMetadataCache.get(groupJid);

        // Stale entries refresh in the background; a send never waits for it.
        if (Date.now() - meta.timestamp > 3600000) {
          void this.updateGroupMetadataCache(groupJid);
        }

        return meta.data;
      }

      console.log(`Cache request for group: ${groupJid} - not found`);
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

        let config: any = { responseType: 'arraybuffer' };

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
        size: group.participants.length,
        creation: group.creation,
        owner: group.owner,
        desc: group.desc,
        descId: group.descId,
        restrict: group.restrict,
        announce: group.announce,
        participants: group.participants,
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

  public async requestGroupHistory(data: RequestGroupHistoryDto) {
    const me = this.client?.authState?.creds?.me;
    if (this.localSettings.groupsIgnore || !me?.id) {
      throw new BadRequestException('Group history requires an authenticated instance with group ingestion enabled');
    }
    const group = await this.client.groupMetadata(data.remoteJid);
    const owners = [me.id, me.lid].filter(Boolean).map(toCanonicalHistoryJid);
    const member = group.participants.some((participant) =>
      [participant.id, participant.phoneNumber].some((jid) => jid && owners.includes(toCanonicalHistoryJid(jid))),
    );
    if (!member) throw new BadRequestException('The authenticated instance must participate in this group');

    let key: proto.IMessageKey = { remoteJid: data.remoteJid, fromMe: false };
    let timestamp = Date.now();
    if (data.messageId) {
      const messages = await this.prismaRepository.message.findMany({
        where: { instanceId: this.instanceId, key: { path: ['id'], equals: data.messageId } },
        take: 2,
      });
      const message = messages.length === 1 ? messages[0] : null;
      const nativeKey = message?.key as proto.IMessageKey;
      if (!message || nativeKey?.remoteJid !== data.remoteJid || typeof nativeKey.fromMe !== 'boolean') {
        throw new BadRequestException('One native group message from this instance is required');
      }
      key = nativeKey;
      timestamp = message.messageTimestamp * 1000;
    }
    // The protobuf permits an absent oldestMsgId for a timestamp-only query.
    // The primary device supplies all message keys; no local message is invented.
    const requestId = await this.client.fetchMessageHistory(data.count, key, timestamp);
    return { status: 'requested', requestId, remoteJid: data.remoteJid, count: data.count };
  }

  public async fetchAllGroups(getParticipants: GetParticipant) {
    const fetch = Object.values(await this?.client?.groupFetchAllParticipating());

    let groups = [];
    for (const group of fetch) {
      const picture = await this.profilePicture(group.id);

      const result = {
        id: group.id,
        subject: group.subject,
        subjectOwner: group.subjectOwner,
        subjectTime: group.subjectTime,
        pictureUrl: picture?.profilePictureUrl,
        size: group.participants.length,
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
        result['participants'] = group.participants;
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
        where: {
          instanceId: this.instanceId,
          remoteJid: { in: participants.flatMap((p) => [p.id, p.phoneNumber, p.lid].filter(Boolean)) },
        },
        select: { remoteJid: true, pushName: true, profilePicUrl: true },
      });
      const contactIndexes = new Map<string, number>();
      contacts.forEach((contact, index) => {
        if (!contactIndexes.has(contact.remoteJid)) contactIndexes.set(contact.remoteJid, index);
      });
      const parsedParticipants = participants.map((participant) => {
        // Preserve the first returned contact across all aliases, not an alias-priority policy.
        let contactIndex = contacts.length;
        for (const jid of [participant.id, participant.phoneNumber, participant.lid]) {
          const index = contactIndexes.get(jid);
          if (index !== undefined && index < contactIndex) contactIndex = index;
        }
        const contact = contacts[contactIndex];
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
      const updateParticipants = await this.client.groupParticipantsUpdate(
        update.groupJid,
        participants,
        update.action,
      );
      return { updateParticipants: updateParticipants };
    } catch (error) {
      throw new BadRequestException('Error updating participants', error.toString());
    }
  }

  public async updateGSetting(update: GroupUpdateSettingDto) {
    try {
      const updateSetting = await this.client.groupSettingUpdate(update.groupJid, update.action);
      return { updateSetting: updateSetting };
    } catch (error) {
      throw new BadRequestException('Error updating setting', error.toString());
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

  private prepareMessage(message: proto.IWebMessageInfo): any {
    const contentType = getContentType(message.message);
    const contentMsg = message?.message[contentType] as any;

    const messageRaw = {
      key: message.key, // Save key exactly as it comes from Baileys
      pushName: fitVarChar(
        message.pushName ||
          (message.key.fromMe
            ? 'Você'
            : message?.participant || (message.key?.participant ? message.key.participant.split('@')[0] : null)),
      ),
      status: status[message.status],
      message: this.deserializeMessageBuffers({ ...message.message }),
      contextInfo: this.deserializeMessageBuffers(contentMsg?.contextInfo),
      messageType: contentType || 'unknown',
      messageTimestamp: Long.isLong(message.messageTimestamp)
        ? message.messageTimestamp.toNumber()
        : (message.messageTimestamp as number),
      instanceId: this.instanceId,
      source: getDevice(message.key.id),
    };

    if (!messageRaw.status && message.key.fromMe === false) {
      messageRaw.status = status[3]; // DELIVERED MESSAGE
    }

    if (messageRaw.message.extendedTextMessage) {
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

    return messageRaw;
  }

  public async resolvePhoneJidForLid(lid: string): Promise<string | null> {
    if (!lid?.endsWith('@lid')) {
      return null;
    }

    try {
      const phoneJid = await this.client.signalRepository.lidMapping.getPNForLID(lid);
      return phoneJid && isPnUser(phoneJid) ? phoneJid : null;
    } catch (error) {
      this.logger.warn(`Unable to resolve LID ${lid}: ${error?.message || error}`);
      return null;
    }
  }

  public async refreshLidMappingsForPhoneJids(phoneJids: string[]) {
    const uniquePhoneJids = Array.from(new Set(phoneJids.filter((jid) => isPnUser(jid))));
    const refreshedLids = new Set<string>();
    const batchSize = 50;

    for (let offset = 0; offset < uniquePhoneJids.length; offset += batchSize) {
      const mappings = await this.client.signalRepository.lidMapping.getLIDsForPNs(
        uniquePhoneJids.slice(offset, offset + batchSize),
      );
      mappings?.forEach((mapping) => refreshedLids.add(mapping.lid));
      if (offset + batchSize < uniquePhoneJids.length) {
        await delay(250);
      }
    }

    return {
      attemptedPhoneJids: uniquePhoneJids.length,
      refreshedMappings: refreshedLids.size,
    };
  }

  public async resolveGroupName(groupJid: string): Promise<string | null> {
    if (!isJidGroup(groupJid)) {
      return null;
    }

    const group = await this.getGroupMetadataCache(groupJid);
    return group?.subject || group?.Name || null;
  }

  // One native row per WhatsApp key: a notify retransmission of a stored key
  // (same content type, or a blank sender-key-only copy) is not stored again.
  private async isStoredRetransmission(type: string, messageRaw: any): Promise<boolean> {
    if (type !== 'notify' || typeof messageRaw?.key?.id !== 'string') return false;
    const existing = await this.prismaRepository.message.findMany({
      where: {
        instanceId: this.instanceId,
        AND: [
          { key: { path: ['id'], equals: messageRaw.key.id } },
          { key: { path: ['remoteJid'], equals: messageRaw.key.remoteJid } },
          { key: { path: ['fromMe'], equals: messageRaw.key.fromMe } },
        ],
      },
      select: { messageType: true, status: true, key: true, participant: true },
      take: 3,
    });
    return isNativeRetransmission(existing, messageRaw);
  }

  // Any native row of this exact WhatsApp key (all content types).
  private async hasNativeRowForKey(messageRaw: any): Promise<boolean> {
    if (typeof messageRaw?.key?.id !== 'string') return false;
    const existing = await this.prismaRepository.message.findFirst({
      where: {
        instanceId: this.instanceId,
        AND: [
          { key: { path: ['id'], equals: messageRaw.key.id } },
          { key: { path: ['remoteJid'], equals: messageRaw.key.remoteJid } },
          { key: { path: ['fromMe'], equals: messageRaw.key.fromMe } },
        ],
      },
      select: { id: true },
    });
    return Boolean(existing);
  }

  private async retainNativeMessageMedia(received: proto.IWebMessageInfo, messageRaw: any, msg: any) {
    const isMedia =
      received?.message?.imageMessage ||
      received?.message?.videoMessage ||
      received?.message?.stickerMessage ||
      received?.message?.documentMessage ||
      received?.message?.documentWithCaptionMessage ||
      received?.message?.ptvMessage ||
      received?.message?.audioMessage;
    const isVideo = received?.message?.videoMessage;
    if (isMedia) {
      if (this.configService.get<S3>('S3').ENABLE) {
        try {
          if (isVideo && !this.configService.get<S3>('S3').SAVE_VIDEO) {
            this.logger.warn('Video upload is disabled. Skipping video upload.');
            // Skip video upload by returning early from this block
            return;
          }

          const message: any = received;

          // Verificação adicional para garantir que há conteúdo de mídia real
          const hasRealMedia = this.hasValidMediaContent(message);

          if (!hasRealMedia) {
            this.logger.warn('Message detected as media but contains no valid media content');
          } else {
            const media = await this.getBase64FromMediaMessage({ message }, true);

            if (!media) {
              this.logger.verbose('No valid media to upload (messageContextInfo only), skipping MinIO');
              return;
            }

            const { buffer, mediaType, fileName, size } = media;
            const mimetype = mimeTypes.lookup(fileName).toString();
            const fullName = join(
              `${this.instance.id}`,
              received.key.remoteJid,
              mediaType,
              `${Date.now()}_${fileName}`,
            );
            await s3Service.uploadFile(fullName, buffer, size.fileLength?.low, { 'Content-Type': mimetype });

            await this.prismaRepository.media.create({
              data: {
                messageId: msg.id,
                instanceId: this.instanceId,
                type: mediaType,
                fileName: fullName,
                mimetype,
              },
            });

            const mediaUrl = await s3Service.getObjectUrl(fullName);

            messageRaw.message.mediaUrl = mediaUrl;

            await this.prismaRepository.message.update({ where: { id: msg.id }, data: messageRaw });
          }
        } catch (error) {
          this.logger.error(['Error on upload file to minio', error?.message, error?.stack]);
        }
      }
    }
  }

  private async syncChatwootLostMessages(awaitFullHistory = false) {
    if (this.isManagedHistoryReconciliation() || !this.localChatwoot?.importMessages) return;
    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
      if (!awaitFullHistory) {
        this.chatwootService
          .syncLostMessages({ instanceName: this.instance.name })
          .then(() => this.chatwootService.reconcileStoredLidContacts({ instanceName: this.instance.name }))
          .catch((error) => this.logger.error(`Unable to run startup Chatwoot history reconciliation: ${error}`));
      }

      // Generate ID for this cron task and store in cache
      const cronId = cuid();
      const cronKey = `chatwoot:syncLostMessages`;
      await this.chatwootService.getCache()?.hSet(cronKey, this.instance.name, cronId);

      const task = cron.schedule('*/30 * * * * *', async () => {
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
        this.chatwootService.syncLostMessages({ instanceName: this.instance.name });
      });
      task.start();

      const reconcileCronId = cuid();
      const reconcileCronKey = `chatwoot:reconcileLidContacts`;
      await this.chatwootService.getCache()?.hSet(reconcileCronKey, this.instance.name, reconcileCronId);

      const reconcileTask = cron.schedule('15 3 * * *', async () => {
        const cache = this.chatwootService.getCache();
        if (cache) {
          const storedId = await cache.hGet(reconcileCronKey, this.instance.name);
          if (storedId && storedId !== reconcileCronId) {
            this.logger.info(
              `Stopping reconcileStoredLidContacts cron - ID mismatch: ${reconcileCronId} vs ${storedId}`,
            );
            reconcileTask.stop();
            return;
          }
        }
        await this.chatwootService.reconcileStoredLidContacts({ instanceName: this.instance.name });
      });
      reconcileTask.start();
    }
  }

  /** One second of a chat: its unread recount runs once, not once per message. */
  private messageSecondKey(remoteJid: string, timestamp: number, fromMe: string): string {
    return `${this.instanceId}_${remoteJid}_${timestamp}_${fromMe}`;
  }

  private ownerReadRowsOfChat(rows: OwnerReadRow[], remoteJid: string): Promise<OwnerReadRow[]> {
    return selectOwnerReadRows(rows, remoteJid, async (lid) => {
      const phoneJid = await this.resolvePhoneJidForLid(lid);
      return phoneJid ? jidNormalizedUser(phoneJid) : null;
    });
  }

  /**
   * The phone owner read these stored messages of one chat. The read covers them and
   * older ones, never another message: the time of the read says nothing about what
   * was on the screen. `recount` collects the chats whose counter the caller renews.
   */
  private async applyOwnerRead(
    rows: OwnerReadRow[],
    remoteJid: string,
    readTimestamp: number,
    recount?: Record<string, true>,
  ): Promise<void> {
    const newest = newestOwnerReadRow(rows);
    if (!newest) return;

    // The stored chat id can differ from the receipt's (LID and phone id of one client).
    const storedChats = [...new Set(rows.map((row) => row.key.remoteJid))];
    for (const storedJid of storedChats) {
      const ids = rows.filter((row) => row.key.remoteJid === storedJid).map((row) => row.id);
      const updated = await this.updateMessagesReadBefore(storedJid, newest.messageTimestamp, ids);
      if (recount) recount[storedJid] = true;
      else if (updated) void this.updateChatUnreadMessages(storedJid);
    }

    await this.forwardChatwootOwnerRead({
      remoteJid,
      storedJid: newest.key.remoteJid,
      readTimestamp: readTimestamp || newest.messageTimestamp,
      before: newest.messageTimestamp,
      named: newest,
    });
  }

  /**
   * A reply from the phone names no message, so it covers those of earlier seconds only.
   * Chatwoot tells a person's reply from an automatic one by the reply's own time.
   */
  private applyOwnReplyRead(remoteJid: string, replyTimestamp: number): Promise<void> {
    return this.applyReadUpTo(remoteJid, replyTimestamp, replyTimestamp);
  }

  /** A read that names no stored message: covers those sent before `before`. */
  private async applyReadUpTo(remoteJid: string, before: number, readTimestamp: number): Promise<void> {
    const updated = await this.updateMessagesReadBefore(remoteJid, before);
    if (updated) void this.updateChatUnreadMessages(remoteJid);
    await this.forwardChatwootOwnerRead({ remoteJid, storedJid: remoteJid, readTimestamp, before });
  }

  /** Marks incoming messages sent before `timestamp`, and the named ones, as read. */
  private async updateMessagesReadBefore(
    remoteJid: string,
    timestamp: number,
    namedIds: string[] = [],
  ): Promise<number> {
    let updated = 0;
    await ownerReadRunner.run(`${this.instanceId}|${remoteJid}`, async () => {
      // Use raw SQL to avoid JSON path issues
      updated = await this.prismaRepository.$executeRaw`
        UPDATE "Message"
        SET "status" = ${status[4]}
        WHERE "instanceId" = ${this.instanceId}
        AND "key"->>'remoteJid' = ${remoteJid}
        AND ("key"->>'fromMe')::boolean = false
        AND "messageTimestamp" <= ${timestamp}
        AND ("messageTimestamp" < ${timestamp} OR "id" = ANY(${namedIds}::text[]))
        AND ("status" IS NULL OR "status" = ${status[3]})
      `;
    });
    return updated;
  }

  /**
   * Tells Chatwoot the newest message this read covers: the named one, or the newest
   * older one Chatwoot knows while the named one has no Chatwoot id yet.
   */
  private async forwardChatwootOwnerRead(read: {
    remoteJid: string;
    storedJid: string;
    readTimestamp: number;
    before: number;
    named?: OwnerReadRow;
  }): Promise<void> {
    const chatwoot = this.configService.get<Chatwoot>('CHATWOOT');
    if (!chatwoot.ENABLED || !chatwoot.READ_STATE_INGRESS_TOKEN || !this.localChatwoot?.enabled) return;

    const { remoteJid, readTimestamp, named } = read;
    let message: Pick<OwnerReadRow, 'chatwootMessageId' | 'chatwootConversationId'> | undefined = named;
    if (!message?.chatwootMessageId || !message.chatwootConversationId) {
      const messages = (await this.prismaRepository.$queryRaw`
        SELECT "chatwootMessageId", "chatwootConversationId"
        FROM "Message"
        WHERE "instanceId" = ${this.instanceId}
        AND "key"->>'remoteJid' = ${read.storedJid}
        AND ("key"->>'fromMe')::boolean = false
        AND "messageTimestamp" < ${read.before}
        AND "chatwootMessageId" IS NOT NULL
        AND "chatwootConversationId" IS NOT NULL
        ORDER BY "messageTimestamp" DESC, "chatwootMessageId" DESC
        LIMIT 1
      `) as { chatwootMessageId: number; chatwootConversationId: number }[];
      message = messages[0];
    }
    if (!message) return;

    const sourceCursor = buildWhatsAppReadCursor({
      instanceId: this.instanceId,
      remoteJid,
      readTimestamp,
      chatwootMessageId: message.chatwootMessageId,
    });
    const cacheKey = `chatwoot:owner-read:${sourceCursor}`;
    if (await this.baileysCache.get(cacheKey)) return;

    try {
      const result = await this.chatwootService.externalRead(
        { instanceName: this.instance.name, instanceId: this.instanceId },
        {
          conversationId: message.chatwootConversationId,
          messageId: message.chatwootMessageId,
          sourceCursor,
        },
      );
      if (!result) return;

      await this.baileysCache.set(cacheKey, true, this.MESSAGE_CACHE_TTL_SECONDS);
      this.logger.info(
        `WhatsApp owner read forwarded: remoteJid=${remoteJid} conversation=${message.chatwootConversationId} ` +
          `message=${message.chatwootMessageId} ownersUpdated=${result.owners_updated ?? 0} ` +
          `ownersUnchanged=${result.owners_unchanged ?? 0}`,
      );
    } catch (error) {
      const status = (error as any)?.response?.status;
      const reason = (error as any)?.response?.data?.error;
      this.logger.warn(
        `Unable to forward WhatsApp owner read for ${remoteJid}: ` +
          (status
            ? `Chatwoot ${status}${reason ? ` (${String(reason).slice(0, 200)})` : ''}`
            : formatCaughtError(error)),
      );
    }
  }

  private async updateChatUnreadMessages(remoteJid: string): Promise<number> {
    const [chat, unreadMessages] = await Promise.all([
      this.prismaRepository.chat.findUnique({
        where: { instanceId_remoteJid: { instanceId: this.instanceId, remoteJid } },
      }),
      // Use raw SQL to avoid JSON path issues
      this.prismaRepository.$queryRaw`
        SELECT COUNT(*)::int as count FROM "Message"
        WHERE "instanceId" = ${this.instanceId}
        AND "key"->>'remoteJid' = ${remoteJid}
        AND ("key"->>'fromMe')::boolean = false
        AND "status" = ${status[3]}
      `.then((result: any[]) => result[0]?.count || 0),
    ]);

    if (chat && chat.unreadMessages !== unreadMessages) {
      await this.prismaRepository.chat.update({ where: { id: chat.id }, data: { unreadMessages } });
    }

    return unreadMessages;
  }

  private async addLabel(labelId: string, instanceId: string, chatId: string) {
    const id = cuid();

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

  private async removeLabel(labelId: string, instanceId: string, chatId: string) {
    const id = cuid();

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
          keyFilters?.id ? { key: { path: ['id'], equals: keyFilters?.id } } : {},
          keyFilters?.fromMe ? { key: { path: ['fromMe'], equals: keyFilters?.fromMe } } : {},
          keyFilters?.participant ? { key: { path: ['participant'], equals: keyFilters?.participant } } : {},
          {
            OR: [
              keyFilters?.remoteJid ? { key: { path: ['remoteJid'], equals: keyFilters?.remoteJid } } : {},
              keyFilters?.remoteJidAlt ? { key: { path: ['remoteJidAlt'], equals: keyFilters?.remoteJidAlt } } : {},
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
          keyFilters?.id ? { key: { path: ['id'], equals: keyFilters?.id } } : {},
          keyFilters?.fromMe ? { key: { path: ['fromMe'], equals: keyFilters?.fromMe } } : {},
          keyFilters?.participant ? { key: { path: ['participant'], equals: keyFilters?.participant } } : {},
          {
            OR: [
              keyFilters?.remoteJid ? { key: { path: ['remoteJid'], equals: keyFilters?.remoteJid } } : {},
              keyFilters?.remoteJidAlt ? { key: { path: ['remoteJidAlt'], equals: keyFilters?.remoteJidAlt } } : {},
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
}
