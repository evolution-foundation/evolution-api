import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';

const groupJid = ['1203630', '00000001'].join('') + '@g.us';

function fakeService() {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { name: 'baileys-test', wuid: ['5511', '900000000'].join('') + '@s.whatsapp.net' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    client: {},
    prismaRepository: { contact: { findMany: vi.fn(async () => []) } },
  });
  return service;
}

describe('BaileysStartupService.whatsappNumber for groups', () => {
  it('reads the group from the metadata cache instead of querying WhatsApp again', async () => {
    const service = fakeService();
    service.getGroupMetadataCache = vi.fn(async () => ({ id: groupJid, subject: 'Equipe' }));
    service.findGroup = vi.fn(async () => ({ id: groupJid, subject: 'Equipe' }));

    const result = await service.whatsappNumber({ numbers: [groupJid] });

    expect(service.getGroupMetadataCache).toHaveBeenCalledWith(groupJid);
    expect(service.findGroup).not.toHaveBeenCalled();
    expect(result).toEqual([expect.objectContaining({ jid: groupJid, exists: true, name: 'Equipe' })]);
  });

  it('reports a group missing from WhatsApp as not existing', async () => {
    const service = fakeService();
    service.getGroupMetadataCache = vi.fn(async () => null);
    service.findGroup = vi.fn(async () => null);

    const result = await service.whatsappNumber({ numbers: [groupJid] });

    expect(result).toEqual([expect.objectContaining({ jid: groupJid, exists: false })]);
  });
});

describe('BaileysStartupService.updateGParticipant', () => {
  const blocked = ['5511', '900000002'].join('') + '@s.whatsapp.net';
  const added = ['5511', '900000003'].join('') + '@s.whatsapp.net';

  // groupParticipantsUpdate result when the first number only accepts invites from contacts.
  function addResult(addRequest: object | null) {
    return [
      {
        status: '403',
        jid: blocked,
        content: {
          tag: 'participant',
          attrs: { jid: blocked, error: '403' },
          content: addRequest ? [{ tag: 'add_request', attrs: addRequest }] : undefined,
        },
      },
      { status: '200', jid: added, content: { tag: 'participant', attrs: { jid: added } } },
    ];
  }

  function serviceWith(result: object[]) {
    const service = fakeService();
    service.client = {
      groupParticipantsUpdate: vi.fn(async () => result),
      groupMetadata: vi.fn(async () => ({ id: groupJid, subject: 'Equipe' })),
      relayMessage: vi.fn(async () => 'MSGID'),
    };
    return service;
  }

  it('sends a private invite to a participant whose add was blocked', async () => {
    const service = serviceWith(addResult({ code: 'INVITECODE', expiration: '1767225600' }));

    const { updateParticipants } = await service.updateGParticipant({
      groupJid,
      action: 'add',
      participants: [blocked, added],
      inviteOnAddFailure: true,
      inviteCaption: 'Entre no grupo',
    });

    expect(service.client.relayMessage).toHaveBeenCalledTimes(1);
    const [recipient, message, options] = service.client.relayMessage.mock.calls[0];
    expect(recipient).toBe(blocked);
    expect(message.groupInviteMessage).toEqual(
      expect.objectContaining({ groupJid, inviteCode: 'INVITECODE', groupName: 'Equipe', caption: 'Entre no grupo' }),
    );
    // int64 field: protobuf keeps it as a string or a Long.
    expect(Number(message.groupInviteMessage.inviteExpiration)).toBe(1767225600);
    expect(options.messageId).toEqual(expect.any(String));
    expect(updateParticipants[0].invite).toEqual({ sent: true, code: 'INVITECODE', expiration: '1767225600' });
    expect(updateParticipants[1].invite).toBeUndefined();
  });

  it('reports the invite as not sent when WhatsApp returns no add_request', async () => {
    const service = serviceWith(addResult(null));

    const { updateParticipants } = await service.updateGParticipant({
      groupJid,
      action: 'add',
      participants: [blocked, added],
      inviteOnAddFailure: true,
    });

    expect(service.client.relayMessage).not.toHaveBeenCalled();
    expect(updateParticipants[0].invite).toEqual({ sent: false, reason: 'missing_add_request' });
  });

  it('reports the invite as not sent when relaying it fails', async () => {
    const service = serviceWith(addResult({ code: 'INVITECODE', expiration: '1767225600' }));
    service.client.relayMessage.mockRejectedValueOnce(new Error('relay failed'));

    const { updateParticipants } = await service.updateGParticipant({
      groupJid,
      action: 'add',
      participants: [blocked, added],
      inviteOnAddFailure: true,
    });

    expect(updateParticipants[0].invite).toEqual({ sent: false, reason: 'send_failed' });
  });

  it('keeps the plain add when inviteOnAddFailure is not set', async () => {
    const service = serviceWith(addResult({ code: 'INVITECODE', expiration: '1767225600' }));

    const { updateParticipants } = await service.updateGParticipant({
      groupJid,
      action: 'add',
      participants: [blocked, added],
    });

    expect(service.client.relayMessage).not.toHaveBeenCalled();
    expect(service.client.groupMetadata).not.toHaveBeenCalled();
    expect(updateParticipants[0].invite).toBeUndefined();
  });
});
