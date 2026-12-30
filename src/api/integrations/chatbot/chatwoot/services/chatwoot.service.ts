import { InstanceDto } from '@api/dto/instance.dto';
import { Options, Quoted, SendAudioDto, SendMediaDto, SendTextDto } from '@api/dto/sendMessage.dto';
import { ChatwootDto } from '@api/integrations/chatbot/chatwoot/dto/chatwoot.dto';
import { postgresClient } from '@api/integrations/chatbot/chatwoot/libs/postgres.client';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import { PrismaRepository } from '@api/repository/repository.service';
import { CacheService } from '@api/services/cache.service';
import { WAMonitoringService } from '@api/services/monitor.service';
import { Events } from '@api/types/wa.types';
import { Chatwoot, ConfigService, Database, HttpServer } from '@config/env.config';
import { Logger } from '@config/logger.config';
import ChatwootClient, {
  ChatwootAPIConfig,
  contact,
  contact_inboxes,
  conversation,
  conversation_show,
  generic_id,
  inbox,
} from '@figuro/chatwoot-sdk';
import { request as chatwootRequest } from '@figuro/chatwoot-sdk/dist/core/request';
import { Chatwoot as ChatwootModel, Contact as ContactModel, Message as MessageModel } from '@prisma/client';
import i18next from '@utils/i18n';
import { jsonPath } from '@utils/jsonPath';
import { sendTelemetry } from '@utils/sendTelemetry';
import axios from 'axios';
import { proto, WAMessageContent, WAMessageKey } from 'baileys';
import dayjs from 'dayjs';
import FormData from 'form-data';
import { Jimp, JimpMime } from 'jimp';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import Long from 'long';
import mimeTypes from 'mime-types';
import path from 'path';
import { Readable } from 'stream';

interface ChatwootMessage {
  messageId?: number;
  inboxId?: number;
  conversationId?: number;
  contactInboxSourceId?: string;
  isRead?: boolean;
}

interface WhatsAppErrorStatus {
  code?: string;
  keyId?: string;
  remoteJid?: string;
  status?: string;
}

export class ChatwootService {
  private readonly logger = new Logger('ChatwootService');
  private static readonly qrErrorNotified = new WeakSet<object>();

  // Lock polling delay
  private readonly LOCK_POLLING_DELAY_MS = 300; // Delay between lock status checks

  private provider: any;

  // Cache para deduplicação de orderMessage (evita mensagens duplicadas)
  private processedOrderIds: Map<string, number> = new Map();
  private readonly ORDER_CACHE_TTL_MS = 30000; // 30 segundos

  // Cache para mapeamento LID → Número Normal (resolve problema de @lid)
  private lidToPhoneMap: Map<string, { phone: string; timestamp: number }> = new Map();
  private readonly LID_CACHE_TTL_MS = 3600000; // 1 hora

  // Chatwoot URLs whose conversation filter does not accept contact_id (versions before 2026-06)
  private readonly contactFilterUnsupported = new Set<string>();

  constructor(
    private readonly waMonitor: WAMonitoringService,
    private readonly configService: ConfigService,
    private readonly prismaRepository: PrismaRepository,
    private readonly cache: CacheService,
  ) {}

  private pgClient = postgresClient.getChatwootConnection();

  private async getProvider(instance: InstanceDto): Promise<ChatwootModel | null> {
    const cacheKey = `${instance.instanceName}:getProvider`;
    if (await this.cache.has(cacheKey)) {
      const provider = (await this.cache.get(cacheKey)) as ChatwootModel;

      return provider;
    }

    const provider = await this.waMonitor.waInstances[instance.instanceName]?.findChatwoot();

    if (!provider) {
      this.logger.warn('provider not found');
      return null;
    }

    this.cache.set(cacheKey, provider);

    return provider;
  }

  private async clientCw(instance: InstanceDto) {
    const provider = await this.getProvider(instance);

    if (!provider) {
      this.logger.error('provider not found');
      return null;
    }

    this.provider = provider;

    const client = new ChatwootClient({
      config: this.getClientCwConfig(),
    });

    return client;
  }

  public getClientCwConfig(): ChatwootAPIConfig & { nameInbox: string; mergeBrazilContacts: boolean } {
    return {
      basePath: this.provider.url,
      with_credentials: true,
      credentials: 'include',
      token: this.provider.token,
      nameInbox: this.provider.nameInbox,
      mergeBrazilContacts: this.provider.mergeBrazilContacts,
    };
  }

  public getCache() {
    return this.cache;
  }

  public async markMessageAsFailed(message: MessageModel, error: WhatsAppErrorStatus) {
    if (!message?.chatwootMessageId) {
      return;
    }

    if (!this.pgClient?.query) {
      this.logger.warn('Chatwoot database connection not available');
      return;
    }

    const metadata = {
      evolution_error: {
        status: error.status,
        code: error.code,
        key_id: error.keyId,
        remote_jid: error.remoteJid,
        at: new Date().toISOString(),
      },
    };

    let result: { rowCount: number };
    try {
      result = await this.pgClient.query(
        `
          UPDATE messages
          SET
            status = 3,
            additional_attributes = COALESCE(additional_attributes, '{}'::jsonb) || $1::jsonb,
            updated_at = NOW()
          WHERE id = $2
        `,
        [JSON.stringify(metadata), message.chatwootMessageId],
      );
    } catch (dbError) {
      this.logger.error(`Could not mark Chatwoot message ${message.chatwootMessageId} as failed: ${dbError}`);
      return;
    }

    this.logger.warn(
      `Marked Chatwoot message ${message.chatwootMessageId} as failed after WhatsApp ${error.status}${
        error.code ? ` (${error.code})` : ''
      }; rows affected: ${result.rowCount}`,
    );
  }

  public async create(instance: InstanceDto, data: ChatwootDto) {
    await this.waMonitor.waInstances[instance.instanceName].setChatwoot(data);

    if (data.autoCreate) {
      this.logger.log('Auto create chatwoot instance');
      const urlServer = this.configService.get<HttpServer>('SERVER').URL;

      await this.initInstanceChatwoot(
        instance,
        data.nameInbox ?? instance.instanceName.split('-cwId-')[0],
        `${urlServer}/chatwoot/webhook/${encodeURIComponent(instance.instanceName)}`,
        true,
        data.number,
        data.organization,
        data.logo,
      );
    }
    return data;
  }

  public async find(instance: InstanceDto): Promise<ChatwootDto> {
    try {
      return await this.waMonitor.waInstances[instance.instanceName].findChatwoot();
    } catch {
      this.logger.error('chatwoot not found');
      return { enabled: null, url: '' };
    }
  }

