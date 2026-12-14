import { decryptEventResponse, decryptPollVote, proto } from 'baileys';
import { createHash, randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { configService } from '@config/env.config';

const ownPn = ['5511', '900000001'].join('') + '@s.whatsapp.net';
const contactPn = ['5511', '900000002'].join('') + '@s.whatsapp.net';
const secret = randomBytes(32);

function fakeService(storedMessage: Record<string, any>, storedKey: Record<string, any>) {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { name: 'baileys-test', wuid: ownPn },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    prismaRepository: {
      message: { findFirst: vi.fn(async () => ({ key: storedKey, message: storedMessage })) },
    },
    client: { user: { id: ownPn.replace('@', ':7@') }, relayMessage: vi.fn(async () => 'RELAYED-ID') },
  });
  return service;
}

const pollKey = { id: 'POLL1', remoteJid: contactPn, fromMe: false };
const poll = {
  pollCreationMessage: {
    name: 'Lunch?',
    options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }],
    selectableOptionsCount: 1,
  },
  messageContextInfo: { messageSecret: secret.toString('base64') },
};

describe('BaileysStartupService.pollVoteMessage', () => {
  it('relays a vote that the poll creator can decrypt', async () => {
    const service = fakeService(poll, pollKey);

    await service.pollVoteMessage({ key: pollKey, options: ['Sushi'] });

    const [to, message] = service.client.relayMessage.mock.calls[0];
    expect(to).toBe(contactPn);
    const update = message.pollUpdateMessage;
    expect(update.pollCreationMessageKey).toEqual({ remoteJid: contactPn, fromMe: false, id: 'POLL1' });

    const vote = decryptPollVote(update.vote, {
      pollCreatorJid: contactPn,
      pollMsgId: 'POLL1',
      pollEncKey: secret,
      voterJid: ownPn,
    });
    const sushi = createHash('sha256').update('Sushi').digest();
    expect(vote.selectedOptions.map((option) => Buffer.from(option))).toEqual([sushi]);
  });

  it('rejects an option that is not in the poll', async () => {
    const service = fakeService(poll, pollKey);

    await expect(service.pollVoteMessage({ key: pollKey, options: ['Tacos'] })).rejects.toMatchObject({ status: 400 });
    expect(service.client.relayMessage).not.toHaveBeenCalled();
  });

  it('rejects more options than the poll allows', async () => {
    const service = fakeService(poll, pollKey);

    await expect(service.pollVoteMessage({ key: pollKey, options: ['Pizza', 'Sushi'] })).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('BaileysStartupService.eventResponseMessage', () => {
  it('relays an RSVP that the event creator can decrypt', async () => {
    const eventKey = { id: 'EVENT1', remoteJid: contactPn, fromMe: false };
    const event = {
      eventMessage: { name: 'Team lunch' },
      messageContextInfo: { messageSecret: secret.toString('base64') },
    };
    const service = fakeService(event, eventKey);

    await service.eventResponseMessage({ key: eventKey, response: 'going', extraGuestCount: 2 });

    const [, message] = service.client.relayMessage.mock.calls[0];
    const response = decryptEventResponse(message.encEventResponseMessage, {
      eventCreatorJid: contactPn,
      eventMsgId: 'EVENT1',
      eventEncKey: secret,
      responderJid: ownPn,
    });
    expect(response.response).toBe(proto.Message.EventResponseMessage.EventResponseType.GOING);
    expect(response.extraGuestCount).toBe(2);
  });
});

describe('BaileysStartupService.pollVoteMessage on MySQL', () => {
  it('finds the poll by its key id with a JSONPath string', async () => {
    const get = configService.get.bind(configService);
    vi.spyOn(configService, 'get').mockImplementation((key: any) =>
      key === 'DATABASE' ? { ...get(key), PROVIDER: 'mysql' } : get(key),
    );
    const service = fakeService(poll, pollKey);

    await service.pollVoteMessage({ key: pollKey, options: ['Pizza'] });

    expect(service.prismaRepository.message.findFirst).toHaveBeenCalledWith({
      where: { instanceId: 'instance-id', key: { path: '$.id', equals: 'POLL1' } },
    });
    vi.restoreAllMocks();
  });
});