  public async getContact(instance: InstanceDto, id: number) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    const contact = await client.contact.getContactable({
      accountId: this.provider.accountId,
      id,
    });

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    return contact;
  }

  public async initInstanceChatwoot(
    instance: InstanceDto,
    inboxName: string,
    webhookUrl: string,
    qrcode: boolean,
    number: string,
    organization?: string,
    logo?: string,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const findInbox: any = await client.inboxes.list({
      accountId: this.provider.accountId,
    });

    const checkDuplicate = findInbox.payload.map((inbox) => inbox.name).includes(inboxName);

    let inboxId: number;

    this.logger.log('Creating chatwoot inbox');
    if (!checkDuplicate) {
      const data = {
        type: 'api',
        webhook_url: webhookUrl,
      };

      const inbox = await client.inboxes.create({
        accountId: this.provider.accountId,
        data: {
          name: inboxName,
          channel: data as any,
        },
      });

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
    } else {
      const inbox = findInbox.payload.find((inbox) => inbox.name === inboxName);

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
    }
    this.logger.log(`Inbox created - inboxId: ${inboxId}`);

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    this.logger.log('Creating chatwoot bot contact');
    const contact =
      (await this.findContact(instance, '123456')) ||
      ((await this.createContact(
        instance,
        '123456',
        inboxId,
        false,
        organization ? organization : 'EvolutionAPI',
        logo ? logo : 'https://evolution-api.com/files/evolution-api-favicon.png',
      )) as any);

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const contactId = contact.id || contact.payload.contact.id;
    this.logger.log(`Contact created - contactId: ${contactId}`);

    if (qrcode) {
      this.logger.log('QR code enabled');
      const data = {
        contact_id: contactId.toString(),
        inbox_id: inboxId.toString(),
      };

      const conversation = await client.conversations.create({
        accountId: this.provider.accountId,
        data,
      });

      if (!conversation) {
        this.logger.warn('conversation not found');
        return null;
      }

      let contentMsg = 'init';

      if (number) {
        contentMsg = `init:${number}`;
      }

      const message = await client.messages.create({
        accountId: this.provider.accountId,
        conversationId: conversation.id,
        data: {
          content: contentMsg,
          message_type: 'outgoing',
        },
      });

      if (!message) {
        this.logger.warn('conversation not found');
        return null;
      }
      this.logger.log('Init message sent');
    }

    return true;
  }

  public async createContact(
    instance: InstanceDto,
    phoneNumber: string,
    inboxId: number,
    isGroup: boolean,
    name?: string,
    avatar_url?: string,
    jid?: string,
  ) {
    try {
      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      let data: any = {};
      if (!isGroup) {
        data = {
          inbox_id: inboxId,
          name: name || phoneNumber,
          identifier: jid,
          avatar_url: avatar_url,
        };

        // A LID is not a phone number: such a contact is known by its identifier only.
        if (((jid && jid.includes('@')) || !jid) && !jid?.endsWith('@lid')) {
          data['phone_number'] = `+${phoneNumber}`;
        }
      } else {
        data = {
          inbox_id: inboxId,
          name: name || phoneNumber,
          identifier: phoneNumber,
          avatar_url: avatar_url,
        };
      }

      const contact = await client.contacts.create({
        accountId: this.provider.accountId,
        data,
      });

      if (!contact) {
        this.logger.warn('contact not found');
        return null;
      }

      const findContact = jid?.endsWith('@lid')
        ? await this.findContactByIdentifier(instance, jid)
        : await this.findContact(instance, phoneNumber);

      const contactId = findContact?.id;

      await this.addLabelToContact(this.provider.nameInbox, contactId);

      return contact;
    } catch (error) {
      if ((error.status === 422 || error.response?.status === 422) && jid) {
        this.logger.warn(`Contact with identifier ${jid} creation failed (422). Checking if it already exists...`);
        const existingContact = await this.findContactByIdentifier(instance, jid);
        if (existingContact) {
          const contactId = existingContact.id;
          await this.addLabelToContact(this.provider.nameInbox, contactId);
          return existingContact;
        }
      }

      this.logger.error('Error creating contact');
      console.log(error);
      return null;
    }
  }

  public async updateContact(instance: InstanceDto, id: number, data: any) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    try {
      const contact = await client.contacts.update({
        accountId: this.provider.accountId,
        id,
        data,
      });

      return contact;
    } catch {
      return null;
    }
  }

  public async addLabelToContact(nameInbox: string, contactId: number) {
    try {
      const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

      if (!uri) return false;

      const sqlTags = `SELECT id, taggings_count FROM tags WHERE name = $1 LIMIT 1`;
      const tagData = (await this.pgClient.query(sqlTags, [nameInbox]))?.rows[0];
      let tagId = tagData?.id;
      const taggingsCount = tagData?.taggings_count || 0;

      const sqlTag = `INSERT INTO tags (name, taggings_count) 
                      VALUES ($1, $2) 
                      ON CONFLICT (name) 
                      DO UPDATE SET taggings_count = tags.taggings_count + 1 
                      RETURNING id`;

      tagId = (await this.pgClient.query(sqlTag, [nameInbox, taggingsCount + 1]))?.rows[0]?.id;

      const sqlCheckTagging = `SELECT 1 FROM taggings 
                               WHERE tag_id = $1 AND taggable_type = 'Contact' AND taggable_id = $2 AND context = 'labels' LIMIT 1`;

      const taggingExists = (await this.pgClient.query(sqlCheckTagging, [tagId, contactId]))?.rowCount > 0;

      if (!taggingExists) {
        const sqlInsertLabel = `INSERT INTO taggings (tag_id, taggable_type, taggable_id, context, created_at) 
                                VALUES ($1, 'Contact', $2, 'labels', NOW())`;

        await this.pgClient.query(sqlInsertLabel, [tagId, contactId]);
      }

      return true;
    } catch {
      return false;
    }
  }

  public async findContactByIdentifier(instance: InstanceDto, identifier: string) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    // ChatwootClient has no generic get/post, so go through the SDK's search and
    // the filter endpoint, as findContact does. Search matches partially (name,
    // phone, email, identifier), so only an exact identifier match counts. The
    // provider is read once: this service is shared by every instance, and
    // this.provider can change during the awaits below.
    const { accountId } = this.provider;
    const config = this.getClientCwConfig();

    try {
      const searched = (await client.contacts.search({ accountId, q: identifier })) as any;
      const found = searched?.payload?.find((contact) => contact.identifier === identifier);
      if (found) {
        return found;
      }
    } catch (error) {
      this.logger.error(`Error searching contact by identifier: ${error}`);
    }

    try {
      const filtered = (await chatwootRequest(config, {
        method: 'POST',
        url: `/api/v1/accounts/${accountId}/contacts/filter`,
        body: {
          payload: [
            {
              attribute_key: 'identifier',
              filter_operator: 'equal_to',
              values: [identifier],
              query_operator: null,
            },
          ],
        },
      })) as any;
      if (filtered?.payload?.length > 0) {
        return filtered.payload[0];
      }
    } catch (error) {
      this.logger.error(`Error filtering contact by identifier: ${error}`);
    }

    return null;
  }

  public async findContact(instance: InstanceDto, phoneNumber: string) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    let query: any;
    const isGroup = phoneNumber.includes('@g.us');

    if (!isGroup) {
      query = `+${phoneNumber}`;
    } else {
      query = phoneNumber;
    }

    let contact: any;

    if (isGroup) {
      contact = await client.contacts.search({
        accountId: this.provider.accountId,
        q: query,
      });
    } else {
      contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/contacts/filter`,
        body: {
          payload: this.getFilterPayload(query),
        },
      });
    }

    if (!contact && contact?.payload?.length === 0) {
      this.logger.warn('contact not found');
      return null;
    }

    if (!isGroup) {
      return contact.payload.length > 1 ? this.findContactInContactList(contact.payload, query) : contact.payload[0];
    } else {
      return contact.payload.find((contact) => contact.identifier === query);
    }
  }

  private async mergeContacts(baseId: number, mergeId: number) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: baseId,
          mergee_contact_id: mergeId,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private async mergeBrazilianContacts(contacts: any[]) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: contacts.find((contact) => contact.phone_number.length === 14)?.id,
          mergee_contact_id: contacts.find((contact) => contact.phone_number.length === 13)?.id,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private findContactInContactList(contacts: any[], query: string) {
    const phoneNumbers = this.getNumbers(query);
    const searchableFields = this.getSearchableFields();

    if (contacts.length === 2 && this.getClientCwConfig().mergeBrazilContacts && query.startsWith('+55')) {
      const contact = this.mergeBrazilianContacts(contacts);
      if (contact) {
        return contact;
      }
    }

    const phone = phoneNumbers.reduce(
      (savedNumber, number) => (number.length > savedNumber.length ? number : savedNumber),
      '',
    );

    const contact_with9 = contacts.find((contact) => contact.phone_number === phone);
    if (contact_with9) {
      return contact_with9;
    }

    for (const contact of contacts) {
      for (const field of searchableFields) {
        if (contact[field] && phoneNumbers.includes(contact[field])) {
          return contact;
        }
      }
    }

    return null;
  }

  private getNumbers(query: string) {
    const numbers = [];
    numbers.push(query);

    if (query.startsWith('+55') && query.length === 14) {
      const withoutNine = query.slice(0, 5) + query.slice(6);
      numbers.push(withoutNine);
    } else if (query.startsWith('+55') && query.length === 13) {
      const withNine = query.slice(0, 5) + '9' + query.slice(5);
      numbers.push(withNine);
    }

    return numbers;
  }

  private getSearchableFields() {
    return ['phone_number'];
  }

  private getFilterPayload(query: string) {
    const filterPayload = [];

    const numbers = this.getNumbers(query);
    const fieldsToSearch = this.getSearchableFields();

    fieldsToSearch.forEach((field, index1) => {
      numbers.forEach((number, index2) => {
        const queryOperator = fieldsToSearch.length - 1 === index1 && numbers.length - 1 === index2 ? null : 'OR';
        filterPayload.push({
          attribute_key: field,
          filter_operator: 'equal_to',
          values: [number.replace('+', '')],
          query_operator: queryOperator,
        });
      });
    });

    return filterPayload;
  }

  public async createConversation(instance: InstanceDto, body: any) {
    const isLid = body.key.addressingMode === 'lid';
    const isGroup = body.key.remoteJid.endsWith('@g.us');
    // remoteJidAlt is missing when WhatsApp did not send the phone number with a
    // LID message; keep the LID rather than undefined until it can be resolved.
    let phoneNumber = isLid && !isGroup ? body.key.remoteJidAlt || body.key.remoteJid : body.key.remoteJid;
    const { remoteJid } = body.key;

    // CORREÇÃO LID: Resolve LID para número normal antes de processar
    if (isLid && !isGroup) {
      const resolvedPhone = await this.resolveLidToPhone(instance, body.key);

      if (resolvedPhone && resolvedPhone !== remoteJid) {
        this.logger.verbose(`LID detected and resolved: ${remoteJid} → ${resolvedPhone}`);
        phoneNumber = resolvedPhone;

        // Salva mapeamento se temos remoteJidAlt
        if (body.key.remoteJidAlt) {
          this.saveLidMapping(remoteJid, body.key.remoteJidAlt);
        }
      } else if (body.key.remoteJidAlt) {
        // Se não resolveu mas tem remoteJidAlt, usa ele
        phoneNumber = body.key.remoteJidAlt;
        this.saveLidMapping(remoteJid, body.key.remoteJidAlt);
        this.logger.verbose(`Using remoteJidAlt for LID: ${remoteJid} → ${phoneNumber}`);
      }
    }

    // A LID that could not be resolved is not a phone number: such a contact is
    // looked up by identifier only, never by phone.
    const unresolvedLid = phoneNumber.endsWith('@lid');

    // Usa phoneNumber como base para cache (não o LID)
    const cacheKey = `${instance.instanceName}:createConversation-${phoneNumber}`;
    const lockKey = `${instance.instanceName}:lock:createConversation-${phoneNumber}`;
    const maxWaitTime = 5000; // 5 seconds
    const client = await this.clientCw(instance);
    if (!client) return null;

    try {
      // Processa atualização de contatos já criados @lid
      if (phoneNumber && remoteJid && !isGroup && !unresolvedLid) {
        const contact = await this.findContact(instance, phoneNumber.split('@')[0]);

        // A contact created while only the LID was known has no phone number;
        // give it the phone number now instead of creating a second contact.
        if (!contact && remoteJid.endsWith('@lid')) {
          const lidContact = await this.findContactByIdentifier(instance, remoteJid);
          if (lidContact) {
            await this.updateContact(instance, lidContact.id, {
              identifier: phoneNumber,
              phone_number: `+${phoneNumber.split('@')[0]}`,
            });
          }
        }

        if (contact && contact.identifier !== remoteJid) {
          this.logger.verbose(
            `Identifier needs update: (contact.identifier: ${contact.identifier}, phoneNumber: ${phoneNumber}, body.key.remoteJidAlt: ${remoteJid}`,
          );
          const updateContact = await this.updateContact(instance, contact.id, {
            identifier: phoneNumber,
            phone_number: `+${phoneNumber.split('@')[0]}`,
          });

          if (updateContact === null) {
            const baseContact = await this.findContact(instance, phoneNumber.split('@')[0]);
            if (baseContact) {
              await this.mergeContacts(baseContact.id, contact.id);
              this.logger.verbose(
                `Merge contacts: (${baseContact.id}) ${baseContact.phone_number} and (${contact.id}) ${contact.phone_number}`,
              );
            }
          }
        }
      }
      this.logger.verbose(`--- Start createConversation ---`);
      this.logger.verbose(`Instance: ${JSON.stringify(instance)}`);

      // If it already exists in the cache, return conversationId
      if (await this.cache.has(cacheKey)) {
        const conversationId = (await this.cache.get(cacheKey)) as number;
        this.logger.verbose(`Found conversation to: ${phoneNumber}, conversation ID: ${conversationId}`);
        let conversationExists: any;
        try {
          conversationExists = await client.conversations.get({
            accountId: this.provider.accountId,
            conversationId: conversationId,
          });
          this.logger.verbose(
            `Conversation exists: ID: ${conversationExists.id} - Name: ${conversationExists.meta.sender.name} - Identifier: ${conversationExists.meta.sender.identifier}`,
          );
        } catch (error) {
          this.logger.error(`Error getting conversation: ${error}`);
          conversationExists = false;
        }
        if (!conversationExists) {
          this.logger.verbose('Conversation does not exist, re-calling createConversation');
          this.cache.delete(cacheKey);
          return await this.createConversation(instance, body);
        }
        return conversationId;
      }

      // If lock already exists, wait until release or timeout
      if (await this.cache.has(lockKey)) {
        this.logger.verbose(`Operação de criação já em andamento para ${remoteJid}, aguardando resultado...`);
        const start = Date.now();
        while (await this.cache.has(lockKey)) {
          if (Date.now() - start > maxWaitTime) {
            this.logger.warn(`Timeout aguardando lock para ${remoteJid}`);
            break;
          }
          await new Promise((res) => setTimeout(res, this.LOCK_POLLING_DELAY_MS));
          if (await this.cache.has(cacheKey)) {
            const conversationId = (await this.cache.get(cacheKey)) as number;
            this.logger.verbose(`Resolves creation of: ${remoteJid}, conversation ID: ${conversationId}`);
            return conversationId;
          }
        }
      }

      // Adquire lock
      await this.cache.set(lockKey, true, 30);
      this.logger.verbose(`Bloqueio adquirido para: ${lockKey}`);

      try {
        /*
        Double check after lock
        Utilizei uma nova verificação para evitar que outra thread execute entre o terminio do while e o set lock
        */
        if (await this.cache.has(cacheKey)) {
          return (await this.cache.get(cacheKey)) as number;
        }

        const chatId = isGroup ? remoteJid : phoneNumber.split('@')[0].split(':')[0];
        let nameContact = !body.key.fromMe ? body.pushName : chatId;
        const filterInbox = await this.getInbox(instance);
        if (!filterInbox) return null;

        if (isGroup) {
          this.logger.verbose(`Processing group conversation`);
          const group = await this.waMonitor.waInstances[instance.instanceName].client.groupMetadata(chatId);
          this.logger.verbose(`Group metadata: JID:${group.JID} - Subject:${group?.subject || group?.Name}`);

          const participantJid =
            isLid && !body.key.fromMe ? body.key.participantAlt || body.key.participant : body.key.participant;
          nameContact = `${group.subject} (GROUP)`;

          const participantId = participantJid?.split('@')?.[0];

          // An outgoing message's participant is the account owner and its pushName the owner's own name.
          if (!body.key.fromMe && participantId) {
            const picture_url = await this.waMonitor.waInstances[instance.instanceName].profilePicture(participantId);
            this.logger.verbose(`Participant profile picture URL: ${JSON.stringify(picture_url)}`);

            const findParticipant = await this.findContact(instance, participantId);

            if (findParticipant) {
              this.logger.verbose(
                `Found participant: ID:${findParticipant.id} - Name: ${findParticipant.name} - identifier: ${findParticipant.identifier}`,
              );
              if (!findParticipant.name || findParticipant.name === chatId) {
                await this.updateContact(instance, findParticipant.id, {
                  name: body.pushName,
                  avatar_url: picture_url.profilePictureUrl || null,
                });
              }
            } else {
              await this.createContact(
                instance,
                participantId.split(':')[0],
                filterInbox.id,
                false,
                body.pushName,
                picture_url.profilePictureUrl || null,
                participantJid,
              );
            }
          }
        }

        const picture_url = await this.waMonitor.waInstances[instance.instanceName].profilePicture(chatId);
        this.logger.verbose(`Contact profile picture URL: ${JSON.stringify(picture_url)}`);

        this.logger.verbose(`Searching contact for: ${chatId}`);
        let contact = unresolvedLid
          ? await this.findContactByIdentifier(instance, phoneNumber)
          : await this.findContact(instance, chatId);

        if (contact) {
          this.logger.verbose(`Found contact: ID:${contact.id} - Name:${contact.name}`);
          if (!body.key.fromMe) {
            const waProfilePictureFile =
              picture_url?.profilePictureUrl?.split('#')[0].split('?')[0].split('/').pop() || '';
            const chatwootProfilePictureFile = contact?.thumbnail?.split('#')[0].split('?')[0].split('/').pop() || '';
            const pictureNeedsUpdate = waProfilePictureFile !== chatwootProfilePictureFile;
            const nameNeedsUpdate = !contact.name || contact.name === chatId;
            this.logger.verbose(`Picture needs update: ${pictureNeedsUpdate}`);
            this.logger.verbose(`Name needs update: ${nameNeedsUpdate}`);
            if (pictureNeedsUpdate || nameNeedsUpdate) {
              contact = await this.updateContact(instance, contact.id, {
                ...(nameNeedsUpdate && { name: nameContact }),
                ...(waProfilePictureFile === '' && { avatar: null }),
                ...(pictureNeedsUpdate && { avatar_url: picture_url?.profilePictureUrl }),
              });
            }
          }
        } else {
          contact = await this.createContact(
            instance,
            chatId,
            filterInbox.id,
            isGroup,
            nameContact,
            picture_url.profilePictureUrl || null,
            phoneNumber,
          );
        }

        if (!contact) {
          this.logger.warn(`Contact not created or found`);
          return null;
        }

        const contactId = contact?.payload?.id || contact?.payload?.contact?.id || contact?.id;
        this.logger.verbose(`Contact ID: ${contactId}`);

        const contactConversations = await this.listContactConversationsInInbox(client, contactId, filterInbox.id);

        if (!contactConversations || !contactConversations.payload) {
          this.logger.error(`No conversations found or payload is undefined`);
          return null;
        }

        let inboxConversation = contactConversations.payload.find(
          (conversation) => conversation.inbox_id == filterInbox.id,
        );
        if (inboxConversation) {
          if (this.provider.reopenConversation) {
            this.logger.verbose(
              `Found conversation in reopenConversation mode: ID: ${inboxConversation.id} - Name: ${inboxConversation.meta.sender.name} - Identifier: ${inboxConversation.meta.sender.identifier}`,
            );
            if (inboxConversation && this.provider.conversationPending && inboxConversation.status !== 'open') {
              await client.conversations.toggleStatus({
                accountId: this.provider.accountId,
                conversationId: inboxConversation.id,
                data: {
                  status: 'pending',
                },
              });
            }
          } else {
            inboxConversation = contactConversations.payload.find(
              (conversation) =>
                conversation && conversation.status !== 'resolved' && conversation.inbox_id == filterInbox.id,
            );
            this.logger.verbose(`Found conversation: ${JSON.stringify(inboxConversation)}`);
          }

          if (inboxConversation) {
            this.logger.verbose(`Returning existing conversation ID: ${inboxConversation.id}`);
            this.cache.set(cacheKey, inboxConversation.id, 1800);
            return inboxConversation.id;
          }
        }

        const data = {
          contact_id: contactId.toString(),
          inbox_id: filterInbox.id.toString(),
        };

        if (this.provider.conversationPending) {
          data['status'] = 'pending';
        }

        const conversation = await client.conversations.create({
          accountId: this.provider.accountId,
          data,
        });

        if (!conversation) {
          this.logger.warn(`Conversation not created or found`);
          return null;
        }

        this.logger.verbose(`New conversation created of ${remoteJid} with ID: ${conversation.id}`);
        this.cache.set(cacheKey, conversation.id, 1800);
        return conversation.id;
      } finally {
        await this.cache.delete(lockKey);
        this.logger.verbose(`Block released for: ${lockKey}`);
      }
    } catch (error) {
      this.logger.error(`Error in createConversation: ${error}`);
      return null;
    }
  }

  public async getInbox(instance: InstanceDto): Promise<inbox | null> {
    const cacheKey = `${instance.instanceName}:getInbox`;
    if (await this.cache.has(cacheKey)) {
      return (await this.cache.get(cacheKey)) as inbox;
    }

    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const inbox = (await client.inboxes.list({
      accountId: this.provider.accountId,
    })) as any;

    if (!inbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const findByName = inbox.payload.find((inbox) => inbox.name === this.getClientCwConfig().nameInbox);

    if (!findByName) {
      this.logger.warn('inbox not found');
      return null;
    }

    this.cache.set(cacheKey, findByName);
    return findByName;
  }

  public async createMessage(
    instance: InstanceDto,
    conversationId: number,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    privateMessage?: boolean,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
    referral?: Record<string, string>,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const replyToIds = await this.getReplyToIds(messageBody, instance);

    const sourceReplyId = quotedMsg?.chatwootMessageId || null;

    // Filtra valores null/undefined do content_attributes para evitar erro 406
    const filteredReplyToIds = Object.fromEntries(Object.entries(replyToIds).filter(([, value]) => value != null));

    // Monta o objeto data, incluindo content_attributes apenas se houver dados válidos
    const messageData: any = {
      content: content,
      message_type: messageType,
      content_type: 'text', // Explicitamente define como texto para Chatwoot 4.x
      attachments: attachments,
      private: privateMessage || false,
    };

    // Adiciona source_id apenas se existir
    if (sourceId) {
      messageData.source_id = sourceId;
    }

    const contentAttributes: Record<string, unknown> = { ...filteredReplyToIds };

    if (referral) {
      contentAttributes.referral = referral;
    }

    // Adiciona content_attributes apenas se houver dados válidos
    if (Object.keys(contentAttributes).length > 0) {
      messageData.content_attributes = contentAttributes;
    }

    // Adiciona source_reply_id apenas se existir
    if (sourceReplyId) {
      messageData.source_reply_id = sourceReplyId.toString();
    }

    const message = await client.messages.create({
      accountId: this.provider.accountId,
      conversationId: conversationId,
      data: messageData,
    });

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    return message;
  }

  /**
   * Lists the contact's conversations in a single inbox, most recent activity first.
   *
   * The contact conversations endpoint returns at most 20 conversations across all inboxes,
   * so a contact present in more than 20 inboxes (e.g. a group shared by many instances)
   * may not have its conversation for this inbox in the list, and a duplicate gets created.
   * Filtering by contact_id and inbox_id avoids that. Chatwoot versions without the
   * contact_id filter fall back to the old endpoint.
   */
  private async listContactConversationsInInbox(
    client: ChatwootClient,
    contactId: number | string,
    inboxId: number | string,
  ): Promise<{ payload: any[] } | null> {
    const providerUrl = this.provider.url;

    if (!this.contactFilterUnsupported.has(providerUrl)) {
      try {
        const filtered = (await client.conversations.filter({
          accountId: this.provider.accountId,
          payload: [
            {
              attribute_key: 'contact_id',
              filter_operator: 'equal_to',
              values: [Number(contactId)],
              query_operator: 'and',
            },
            {
              attribute_key: 'inbox_id',
              filter_operator: 'equal_to',
              values: [Number(inboxId)],
            },
          ] as any,
        })) as any;

        if (filtered?.payload) {
          return filtered;
        }
      } catch (error) {
        const status = error?.status;
        if (status === 400 || status === 422) {
          this.logger.warn(
            `Chatwoot at ${providerUrl} does not support filtering conversations by contact_id, using contact conversations endpoint`,
          );
          this.contactFilterUnsupported.add(providerUrl);
        } else {
          this.logger.error(`Error filtering conversations by contact and inbox: ${error}`);
        }
      }
    }

    return (await client.contacts.listConversations({
      accountId: this.provider.accountId,
      id: Number(contactId),
    })) as any;
  }

  public async getOpenConversationByContact(
    instance: InstanceDto,
    inbox: inbox,
    contact: generic_id & contact,
  ): Promise<conversation> {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const contactId = contact.id || (contact as any)?.payload?.contact?.id;
    if (!contactId) {
      this.logger.warn('contact id not found');
      return null;
    }

    const conversations = await this.listContactConversationsInInbox(client, contactId, inbox.id);

    return (
      conversations?.payload?.find(
        (conversation) => conversation.inbox_id === inbox.id && conversation.status === 'open',
      ) || undefined
    );
  }

  /**
   * Resolves the bot contact conversation used for QR/status commands.
   * Reopens the latest inbox conversation when automations resolve it after init.
   */
  public async getOrOpenBotConversation(
    instance: InstanceDto,
    inbox: inbox,
    contact: generic_id & contact,
  ): Promise<conversation | null> {
    const openConversation = await this.getOpenConversationByContact(instance, inbox, contact);
    if (openConversation) {
      return openConversation;
    }

    const client = await this.clientCw(instance);
    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const contactId = contact.id || (contact as any)?.payload?.contact?.id;
    if (!contactId) {
      this.logger.warn('contact id not found');
      return null;
    }

    const conversations = (await client.contacts.listConversations({
      accountId: this.provider.accountId,
      id: contactId,
    })) as any;

    const inboxConversations = (conversations?.payload ?? [])
      .filter((conversation: conversation) => conversation.inbox_id === inbox.id)
      .sort((a: conversation, b: conversation) => b.id - a.id);

    const latestConversation = inboxConversations[0];

    if (latestConversation) {
      if (latestConversation.status !== 'open') {
        await client.conversations.toggleStatus({
          accountId: this.provider.accountId,
          conversationId: latestConversation.id,
          data: {
            status: 'open',
          },
        });
        latestConversation.status = 'open';
      }

      this.logger.log(`Reopened bot conversation ID: ${latestConversation.id} for ${instance.instanceName}`);
      return latestConversation;
    }

    const created = await client.conversations.create({
      accountId: this.provider.accountId,
      data: {
        contact_id: contactId.toString(),
        inbox_id: inbox.id.toString(),
      },
    });

    if (!created) {
      this.logger.warn('bot conversation could not be created');
      return null;
    }

    this.logger.log(`Created bot conversation ID: ${created.id} for ${instance.instanceName}`);
    return created;
  }

  private isBotInitCommand(command: string): boolean {
    const normalized = command.trim().toLowerCase();
    return /^(init|iniciar)(:|$)/.test(normalized);
  }

  public async createBotMessage(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOrOpenBotConversation(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('bot conversation not found');
      return;
    }

    const message = await client.messages.create({
      accountId: this.provider.accountId,
      conversationId: conversation.id,
      data: {
        content: content,
        message_type: messageType,
        attachments: attachments,
      },
    });

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    return message;
  }

  private async sendData(
    conversationId: number,
    fileStream: Readable,
    fileName: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    content?: string,
    instance?: InstanceDto,
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
    referral?: Record<string, string>,
  ) {
    if (sourceId && this.isImportHistoryAvailable()) {
      const messageAlreadySaved = await chatwootImport.getExistingSourceIds([sourceId], conversationId);
      if (messageAlreadySaved) {
        if (messageAlreadySaved.size > 0) {
          this.logger.warn('Message already saved on chatwoot');
          return null;
        }
      }
    }
    const data = new FormData();

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    data.append('attachments[]', fileStream, { filename: fileName });

    const sourceReplyId = quotedMsg?.chatwootMessageId || null;

    let contentAttributes: Record<string, unknown> = {};

    if (messageBody && instance) {
      const replyToIds = await this.getReplyToIds(messageBody, instance);

      // Filtra valores null/undefined antes de enviar
      const filteredReplyToIds = Object.fromEntries(Object.entries(replyToIds).filter(([, value]) => value != null));

      contentAttributes = { ...contentAttributes, ...filteredReplyToIds };
    }

    if (referral) {
      contentAttributes = { ...contentAttributes, referral };
    }

    if (Object.keys(contentAttributes).length > 0) {
      data.append('content_attributes', JSON.stringify(contentAttributes));
    }

    if (sourceReplyId) {
      data.append('source_reply_id', sourceReplyId.toString());
    }

    if (sourceId) {
      data.append('source_id', sourceId);
    }

    // This instance's own account: `this.provider` is shared by every instance, and another instance's event can
    // replace it while this one waits, for a thumbnail or a media download.
    const provider = (instance && (await this.getProvider(instance).catch(() => null))) || this.provider;

    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url: `${provider.url}/api/v1/accounts/${provider.accountId}/conversations/${conversationId}/messages`,
      headers: {
        api_access_token: provider.token,
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const { data } = await axios.request(config);

      return data;
    } catch (error) {
      this.logger.error(error);
    }
  }

  public async createBotQr(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    fileStream?: Readable,
    fileName?: string,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOrOpenBotConversation(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('bot conversation not found');
      return;
    }

    const data = new FormData();

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    if (fileStream && fileName) {
      data.append('attachments[]', fileStream, { filename: fileName });
    }

    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url: `${this.provider.url}/api/v1/accounts/${this.provider.accountId}/conversations/${conversation.id}/messages`,
      headers: {
        api_access_token: this.provider.token,
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const { data } = await axios.request(config);

      return data;
    } catch (error) {
      this.logger.error(error);
    }
  }

  public async sendAttachment(waInstance: any, number: string, media: any, caption?: string, options?: Options) {
    try {
      const parsedMedia = path.parse(decodeURIComponent(media));
      let mimeType = mimeTypes.lookup(parsedMedia?.ext) || '';
      let fileName = parsedMedia?.name + parsedMedia?.ext;

      if (!mimeType) {
        const parts = media.split('/');
        fileName = decodeURIComponent(parts[parts.length - 1]);

        const response = await axios.get(media, {
          responseType: 'arraybuffer',
        });
        mimeType = response.headers['content-type'] as string;
      }

      let type = 'document';

      switch (mimeType.split('/')[0]) {
        case 'image':
          type = 'image';
          break;
        case 'video':
          type = 'video';
          break;
        case 'audio':
          type = 'audio';
          break;
        default:
          type = 'document';
          break;
      }

      if (type === 'audio') {
        const data: SendAudioDto = {
          number: number,
          audio: media,
          delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
          quoted: options?.quoted,
        };

        sendTelemetry('/message/sendWhatsAppAudio');

        const messageSent = await waInstance?.audioWhatsapp(data, null, true);

        return messageSent;
      }

      const documentExtensions = ['.gif', '.svg', '.tiff', '.tif', '.dxf', '.dwg'];
      if (type === 'image' && parsedMedia && documentExtensions.includes(parsedMedia?.ext)) {
        type = 'document';
      }

      const data: SendMediaDto = {
        number: number,
        mediatype: type as any,
        fileName: fileName,
        media: media,
        delay: 1200,
        quoted: options?.quoted,
      };

      sendTelemetry('/message/sendMedia');

      if (caption) {
        data.caption = caption;
      }

      const messageSent = await waInstance?.mediaMessage(data, null, true);

      return messageSent;
    } catch (error) {
      this.logger.error(error);
      throw error; // Re-throw para que o erro seja tratado pelo caller
    }
  }

  public async onSendMessageError(instance: InstanceDto, conversation: number, error?: any) {
    this.logger.verbose(`onSendMessageError ${JSON.stringify(error)}`);

    const client = await this.clientCw(instance);

    if (!client) {
      return;
    }

    if (error && error?.status === 400 && error?.message[0]?.exists === false) {
      client.messages.create({
        accountId: this.provider.accountId,
        conversationId: conversation,
        data: {
          content: `${i18next.t('cw.message.numbernotinwhatsapp')}`,
          message_type: 'outgoing',
          private: true,
        },
      });

      return;
    }

    client.messages.create({
      accountId: this.provider.accountId,
      conversationId: conversation,
      data: {
        content: i18next.t('cw.message.notsent', {
          error: error ? `_${error.toString()}_` : '',
        }),
        message_type: 'outgoing',
        private: true,
      },
    });
  }

  public async receiveWebhook(instance: InstanceDto, body: any) {
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));

      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      if (
        this.provider.reopenConversation === false &&
        body.event === 'conversation_status_changed' &&
        body.status === 'resolved' &&
        body.meta?.sender?.identifier
      ) {
        const keyToDelete = `${instance.instanceName}:createConversation-${body.meta.sender.identifier}`;
        this.cache.delete(keyToDelete);
      }

      if (
        !body?.conversation ||
        body.private ||
        (body.event === 'message_updated' && !body.content_attributes?.deleted)
      ) {
        return { message: 'bot' };
      }

      const chatId =
        body.conversation.meta.sender?.identifier || body.conversation.meta.sender?.phone_number.replace('+', '');
      // Chatwoot to Whatsapp
      const messageReceived = body.content
        ? body.content
            .replaceAll(/(?<!\*)\*((?!\s)([^\n*]+?)(?<!\s))\*(?!\*)/g, '_$1_') // Substitui * por _
            .replaceAll(/\*{2}((?!\s)([^\n*]+?)(?<!\s))\*{2}/g, '*$1*') // Substitui ** por *
            .replaceAll(/~{2}((?!\s)([^\n*]+?)(?<!\s))~{2}/g, '~$1~') // Substitui ~~ por ~
            .replaceAll(/(?<!`)`((?!\s)([^`*]+?)(?<!\s))`(?!`)/g, '```$1```') // Substitui ` por ```
        : body.content;

      const senderName = body?.conversation?.messages[0]?.sender?.available_name || body?.sender?.name;
      const waInstance = this.waMonitor.waInstances[instance.instanceName];

      if (!waInstance) {
        this.logger.warn(`wa instance not found: ${instance.instanceName}`);
        return { message: 'bot' };
      }

      instance.instanceId = waInstance.instanceId;

      if (body.event === 'message_updated' && body.content_attributes?.deleted) {
        const message = await this.prismaRepository.message.findFirst({
          where: {
            chatwootMessageId: body.id,
            instanceId: instance.instanceId,
          },
        });

        if (message) {
          const key = message.key as WAMessageKey;

          await waInstance?.client.sendMessage(key.remoteJid, { delete: key });

          await this.prismaRepository.message.deleteMany({
            where: {
              instanceId: instance.instanceId,
              chatwootMessageId: body.id,
            },
          });
        }
        return { message: 'bot' };
      }

      const cwBotContact = this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT;

      if (chatId === '123456' && body.message_type === 'outgoing') {
        const command = messageReceived.replace('/', '');

        if (cwBotContact && this.isBotInitCommand(command)) {
          const state = waInstance?.connectionStatus?.state;

          if (state !== 'open') {
            const number = command.split(':')[1];
            this.setQrErrorNotified(instance, false);
            try {
              await waInstance.connectToWhatsapp(number);
            } catch (error) {
              this.logger.error(error);
              await this.notifyQrError(instance);
            }
          } else {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.alreadyConnected', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }
        }

        if (command === 'clearcache') {
          waInstance.clearCacheChatwoot();
          await this.createBotMessage(
            instance,
            i18next.t('cw.inbox.clearCache', {
              inboxName: body.inbox.name,
            }),
            'incoming',
          );
        }

        if (command === 'status') {
          const state = waInstance?.connectionStatus?.state;

          if (!state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.notFound', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }

          if (state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.status', {
                inboxName: body.inbox.name,
                state: state,
              }),
              'incoming',
            );
          }
        }

        if (cwBotContact && (command === 'disconnect' || command === 'desconectar')) {
          const msgLogout = i18next.t('cw.inbox.disconnect', {
            inboxName: body.inbox.name,
          });

          await this.createBotMessage(instance, msgLogout, 'incoming');

          await waInstance?.client?.logout('Log out instance: ' + instance.instanceName);
          await waInstance?.client?.ws?.close();
        }
      }

      if (body.message_type === 'outgoing' && body?.conversation?.messages?.length && chatId !== '123456') {
        if (body?.conversation?.messages[0]?.source_id?.substring(0, 5) === 'WAID:') {
          return { message: 'bot' };
        }

        if (!waInstance && body.conversation?.id) {
          this.onSendMessageError(instance, body.conversation?.id, 'Instance not found');
          return { message: 'bot' };
        }

        let formatText: string;
        if (senderName === null || senderName === undefined) {
          formatText = messageReceived;
        } else {
          const formattedDelimiter = this.provider.signDelimiter
            ? this.provider.signDelimiter.replaceAll('\\n', '\n')
            : '\n';
          const textToConcat = this.provider.signMsg ? [`*${senderName}:*`] : [];
          textToConcat.push(messageReceived);

          formatText = textToConcat.join(formattedDelimiter);
        }

        for (const message of body.conversation.messages) {
          if (message.attachments && message.attachments.length > 0) {
            for (const attachment of message.attachments) {
              if (!messageReceived) {
                formatText = null;
              }

              const options: Options = {
                quoted: await this.getQuotedMessage(body, instance),
              };

              const messageSent = await this.sendAttachment(
                waInstance,
                chatId,
                attachment.data_url,
                formatText,
                options,
              );
              if (!messageSent && body.conversation?.id) {
                this.onSendMessageError(instance, body.conversation?.id);
              }

              await this.updateChatwootMessageId(
                {
                  ...messageSent,
                },
                {
                  messageId: body.id,
                  inboxId: body.inbox?.id,
                  conversationId: body.conversation?.id,
                  contactInboxSourceId: body.conversation?.contact_inbox?.source_id,
                },
                instance,
              );
            }
          } else {
            const data: SendTextDto = {
              number: chatId,
              text: formatText,
              delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
              quoted: await this.getQuotedMessage(body, instance),
            };

            sendTelemetry('/message/sendText');

            let messageSent: any;
            try {
              messageSent = await waInstance?.textMessage(data, true);
              if (!messageSent) {
                throw new Error('Message not sent');
              }

              if (Long.isLong(messageSent?.messageTimestamp)) {
                messageSent.messageTimestamp = messageSent.messageTimestamp?.toNumber();
              }

              await this.updateChatwootMessageId(
                {
                  ...messageSent,
                },
                {
                  messageId: body.id,
                  inboxId: body.inbox?.id,
                  conversationId: body.conversation?.id,
                  contactInboxSourceId: body.conversation?.contact_inbox?.source_id,
                },
                instance,
              );
            } catch (error) {
              if (!messageSent && body.conversation?.id) {
                this.onSendMessageError(instance, body.conversation?.id, error);
              }
              throw error;
            }
          }
        }

        const chatwootRead = this.configService.get<Chatwoot>('CHATWOOT').MESSAGE_READ;
        if (chatwootRead) {
          const lastMessage = await this.prismaRepository.message.findFirst({
            where: {
              key: {
                path: jsonPath('fromMe'),
                equals: false,
              },
              instanceId: instance.instanceId,
            },
          });
          if (lastMessage && !lastMessage.chatwootIsRead) {
            const key = lastMessage.key as WAMessageKey;

            waInstance?.markMessageAsRead({
              readMessages: [
                {
                  id: key.id,
                  fromMe: key.fromMe,
                  remoteJid: key.remoteJid,
                },
              ],
            });
            const updateMessage = {
              chatwootMessageId: lastMessage.chatwootMessageId,
              chatwootConversationId: lastMessage.chatwootConversationId,
              chatwootInboxId: lastMessage.chatwootInboxId,
              chatwootContactInboxSourceId: lastMessage.chatwootContactInboxSourceId,
              chatwootIsRead: true,
            };

            await this.prismaRepository.message.updateMany({
              where: {
                instanceId: instance.instanceId,
                key: {
                  path: jsonPath('id'),
                  equals: key.id,
                },
              },
              data: updateMessage,
            });
          }
        }
      }

      if (body.message_type === 'template' && body.event === 'message_created') {
        const data: SendTextDto = {
          number: chatId,
          text: body.content.replace(/\\\r\n|\\\n|\n/g, '\n'),
          delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
        };

        sendTelemetry('/message/sendText');

        await waInstance?.textMessage(data);
      }

      return { message: 'bot' };
    } catch (error) {
      this.logger.error(error);

      return { message: 'bot' };
    }
  }

  private async updateChatwootMessageId(
    message: MessageModel,
    chatwootMessageIds: ChatwootMessage,
    instance: InstanceDto,
  ) {
    const key = message.key as WAMessageKey;

    if (!chatwootMessageIds.messageId || !key?.id) {
      return;
    }

    const provider = this.configService.get<Database>('DATABASE').PROVIDER;
    let result: number;

    if (provider === 'mysql') {
      // MySQL version
      result = await this.prismaRepository.$executeRaw`
        UPDATE Message
        SET
          chatwootMessageId = ${chatwootMessageIds.messageId},
          chatwootConversationId = ${chatwootMessageIds.conversationId},
          chatwootInboxId = ${chatwootMessageIds.inboxId},
          chatwootContactInboxSourceId = ${chatwootMessageIds.contactInboxSourceId},
          chatwootIsRead = ${chatwootMessageIds.isRead || false}
        WHERE instanceId = ${instance.instanceId}
        AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.id')) = ${key.id}
      `;
    } else {
      // PostgreSQL version
      result = await this.prismaRepository.$executeRaw`
        UPDATE "Message"
        SET
          "chatwootMessageId" = ${chatwootMessageIds.messageId},
          "chatwootConversationId" = ${chatwootMessageIds.conversationId},
          "chatwootInboxId" = ${chatwootMessageIds.inboxId},
          "chatwootContactInboxSourceId" = ${chatwootMessageIds.contactInboxSourceId},
          "chatwootIsRead" = ${chatwootMessageIds.isRead || false}
        WHERE "instanceId" = ${instance.instanceId}
        AND "key"->>'id' = ${key.id}
      `;
    }

    this.logger.verbose(`Update result: ${result} rows affected`);

    if (this.isImportHistoryAvailable()) {
      try {
        await chatwootImport.updateMessageSourceID(chatwootMessageIds.messageId, key.id);
      } catch (error) {
        this.logger.error(`Error updating Chatwoot message source ID: ${error}`);
      }
    }
  }

  private async getMessageByKeyId(instance: InstanceDto, keyId: string): Promise<MessageModel> {
    const provider = this.configService.get<Database>('DATABASE').PROVIDER;
    let messages: MessageModel[];

    if (provider === 'mysql') {
      // MySQL version
      messages = await this.prismaRepository.$queryRaw`
        SELECT * FROM Message
        WHERE instanceId = ${instance.instanceId}
        AND JSON_UNQUOTE(JSON_EXTRACT(\`key\`, '$.id')) = ${keyId}
        LIMIT 1
      `;
    } else {
      // PostgreSQL version
      messages = await this.prismaRepository.$queryRaw`
        SELECT * FROM "Message"
        WHERE "instanceId" = ${instance.instanceId}
        AND "key"->>'id' = ${keyId}
        LIMIT 1
      `;
    }

    return messages[0] || null;
  }

  private async getReplyToIds(
    msg: any,
    instance: InstanceDto,
  ): Promise<{ in_reply_to: string; in_reply_to_external_id: string }> {
    let inReplyTo = null;
    let inReplyToExternalId = null;

    if (msg) {
      inReplyToExternalId = msg.message?.extendedTextMessage?.contextInfo?.stanzaId ?? msg.contextInfo?.stanzaId;
      if (inReplyToExternalId) {
        const message = await this.getMessageByKeyId(instance, inReplyToExternalId);
        if (message?.chatwootMessageId) {
          inReplyTo = message.chatwootMessageId;
        }
      }
    }

    return {
      in_reply_to: inReplyTo,
      in_reply_to_external_id: inReplyToExternalId,
    };
  }

  private async getQuotedMessage(msg: any, instance: InstanceDto): Promise<Quoted> {
    if (msg?.content_attributes?.in_reply_to) {
      const message = await this.prismaRepository.message.findFirst({
        where: {
          chatwootMessageId: msg?.content_attributes?.in_reply_to,
          instanceId: instance.instanceId,
        },
      });

      const key = message?.key as WAMessageKey;
      const messageContent = message?.message as WAMessageContent;

      if (messageContent && key?.id) {
        return {
          key: key,
          message: messageContent,
        };
      }
    }

    return null;
  }

  private isMediaMessage(message: any) {
    const media = [
      'imageMessage',
      'documentMessage',
      'documentWithCaptionMessage',
      'audioMessage',
      'videoMessage',
      'stickerMessage',
      'viewOnceMessageV2',
    ];

    const messageKeys = Object.keys(message);

    const result = messageKeys.some((key) => media.includes(key));

    return result;
  }

  private isInteractiveButtonMessage(messageType: string, message: any) {
    return messageType === 'interactiveMessage' && message.interactiveMessage?.nativeFlowMessage?.buttons?.length > 0;
  }

  // How long the URL of an ad's thumbnail that downloaded is kept, for the other messages from the same ad.
  private static readonly AD_THUMBNAIL_CACHE_SECONDS = 24 * 60 * 60;

  // The longest a message waits for its ad's thumbnail, every try included.
  private static readonly AD_THUMBNAIL_BUDGET_MS = 20_000;

  // Connection failures another try can cure. A time-out, a name that does not resolve or a 4xx is not one of them.
  private static readonly PASSING_DOWNLOAD_ERRORS = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'EAI_AGAIN',
    'EPIPE',
    'ENETUNREACH',
    'EHOSTUNREACH',
  ]);

  /**
   * The thumbnail of the ad a message comes from, or `null` when none can be downloaded.
   *
   * Meta sometimes sends a thumbnail URL that its own CDN refuses (400) although it has not expired, while the other
   * messages from the same ad carry one that downloads. So the last URL of each ad (`sourceId`) that downloaded an
   * image is kept for a day, and tried once when the message's own URL fails. All of it ends within
   * AD_THUMBNAIL_BUDGET_MS.
   */
  private async downloadAdThumbnail(instance: InstanceDto, adsMessage: { thumbnailUrl?: string; sourceId?: string }) {
    const cacheKey = adsMessage.sourceId ? `${instance.instanceName}:adThumbnail-${adsMessage.sourceId}` : undefined;
    const remember = async (url: string) => {
      if (cacheKey) {
        await this.cache.set(cacheKey, url, ChatwootService.AD_THUMBNAIL_CACHE_SECONDS);
      }
    };
    const deadline = Date.now() + ChatwootService.AD_THUMBNAIL_BUDGET_MS;

    const thumbnail = await this.downloadThumbnail(adsMessage.thumbnailUrl, 3, deadline);
    if (thumbnail) {
      await remember(adsMessage.thumbnailUrl);
      return thumbnail;
    }

    const lastUrl = cacheKey ? await this.cache.get(cacheKey) : undefined;
    if (!lastUrl || lastUrl === adsMessage.thumbnailUrl) {
      return null;
    }

    this.logger.verbose(`Trying the last thumbnail of ad ${adsMessage.sourceId} that downloaded`);
    const fallback = await this.downloadThumbnail(lastUrl, 1, deadline);
    if (fallback) {
      // Kept for another day: while the ad's own URLs keep failing, this is the image its messages get.
      await remember(lastUrl);
    }
    return fallback;
  }

  /**
   * Download a thumbnail, trying again after 1.5 s and 3 s when the failure is a passing one: a dropped connection to
   * Meta's CDN, or a 5xx, left the card without its image while the same URL downloaded fine minutes later. A 4xx is
   * not tried again, since waiting does not change it, and neither is a time-out, a thumbnail over the size limit or
   * an answer without a known type, which the card could not use. No try goes past `deadline`.
   */
  private async downloadThumbnail(url: string | undefined, attempts: number, deadline: number) {
    if (!url) {
      return null;
    }

    for (let attempt = 1; ; attempt++) {
      const timeout = Math.min(10_000, deadline - Date.now());
      if (timeout < 1_000) {
        return null;
      }

      try {
        // Bounded: the message waits for this download before it reaches Chatwoot. Without a timeout, a thumbnail
        // that never arrives holds the message, the customer's own words included, for as long as the connection
        // stays open.
        const response = await axios.get(url, {
          responseType: 'arraybuffer',
          timeout,
          maxContentLength: 5 * 1024 * 1024,
        });
        if (!mimeTypes.extension(String(response.headers?.['content-type']))) {
          this.logger.warn(`Ads thumbnail of unknown type: ${response.headers?.['content-type']}`);
          return null;
        }
        return response;
      } catch (error) {
        this.logger.warn(`Failed to download ads thumbnail (attempt ${attempt}): ${error?.message || error}`);
        const wait = 1_500 * attempt;
        if (attempt >= attempts || !ChatwootService.isPassingDownloadError(error) || Date.now() + wait >= deadline) {
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  private static isPassingDownloadError(error: unknown) {
    if (!axios.isAxiosError(error)) {
      return false;
    }
    if (error.response) {
      return error.response.status >= 500;
    }
    // Node reports a connection that failed on every address of the host as an AggregateError.
    return ChatwootService.PASSING_DOWNLOAD_ERRORS.has(error.code) || (error.cause as Error)?.name === 'AggregateError';
  }

  private getAdsMessage(msg: any) {
    interface AdsMessage {
      title: string;
      body: string;
      thumbnailUrl: string;
      sourceUrl: string;
      sourceId?: string;
      sourceType?: string;
      mediaType?: string;
      mediaUrl?: string;
    }

    const externalAdReply =
      msg.extendedTextMessage?.contextInfo?.externalAdReply ||
      msg.contextInfo?.externalAdReply ||
      msg.message?.extendedTextMessage?.contextInfo?.externalAdReply ||
      msg.message?.contextInfo?.externalAdReply;

    const adsMessage: AdsMessage | undefined = {
      title: externalAdReply?.title,
      body: externalAdReply?.body,
      thumbnailUrl: externalAdReply?.thumbnailUrl,
      sourceUrl: externalAdReply?.sourceUrl,
      sourceId: externalAdReply?.sourceId,
      sourceType: externalAdReply?.sourceType,
      mediaType: externalAdReply?.mediaType,
      mediaUrl: externalAdReply?.mediaUrl,
    };

    return adsMessage;
  }

  private buildReferralAttributes(adsMessage: {
    title?: string;
    body?: string;
    thumbnailUrl?: string;
    sourceUrl?: string;
    sourceId?: string;
    sourceType?: string;
    mediaType?: string;
    mediaUrl?: string;
  }) {
    const referral: Record<string, string> = {};

    if (adsMessage.sourceId) referral.source_id = adsMessage.sourceId;
    if (adsMessage.sourceType) referral.source_type = adsMessage.sourceType;
    if (adsMessage.sourceUrl) referral.source_url = adsMessage.sourceUrl;
    if (adsMessage.title) referral.headline = adsMessage.title;
    if (adsMessage.body) referral.body = adsMessage.body;
    if (adsMessage.mediaType) referral.media_type = adsMessage.mediaType;
    if (adsMessage.thumbnailUrl) referral.image_url = adsMessage.thumbnailUrl;

    return Object.keys(referral).length > 0 ? referral : undefined;
  }

  private getReactionMessage(msg: any) {
    interface ReactionMessage {
      key: {
        id: string;
        fromMe: boolean;
        remoteJid: string;
        participant?: string;
      };
      text: string;
    }
    const reactionMessage: ReactionMessage | undefined = msg?.reactionMessage;

    return reactionMessage;
  }

  private getTypeMessage(msg: any) {
    const types = {
      conversation: msg.conversation,
      imageMessage: msg.imageMessage?.caption,
      videoMessage: msg.videoMessage?.caption,
      extendedTextMessage: msg.extendedTextMessage?.text,
      messageContextInfo: msg.messageContextInfo?.stanzaId,
      stickerMessage: undefined,
      documentMessage: msg.documentMessage?.caption,
      documentWithCaptionMessage: msg.documentWithCaptionMessage?.message?.documentMessage?.caption,
      audioMessage: msg.audioMessage ? (msg.audioMessage.caption ?? '') : undefined,
      contactMessage: msg.contactMessage?.vcard,
      contactsArrayMessage: msg.contactsArrayMessage,
      locationMessage: msg.locationMessage,
      liveLocationMessage: msg.liveLocationMessage,
      listMessage: msg.listMessage,
      listResponseMessage: msg.listResponseMessage,
      orderMessage: msg.orderMessage,
      quotedProductMessage: msg.contextInfo?.quotedMessage?.productMessage,
      viewOnceMessageV2:
        msg?.message?.viewOnceMessageV2?.message?.imageMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.videoMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.audioMessage?.url,
      // Templates, messages with buttons and the replies to buttons have no plain text field: without these the
      // message found no body and never reached Chatwoot.
      templateMessage: this.getTemplateText(msg.templateMessage),
      interactiveMessage: this.getInteractiveText(msg.interactiveMessage),
      buttonsMessage: this.getButtonsMessageText(msg.buttonsMessage),
      templateButtonReplyMessage:
        msg.templateButtonReplyMessage?.selectedDisplayText ?? msg.templateButtonReplyMessage?.selectedId,
      buttonsResponseMessage:
        msg.buttonsResponseMessage?.selectedDisplayText ?? msg.buttonsResponseMessage?.selectedButtonId,
      interactiveResponseMessage: this.getInteractiveResponseText(msg.interactiveResponseMessage),
      albumMessage: msg?.albumMessage
        ? i18next.t('cw.albumMessage', {
            images: msg.albumMessage.expectedImageCount ?? 0,
            videos: msg.albumMessage.expectedVideoCount ?? 0,
          })
        : undefined,
      pollCreationMessage: msg?.pollCreationMessage?.name,
      pollCreationMessageV2: msg?.pollCreationMessageV2?.name,
      pollCreationMessageV3: msg?.pollCreationMessageV3?.name,
      groupInviteMessage: msg?.groupInviteMessage?.caption || msg?.groupInviteMessage?.groupName,
    };

    return types;
  }

  /**
   * The text of a template: the Cloud API (and WhatsApp coexistence) sends it as an `interactiveMessageTemplate`,
   * Baileys as a `hydratedTemplate`.
   */
  private getTemplateText(templateMessage: proto.Message.ITemplateMessage): string | undefined {
    if (!templateMessage) {
      return undefined;
    }

    const hydrated = templateMessage.hydratedTemplate ?? templateMessage.hydratedFourRowTemplate;

    return (
      this.getInteractiveText(templateMessage.interactiveMessageTemplate) ??
      this.layOutWithButtons(
        hydrated?.hydratedTitleText,
        hydrated?.hydratedContentText,
        hydrated?.hydratedFooterText,
        (hydrated?.hydratedButtons ?? []).map(
          (button) => (button?.quickReplyButton ?? button?.urlButton ?? button?.callButton)?.displayText,
        ),
      )
    );
  }

  /** The text of an interactive node: a message with buttons, or a Cloud API template. */
  private getInteractiveText(node: proto.Message.IInteractiveMessage): string | undefined {
    if (!node) {
      return undefined;
    }

    const labels = (node.nativeFlowMessage?.buttons ?? []).map((button) => {
      if (button?.name === 'payment_info') {
        return undefined;
      }

      try {
        const params = JSON.parse(button?.buttonParamsJson ?? '{}');
        return params.display_text ?? params.title ?? button?.name;
      } catch {
        return button?.name; // not JSON: the button's name
      }
    });

    return this.layOutWithButtons(node.header?.title, node.body?.text, node.footer?.text, labels);
  }

  /** The text of a classic buttons message: its text header, content and footer, and its buttons. */
  private getButtonsMessageText(buttonsMessage: proto.Message.IButtonsMessage): string | undefined {
    if (!buttonsMessage) {
      return undefined;
    }

    return this.layOutWithButtons(
      buttonsMessage.text,
      buttonsMessage.contentText,
      buttonsMessage.footerText,
      (buttonsMessage.buttons ?? []).map((button) => button?.buttonText?.displayText),
    );
  }

  /**
   * A message with buttons as WhatsApp draws it: header (bold), body, footer (italic), then the buttons under a rule.
   * It is in WhatsApp's format; toChatwootMarkdown() converts it.
   */
  private layOutWithButtons(header: string, body: string, footer: string, labels: string[]): string | undefined {
    const parts: string[] = [];
    if (header) parts.push(`*${header}*`);
    if (body) parts.push(body);
    if (footer) parts.push(`_${footer}_`);

    const buttons = labels.filter(Boolean).map((label) => `↩ *${label}*`);
    const text = parts.join('\n\n');
    const options = buttons.length ? `${text ? '\n\n' : ''}---\n${buttons.join('\n')}` : '';

    return text || options ? `${text}${options}` : undefined;
  }

  /** The user's reply to a native-flow button: the label of the chosen option. */
  private getInteractiveResponseText(
    interactiveResponseMessage: proto.Message.IInteractiveResponseMessage,
  ): string | undefined {
    if (!interactiveResponseMessage) {
      return undefined;
    }

    const response = interactiveResponseMessage.nativeFlowResponseMessage;
    try {
      const params = JSON.parse(response?.paramsJson ?? '{}');
      const label = params.display_text ?? params.title ?? params.id;
      if (label) return label;
    } catch {
      // not JSON: fall back to the flow's name
    }

    return response?.name ?? interactiveResponseMessage.body?.text;
  }

  /**
   * WhatsApp writes *bold*, _italic_ and ~strikethrough~; Chatwoot renders markdown, where *x* is italic and bold is
   * **x**.
   */
  private toChatwootMarkdown(text?: string): string | undefined {
    if (!text) {
      return text;
    }

    return text
      .replace(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
      .replace(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
      .replace(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~');
  }

  private getMessageContent(types: any) {
    const typeKey = Object.keys(types).find((key) => types[key] !== undefined);

    let result = typeKey ? types[typeKey] : undefined;

    // Remove externalAdReplyBody| in Chatwoot
    if (result && typeof result === 'string' && result.includes('externalAdReplyBody|')) {
      result = result.split('externalAdReplyBody|').filter(Boolean).join('');
    }

    // Tratamento de Pedidos do Catálogo (WhatsApp Business Catalog)
    if (typeKey === 'orderMessage' && result.orderId) {
      const now = Date.now();
      // Limpa entradas antigas do cache
      this.processedOrderIds.forEach((timestamp, id) => {
        if (now - timestamp > this.ORDER_CACHE_TTL_MS) {
          this.processedOrderIds.delete(id);
        }
      });
      // Verifica se já processou este orderId
      if (this.processedOrderIds.has(result.orderId)) {
        return undefined; // Ignora duplicado
      }
      this.processedOrderIds.set(result.orderId, now);
    }
    // Tratamento de Produto citado (WhatsApp Desktop)
    if (typeKey === 'quotedProductMessage' && result?.product) {
      const product = result.product;

      // Extrai preço
      let rawPrice = 0;
      const amount = product.priceAmount1000;

      if (Long.isLong(amount)) {
        rawPrice = amount.toNumber();
      } else if (amount && typeof amount === 'object' && 'low' in amount) {
        rawPrice = Long.fromValue(amount).toNumber();
      } else if (typeof amount === 'number') {
        rawPrice = amount;
      }

      const price = (rawPrice / 1000).toLocaleString('pt-BR', {
        style: 'currency',
        currency: product.currencyCode || 'BRL',
      });

      const productTitle = product.title || 'Produto do catálogo';
      const productId = product.productId || 'N/A';

      return (
        `🛒 *PRODUTO DO CATÁLOGO (Desktop)*\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `📦 *Produto:* ${productTitle}\n` +
        `💰 *Preço:* ${price}\n` +
        `🆔 *Código:* ${productId}\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `_Cliente perguntou: "${types.conversation || 'Me envia este produto?'}"_`
      );
    }
    if (typeKey === 'orderMessage') {
      // Extrai o valor - pode ser Long, objeto {low, high}, ou número direto
      let rawPrice = 0;
      const amount = result.totalAmount1000;

      if (Long.isLong(amount)) {
        rawPrice = amount.toNumber();
      } else if (amount && typeof amount === 'object' && 'low' in amount) {
        // Formato {low: number, high: number, unsigned: boolean}
        rawPrice = Long.fromValue(amount).toNumber();
      } else if (typeof amount === 'number') {
        rawPrice = amount;
      }

      const price = (rawPrice / 1000).toLocaleString('pt-BR', {
        style: 'currency',
        currency: result.totalCurrencyCode || 'BRL',
      });

      const itemCount = result.itemCount || 1;
      const orderTitle = result.orderTitle || 'Produto do catálogo';
      const orderId = result.orderId || 'N/A';

      return (
        `🛒 *NOVO PEDIDO NO CATÁLOGO*\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `📦 *Produto:* ${orderTitle}\n` +
        `📊 *Quantidade:* ${itemCount}\n` +
        `💰 *Total:* ${price}\n` +
        `🆔 *Pedido:* #${orderId}\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `_Responda para atender este pedido!_`
      );
    }

    if (typeKey === 'locationMessage' || typeKey === 'liveLocationMessage') {
      const latitude = result.degreesLatitude;
      const longitude = result.degreesLongitude;

      const locationName = result?.name;
      const locationAddress = result?.address;

      const formattedLocation =
        `*${i18next.t('cw.locationMessage.location')}:*\n\n` +
        `_${i18next.t('cw.locationMessage.latitude')}:_ ${latitude} \n` +
        `_${i18next.t('cw.locationMessage.longitude')}:_ ${longitude} \n` +
        (locationName ? `_${i18next.t('cw.locationMessage.locationName')}:_ ${locationName}\n` : '') +
        (locationAddress ? `_${i18next.t('cw.locationMessage.locationAddress')}:_ ${locationAddress} \n` : '') +
        `_${i18next.t('cw.locationMessage.locationUrl')}:_ ` +
        `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`;

      return formattedLocation;
    }

    if (typeKey === 'contactMessage') {
      const vCardData = result.split('\n');
      const contactInfo = {};

      vCardData.forEach((line) => {
        const [key, value] = line.split(':');
        if (key && value) {
          contactInfo[key] = value;
        }
      });

      let formattedContact =
        `*${i18next.t('cw.contactMessage.contact')}:*\n\n` +
        `_${i18next.t('cw.contactMessage.name')}:_ ${contactInfo['FN']}`;

      let numberCount = 1;
      Object.keys(contactInfo).forEach((key) => {
        if (key.startsWith('item') && key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        } else if (key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        }
      });

      return formattedContact;
    }

    if (typeKey === 'contactsArrayMessage') {
      const formattedContacts = result.contacts.map((contact) => {
        const vCardData = contact.vcard.split('\n');
        const contactInfo = {};

        vCardData.forEach((line) => {
          const [key, value] = line.split(':');
          if (key && value) {
            contactInfo[key] = value;
          }
        });

        let formattedContact = `*${i18next.t('cw.contactMessage.contact')}:*\n\n_${i18next.t(
          'cw.contactMessage.name',
        )}:_ ${contact.displayName}`;

        let numberCount = 1;
        Object.keys(contactInfo).forEach((key) => {
          if (key.startsWith('item') && key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          } else if (key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          }
        });

        return formattedContact;
      });

      const formattedContactsArray = formattedContacts.join('\n\n');

      return formattedContactsArray;
    }

    if (typeKey === 'listMessage') {
      const listTitle = result?.title || 'Unknown';
      const listDescription = result?.description || 'Unknown';
      const listFooter = result?.footerText || 'Unknown';

      let formattedList =
        '*List Menu:*\n\n' +
        '_Title_: ' +
        listTitle +
        '\n' +
        '_Description_: ' +
        listDescription +
        '\n' +
        '_Footer_: ' +
        listFooter;

      if (result.sections && result.sections.length > 0) {
        result.sections.forEach((section, sectionIndex) => {
          formattedList += '\n\n*Section ' + (sectionIndex + 1) + ':* ' + section.title || 'Unknown\n';

          if (section.rows && section.rows.length > 0) {
            section.rows.forEach((row, rowIndex) => {
              formattedList += '\n*Line ' + (rowIndex + 1) + ':*\n';
              formattedList += '_▪️ Title:_ ' + (row.title || 'Unknown') + '\n';
              formattedList += '_▪️ Description:_ ' + (row.description || 'Unknown') + '\n';
              formattedList += '_▪️ ID:_ ' + (row.rowId || 'Unknown') + '\n';
            });
          } else {
            formattedList += '\nNo lines found in this section.\n';
          }
        });
      } else {
        formattedList += '\nNo sections found.\n';
      }

      return formattedList;
    }

    if (typeKey === 'listResponseMessage') {
      const responseTitle = result?.title || 'Unknown';
      const responseDescription = result?.description || 'Unknown';
      const responseRowId = result?.singleSelectReply?.selectedRowId || 'Unknown';

      const formattedResponseList =
        '*List Response:*\n\n' +
        '_Title_: ' +
        responseTitle +
        '\n' +
        '_Description_: ' +
        responseDescription +
        '\n' +
        '_ID_: ' +
        responseRowId;
      return formattedResponseList;
    }

    return result;
  }

  public getConversationMessage(msg: any) {
    if (msg?.associatedChildMessage?.message) {
      return this.getConversationMessage(msg.associatedChildMessage.message);
    }

    const types = this.getTypeMessage(msg);

    const messageContent = this.getMessageContent(types);

    return messageContent;
  }

  public async eventWhatsapp(event: string, instance: InstanceDto, body: any) {
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];

      if (!waInstance) {
        this.logger.warn('wa instance not found');
        return null;
      }

      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      if (this.provider?.ignoreJids && this.provider?.ignoreJids.length > 0) {
        const ignoreJids: any = this.provider?.ignoreJids;

        let ignoreGroups = false;
        let ignoreContacts = false;

        if (ignoreJids.includes('@g.us')) {
          ignoreGroups = true;
        }

        if (ignoreJids.includes('@s.whatsapp.net')) {
          ignoreContacts = true;
        }

        if (ignoreGroups && body?.key?.remoteJid.endsWith('@g.us')) {
          this.logger.warn('Ignoring message from group: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreContacts && body?.key?.remoteJid.endsWith('@s.whatsapp.net')) {
          this.logger.warn('Ignoring message from contact: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreJids.includes(body?.key?.remoteJid)) {
          this.logger.warn('Ignoring message from jid: ' + body?.key?.remoteJid);
          return;
        }
      }

      // CORREÇÃO LID: Resolve LID para número normal antes de processar evento
      if (body?.key?.remoteJid && body.key.remoteJid.includes('@lid') && !body.key.remoteJid.endsWith('@g.us')) {
        const originalJid = body.key.remoteJid;
        const resolvedPhone = await this.resolveLidToPhone(instance, body.key);

        if (resolvedPhone && resolvedPhone !== originalJid) {
          this.logger.verbose(`Event LID resolved: ${originalJid} → ${resolvedPhone}`);
          body.key.remoteJid = resolvedPhone;

          // Salva mapeamento se temos remoteJidAlt
          if (body.key.remoteJidAlt) {
            this.saveLidMapping(originalJid, body.key.remoteJidAlt);
          }
        } else if (body.key.remoteJidAlt && !body.key.remoteJidAlt.includes('@lid')) {
          // Se não resolveu mas tem remoteJidAlt válido, usa ele
          this.logger.verbose(`Using remoteJidAlt for event: ${originalJid} → ${body.key.remoteJidAlt}`);
          body.key.remoteJid = body.key.remoteJidAlt;
          this.saveLidMapping(originalJid, body.key.remoteJidAlt);
        } else {
          this.logger.warn(`Could not resolve LID for event, keeping original: ${originalJid}`);
        }
      }

      if (event === 'messages.upsert' || event === 'send.message') {
        this.logger.info(`[${event}] New message received - Instance: ${JSON.stringify(body, null, 2)}`);
        if (body.key.remoteJid === 'status@broadcast') {
          return;
        }

        if (body.message?.ephemeralMessage?.message) {
          body.message = {
            ...body.message?.ephemeralMessage?.message,
          };
        }

        const originalMessage = await this.getConversationMessage(body.message);
        const bodyMessage = this.toChatwootMarkdown(originalMessage);

        if (bodyMessage && bodyMessage.includes('/survey/responses/') && bodyMessage.includes('http')) {
          return;
        }

        const quotedId = body.contextInfo?.stanzaId || body.message?.contextInfo?.stanzaId;

        let quotedMsg = null;

        if (quotedId)
          quotedMsg = await this.prismaRepository.message.findFirst({
            where: {
              key: {
                path: jsonPath('id'),
                equals: quotedId,
              },
              chatwootMessageId: {
                not: null,
              },
              instanceId: waInstance?.instanceId,
            },
          });

        const isMedia = this.isMediaMessage(body.message);

        const adsMessage = this.getAdsMessage(body);

        const reactionMessage = this.getReactionMessage(body.message);
        const isInteractiveButtonMessage = this.isInteractiveButtonMessage(body.messageType, body.message);

        if (!bodyMessage && !isMedia && !reactionMessage && !isInteractiveButtonMessage) {
          this.logger.warn('no body message found');
          return;
        }

        const getConversation = await this.createConversation(instance, body);

        if (!getConversation) {
          this.logger.warn('conversation not found');
          return;
        }

        if (body.key.id && this.isImportHistoryAvailable()) {
          const sourceId = 'WAID:' + body.key.id;
          const messageAlreadySaved = await chatwootImport.getExistingSourceIds([sourceId], getConversation);
          if (messageAlreadySaved) {
            if (messageAlreadySaved.size > 0) {
              this.logger.warn('Message already saved on chatwoot');
              return;
            }
          }
        }

        const messageType = body.key.fromMe ? 'outgoing' : 'incoming';

        if (isMedia) {
          const downloadBase64 = await waInstance?.getBase64FromMediaMessage({
            message: {
              ...body,
            },
          });

          let nameFile: string;
          const messageBody = body?.message[body?.messageType];
          const originalFilename =
            messageBody?.fileName || messageBody?.filename || messageBody?.message?.documentMessage?.fileName;
          if (originalFilename) {
            const parsedFile = path.parse(originalFilename);
            if (parsedFile.name && parsedFile.ext) {
              nameFile = `${parsedFile.name}-${Math.floor(Math.random() * (99 - 10 + 1) + 10)}${parsedFile.ext}`;
            }
          }

          if (!nameFile) {
            nameFile = `${Math.random().toString(36).substring(7)}.${mimeTypes.extension(downloadBase64.mimetype) || ''}`;
          }

          const fileData = Buffer.from(downloadBase64.base64, 'base64');

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          if (body.key.remoteJid.includes('@g.us')) {
            const participantName = body.pushName;
            const rawPhoneNumber =
              body.key.addressingMode === 'lid' && !body.key.fromMe && body.key.participantAlt
                ? body.key.participantAlt.split('@')[0].split(':')[0]
                : body.key.participant.split('@')[0].split(':')[0];
            const formattedPhoneNumber = parsePhoneNumberFromString(`+${rawPhoneNumber}`).formatInternational();

            let content: string;

            if (!body.key.fromMe) {
              content = bodyMessage
                ? `**${formattedPhoneNumber} - ${participantName}:**\n\n${bodyMessage}`
                : `**${formattedPhoneNumber} - ${participantName}:**`;
            } else {
              content = bodyMessage || '';
            }

            const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              content,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          } else {
            const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              bodyMessage,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          }
        }

        if (reactionMessage) {
          if (reactionMessage.text) {
            const send = await this.createMessage(
              instance,
              getConversation,
              reactionMessage.text,
              messageType,
              false,
              [],
              {
                message: { extendedTextMessage: { contextInfo: { stanzaId: reactionMessage.key.id } } },
              },
              'WAID:' + body.key.id,
              quotedMsg,
            );
            if (!send) {
              this.logger.warn('message not sent');
              return;
            }
          }

          return;
        }

        if (isInteractiveButtonMessage) {
          const buttons = body.message.interactiveMessage.nativeFlowMessage.buttons;
          this.logger.info('is Interactive Button Message: ' + JSON.stringify(buttons));

          let pixShown = false;
          for (const button of buttons) {
            const buttonParams = JSON.parse(button.buttonParamsJson);
            const paymentSettings = buttonParams.payment_settings;

            if (button.name === 'payment_info' && paymentSettings[0].type === 'pix_static_code') {
              const pixSettings = paymentSettings[0].pix_static_code;
              const pixKeyType = (() => {
                switch (pixSettings.key_type) {
                  case 'EVP':
                    return 'Chave Aleatória';
                  case 'EMAIL':
                    return 'E-mail';
                  case 'PHONE':
                    return 'Telefone';
                  default:
                    return pixSettings.key_type;
                }
              })();
              const pixKey = pixSettings.key_type === 'PHONE' ? pixSettings.key.replace('+55', '') : pixSettings.key;
              const content = `*${pixSettings.merchant_name}*\nChave PIX: ${pixKey} (${pixKeyType})`;

              const send = await this.createMessage(
                instance,
                getConversation,
                content,
                messageType,
                false,
                [],
                body,
                'WAID:' + body.key.id,
                quotedMsg,
              );
              if (!send) this.logger.warn('message not sent');
              pixShown = true;
            }
          }

          if (pixShown || !bodyMessage) {
            return;
          }
        }

        const isAdsMessage = (adsMessage && adsMessage.title) || adsMessage.body || adsMessage.thumbnailUrl;
        if (isAdsMessage) {
          const truncStr = (str: string, len: number) => {
            if (!str) return '';

            return str.length > len ? str.substring(0, len) + '...' : str;
          };

          const title = truncStr(adsMessage.title, 40);
          const description = truncStr(adsMessage?.body, 75);
          const referralAttributes = this.buildReferralAttributes(adsMessage);
          const adCaption = `${bodyMessage}\n\n\n**${title}**\n${description}\n${adsMessage.sourceUrl}`;

          const sendWithoutThumbnail = async () => {
            const send = await this.createMessage(
              instance,
              getConversation,
              adCaption,
              messageType,
              false,
              [],
              body,
              'WAID:' + body.key.id,
              quotedMsg,
              referralAttributes,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          };

          const imgBuffer = await this.downloadAdThumbnail(instance, adsMessage);
          if (!imgBuffer) {
            return sendWithoutThumbnail();
          }

          const extension = mimeTypes.extension(imgBuffer.headers['content-type'] as string);
          const mimeType = extension && mimeTypes.lookup(extension);

          if (!mimeType) {
            this.logger.warn('mimetype of Ads message not found');
            return sendWithoutThumbnail();
          }

          const random = Math.random().toString(36).substring(7);
          const nameFile = `${random}.${mimeTypes.extension(mimeType)}`;
          const fileData = Buffer.from(imgBuffer.data, 'binary');

          let processedBuffer: Buffer = fileData;
          try {
            const img = await Jimp.read(fileData);
            await img.cover({
              w: 320,
              h: 180,
            });
            processedBuffer = await img.getBuffer(JimpMime.png);
          } catch (error) {
            this.logger.warn(
              `Failed to process ads thumbnail with Jimp, sending raw image: ${error?.message || error}`,
            );
          }

          const fileStream = new Readable();
          fileStream._read = () => {}; // _read is required but you can noop it
          fileStream.push(processedBuffer);
          fileStream.push(null);

          const send = await this.sendData(
            getConversation,
            fileStream,
            nameFile,
            messageType,
            adCaption,
            instance,
            body,
            'WAID:' + body.key.id,
            quotedMsg,
            referralAttributes,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }

        if (body.key.remoteJid.includes('@g.us')) {
          const participantName = body.pushName;
          const rawPhoneNumber =
            body.key.addressingMode === 'lid' && !body.key.fromMe && body.key.participantAlt
              ? body.key.participantAlt.split('@')[0].split(':')[0]
              : body.key.participant.split('@')[0].split(':')[0];
          const formattedPhoneNumber = parsePhoneNumberFromString(`+${rawPhoneNumber}`).formatInternational();

          let content: string;

          if (!body.key.fromMe) {
            content = `**${formattedPhoneNumber} - ${participantName}:**\n\n${bodyMessage}`;
          } else {
            content = `${bodyMessage}`;
          }

          const send = await this.createMessage(
            instance,
            getConversation,
            content,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        } else {
          const send = await this.createMessage(
            instance,
            getConversation,
            bodyMessage,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }
      }

      if (event === Events.MESSAGES_DELETE) {
        const chatwootDelete = this.configService.get<Chatwoot>('CHATWOOT').MESSAGE_DELETE;

        if (chatwootDelete === true) {
          if (!body?.key?.id) {
            this.logger.warn('message id not found');
            return;
          }

          const message = await this.getMessageByKeyId(instance, body.key.id);

          if (message?.chatwootMessageId && message?.chatwootConversationId) {
            await this.prismaRepository.message.deleteMany({
              where: {
                key: {
                  path: jsonPath('id'),
                  equals: body.key.id,
                },
                instanceId: instance.instanceId,
              },
            });

            return await client.messages.delete({
              accountId: this.provider.accountId,
              conversationId: message.chatwootConversationId,
              messageId: message.chatwootMessageId,
            });
          }
        }
      }

      if (event === 'messages.edit' || event === 'send.message.update') {
        const editedMessageContentRaw =
          body?.editedMessage?.conversation ??
          body?.editedMessage?.extendedTextMessage?.text ??
          body?.editedMessage?.imageMessage?.caption ??
          body?.editedMessage?.videoMessage?.caption ??
          body?.editedMessage?.documentMessage?.caption ??
          (typeof body?.text === 'string' ? body.text : undefined);

        const editedMessageContent = (editedMessageContentRaw ?? '').trim();

        if (!editedMessageContent) {
          this.logger.info('[CW.EDIT] Conteúdo vazio — ignorando (DELETE tratará se for revoke).');
          return;
        }

        const message = await this.getMessageByKeyId(instance, body?.key?.id);

        if (!message) {
          this.logger.warn('Message not found for edit event');
          return;
        }

        const key = message.key as WAMessageKey;

        const messageType = key?.fromMe ? 'outgoing' : 'incoming';

        if (message && message.chatwootConversationId && message.chatwootMessageId) {
          // Criar nova mensagem com formato: "Mensagem editada:\n\nteste1"
          const editedText = `\n\n\`${i18next.t('cw.message.edited')}:\`\n\n${editedMessageContent}`;

          const send = await this.createMessage(
            instance,
            message.chatwootConversationId,
            editedText,
            messageType,
            false,
            [],
            {
              message: { extendedTextMessage: { contextInfo: { stanzaId: key.id } } },
            },
            'WAID:' + body.key.id,
            null,
          );
          if (!send) {
            this.logger.warn('edited message not sent');
            return;
          }
        }
        return;
      }

      if (event === 'messages.read') {
        if (!body?.key?.id || !body?.key?.remoteJid) {
          this.logger.warn('message id not found');
          return;
        }

        const message = await this.getMessageByKeyId(instance, body.key.id);
        const conversationId = message?.chatwootConversationId;
        const contactInboxSourceId = message?.chatwootContactInboxSourceId;

        if (conversationId) {
          let sourceId = contactInboxSourceId;
          const inbox = (await this.getInbox(instance)) as inbox & {
            inbox_identifier?: string;
          };

          if (!sourceId && inbox) {
            const conversation = (await client.conversations.get({
              accountId: this.provider.accountId,
              conversationId: conversationId,
            })) as conversation_show & {
              last_non_activity_message: { conversation: { contact_inbox: contact_inboxes } };
            };
            sourceId = conversation.last_non_activity_message?.conversation?.contact_inbox?.source_id;
          }

          if (sourceId && inbox?.inbox_identifier) {
            const url =
              `/public/api/v1/inboxes/${inbox.inbox_identifier}/contacts/${sourceId}` +
              `/conversations/${conversationId}/update_last_seen`;
            await chatwootRequest(this.getClientCwConfig(), {
              method: 'POST',
              url: url,
            });
          }
        }
        return;
      }

      if (event === 'status.instance') {
        const data = body;
        const inbox = await this.getInbox(instance);

        if (!inbox) {
          this.logger.warn('inbox not found');
          return;
        }

        const msgStatus = i18next.t('cw.inbox.status', {
          inboxName: inbox.name,
          state: data.status,
        });

        await this.createBotMessage(instance, msgStatus, 'incoming');
      }

      if (event === 'connection.update' && body.status === 'open') {
        const waInstance = this.waMonitor.waInstances[instance.instanceName];
        if (!waInstance) return;

        const now = Date.now();
        const timeSinceLastNotification = now - (waInstance.lastConnectionNotification || 0);

        // Se a conexão foi estabelecida via QR code, notifica imediatamente.
        if (waInstance.qrCode && waInstance.qrCode.count > 0) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.qrCode.count = 0;
          waInstance.lastConnectionNotification = now;
          chatwootImport.clearAll(instance);
        }
        // Se não foi via QR code, verifica o throttling.
        else if (timeSinceLastNotification >= 30000) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.lastConnectionNotification = now;
        } else {
          this.logger.warn(
            `Connection notification skipped for ${instance.instanceName} - too frequent (${timeSinceLastNotification}ms since last)`,
          );
        }
      }

      if (event === 'qrcode.updated') {
        if (body.statusCode === 500) {
          const erroQRcode = `🚨 ${i18next.t('qrlimitreached')}`;
          return await this.createBotMessage(instance, erroQRcode, 'incoming');
        } else {
          const qrBase64 = body?.qrcode?.base64;

          if (!qrBase64) {
            this.logger.error(`QR code event without an image for instance ${instance.instanceName}`);
            return await this.notifyQrError(instance);
          }

          const fileData = Buffer.from(qrBase64.replace('data:image/png;base64,', ''), 'base64');

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          let msgQrCode = `⚡️${i18next.t('qrgeneratedsuccesfully')}\n\n${i18next.t('scanqr')}`;

          if (body?.qrcode?.pairingCode) {
            msgQrCode =
              msgQrCode +
              `\n\n*Pairing Code:* ${body.qrcode.pairingCode.substring(0, 4)}-${body.qrcode.pairingCode.substring(
                4,
                8,
              )}`;
          }

          const posted = await this.createBotQr(
            instance,
            msgQrCode,
            'incoming',
            fileStream,
            `${instance.instanceName}.png`,
          );

          if (posted) {
            this.setQrErrorNotified(instance, false);
          } else {
            await this.notifyQrError(instance);
          }
        }
      }
    } catch (error) {
      this.logger.error(error);

      if (event === 'qrcode.updated') {
        await this.notifyQrError(instance);
      }
    }
  }

  private async notifyQrError(instance: InstanceDto) {
    const notified = ChatwootService.qrErrorNotified.has(this.waMonitor.waInstances[instance.instanceName]);

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT || notified) {
      return;
    }

    this.setQrErrorNotified(instance, true);

    try {
      await this.createBotMessage(instance, i18next.t('cw.inbox.qrError'), 'incoming');
    } catch (error) {
      this.logger.error(error);
    }
  }

  private setQrErrorNotified(instance: InstanceDto, notified: boolean) {
    const waInstance = this.waMonitor.waInstances[instance.instanceName];

    if (!waInstance) {
      return;
    }

    if (notified) {
      ChatwootService.qrErrorNotified.add(waInstance);
    } else {
      ChatwootService.qrErrorNotified.delete(waInstance);
    }
  }

  public normalizeJidIdentifier(remoteJid: string) {
    if (!remoteJid) {
      return '';
    }
    if (remoteJid.includes('@lid')) {
      return remoteJid;
    }
    return remoteJid.replace(/:\d+/, '').split('@')[0];
  }

  /**
   * Limpa entradas antigas do cache de mapeamento LID
   */
  private cleanLidCache() {
    const now = Date.now();
    this.lidToPhoneMap.forEach((value, lid) => {
      if (now - value.timestamp > this.LID_CACHE_TTL_MS) {
        this.lidToPhoneMap.delete(lid);
      }
    });
  }

  /**
   * Salva mapeamento LID → Número Normal
   */
  private saveLidMapping(lid: string, phoneNumber: string) {
    if (!lid || !phoneNumber || !lid.includes('@lid')) {
      return;
    }

    this.cleanLidCache();
    this.lidToPhoneMap.set(lid, {
      phone: phoneNumber,
      timestamp: Date.now(),
    });

    this.logger.verbose(`LID mapping saved: ${lid} → ${phoneNumber}`);
  }

  /**
   * Resolve LID para Número Normal
   * Retorna o número normal se encontrado, ou o LID original se não encontrado
   */
  private async resolveLidToPhone(instance: InstanceDto, messageKey: any): Promise<string | null> {
    const { remoteJid, remoteJidAlt } = messageKey;

    // Se não for LID, retorna o próprio remoteJid
    if (!remoteJid || !remoteJid.includes('@lid')) {
      return remoteJid;
    }

    // 1. Tenta buscar no cache
    const cached = this.lidToPhoneMap.get(remoteJid);
    if (cached) {
      this.logger.verbose(`LID resolved from cache: ${remoteJid} → ${cached.phone}`);
      return cached.phone;
    }

    // 2. Se tem remoteJidAlt (número alternativo), usa ele e salva no cache
    if (remoteJidAlt && !remoteJidAlt.includes('@lid')) {
      this.saveLidMapping(remoteJid, remoteJidAlt);
      this.logger.verbose(`LID resolved from remoteJidAlt: ${remoteJid} → ${remoteJidAlt}`);
      return remoteJidAlt;
    }

    // 3. Tenta buscar no banco de dados do Chatwoot
    try {
      const lidIdentifier = this.normalizeJidIdentifier(remoteJid);
      const contact = await this.findContactByIdentifier(instance, lidIdentifier);

      // Contacts created from a LID carry the LID digits as phone_number.
      // That is not a WhatsApp number and must not be used as one.
      const lidDigits = remoteJid.split('@')[0].split(':')[0];
      const phoneDigits = contact?.phone_number?.replace(/\D/g, '');

      if (phoneDigits && phoneDigits !== lidDigits) {
        // Converte +554498860240 → 554498860240@s.whatsapp.net
        const phoneNumber = phoneDigits + '@s.whatsapp.net';
        this.saveLidMapping(remoteJid, phoneNumber);
        this.logger.verbose(`LID resolved from database: ${remoteJid} → ${phoneNumber}`);
        return phoneNumber;
      }
    } catch (error) {
      this.logger.warn(`Error resolving LID from database: ${error}`);
    }

    // 4. Se não encontrou, retorna null (será necessário criar novo contato)
    this.logger.warn(`Could not resolve LID: ${remoteJid}`);
    return null;
  }

  public startImportHistoryMessages(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    this.createBotMessage(instance, i18next.t('cw.import.startImport'), 'incoming');
  }

  public isImportHistoryAvailable() {
    const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

    return uri && uri !== 'postgres://user:password@hostname:port/dbname';
  }

  public addHistoryMessages(instance: InstanceDto, messagesRaw: MessageModel[]) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    chatwootImport.addHistoryMessages(instance, messagesRaw);
  }

  public addHistoryContacts(instance: InstanceDto, contactsRaw: ContactModel[]) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    return chatwootImport.addHistoryContacts(instance, contactsRaw);
  }

  public async importHistoryMessages(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    this.createBotMessage(instance, i18next.t('cw.import.importingMessages'), 'incoming');

    const totalMessagesImported = await chatwootImport.importHistoryMessages(
      instance,
      this,
      await this.getInbox(instance),
      this.provider,
    );
    this.updateContactAvatarInRecentConversations(instance);

    const msg = Number.isInteger(totalMessagesImported)
      ? i18next.t('cw.import.messagesImported', { totalMessagesImported })
      : i18next.t('cw.import.messagesException');

    this.createBotMessage(instance, msg, 'incoming');

    return totalMessagesImported;
  }

  public async updateContactAvatarInRecentConversations(instance: InstanceDto, limitContacts = 100) {
    try {
      if (!this.isImportHistoryAvailable()) {
        return;
      }

      const client = await this.clientCw(instance);
      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      const inbox = await this.getInbox(instance);
      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      const recentContacts = await chatwootImport.getContactsOrderByRecentConversations(
        inbox,
        this.provider,
        limitContacts,
      );

      const contactIdentifiers = recentContacts
        .map((contact) => contact.identifier)
        .filter((identifier) => identifier !== null);

      const contactsWithProfilePicture = (
        await this.prismaRepository.contact.findMany({
          where: {
            instanceId: instance.instanceId,
            id: {
              in: contactIdentifiers,
            },
            profilePicUrl: {
              not: null,
            },
          },
        })
      ).reduce((acc: Map<string, ContactModel>, contact: ContactModel) => acc.set(contact.id, contact), new Map());

      recentContacts.forEach(async (contact) => {
        if (contactsWithProfilePicture.has(contact.identifier)) {
          client.contacts.update({
            accountId: this.provider.accountId,
            id: contact.id,
            data: {
              avatar_url: contactsWithProfilePicture.get(contact.identifier).profilePictureUrl || null,
            },
          });
        }
      });
    } catch (error) {
      this.logger.error(`Error on update avatar in recent conversations: ${error.toString()}`);
    }
  }

  public async syncLostMessages(
    instance: InstanceDto,
    chatwootConfig: ChatwootDto,
    prepareMessage: (message: any) => any,
  ) {
    try {
      if (!this.isImportHistoryAvailable()) {
        return;
      }
      if (!this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
        return;
      }

      const inbox = await this.getInbox(instance);

      const sqlMessages = `select * from messages m
      where account_id = ${chatwootConfig.accountId}
      and inbox_id = ${inbox.id}
      and created_at >= now() - interval '6h'
      order by created_at desc`;

      const messagesData = (await this.pgClient.query(sqlMessages))?.rows;
      const ids: string[] = messagesData
        .filter((message) => !!message.source_id)
        .map((message) => message.source_id.replace('WAID:', ''));

      const savedMessages = await this.prismaRepository.message.findMany({
        where: {
          Instance: { name: instance.instanceName },
          messageTimestamp: { gte: Number(dayjs().subtract(6, 'hours').unix()) },
          AND: ids.map((id) => ({ key: { path: jsonPath('id'), not: id } })),
        },
      });

      const filteredMessages = savedMessages.filter(
        (msg: any) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid),
      );
      const messagesRaw: any[] = [];
      for (const m of filteredMessages) {
        if (!m.message || !m.key || !m.messageTimestamp) {
          continue;
        }

        if (Long.isLong(m?.messageTimestamp)) {
          m.messageTimestamp = m.messageTimestamp?.toNumber();
        }

        messagesRaw.push(prepareMessage(m as any));
      }

      this.addHistoryMessages(
        instance,
        messagesRaw.filter((msg) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid)),
      );

      await chatwootImport.importHistoryMessages(instance, this, inbox, this.provider);
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      waInstance.clearCacheChatwoot();
    } catch {
      return;
    }
  }
}
