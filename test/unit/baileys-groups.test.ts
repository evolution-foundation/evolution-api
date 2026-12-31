import { afterEach, describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { CacheService } from '@api/services/cache.service';
import type { GroupParticipantQuery } from '@api/dto/group.dto';
import type { GroupSummary, LidMappingResolver } from '@utils/groupParticipantMatch';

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
    };
    service.sendMessageWithTyping = vi.fn(async () => ({}));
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

    // Sent like any other message, so it is stored, emitted as SEND_MESSAGE and mirrored to Chatwoot.
    expect(service.sendMessageWithTyping).toHaveBeenCalledTimes(1);
    expect(service.sendMessageWithTyping).toHaveBeenCalledWith(blocked, {
      groupInviteMessage: {
        groupJid,
        inviteCode: 'INVITECODE',
        inviteExpiration: 1767225600,
        groupName: 'Equipe',
        caption: 'Entre no grupo',
      },
    });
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

    expect(service.sendMessageWithTyping).not.toHaveBeenCalled();
    expect(updateParticipants[0].invite).toEqual({ sent: false, reason: 'missing_add_request' });
  });

  it('reports the invite as not sent when sending it fails', async () => {
    const service = serviceWith(addResult({ code: 'INVITECODE', expiration: '1767225600' }));
    service.sendMessageWithTyping.mockRejectedValueOnce(new Error('send failed'));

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

    expect(service.sendMessageWithTyping).not.toHaveBeenCalled();
    expect(service.client.groupMetadata).not.toHaveBeenCalled();
    expect(updateParticipants[0].invite).toBeUndefined();
  });
});

describe('group metadata cache after the instance leaves a group', () => {
  const ownNumber = ['5511', '900000000'].join('');
  const ownLid = ['1987', '00000000'].join('');
  const other = ['5511', '900000003'].join('') + '@s.whatsapp.net';

  afterEach(() => vi.restoreAllMocks());

  function serviceWithCache() {
    const cacheDelete = vi.spyOn(CacheService.prototype, 'delete').mockResolvedValue(undefined);
    const service = fakeService();
    service.client = {
      user: { id: `${ownNumber}:12@s.whatsapp.net`, lid: `${ownLid}:12@lid` },
      groupLeave: vi.fn(async () => undefined),
    };
    service.updateGroupMetadataCache = vi.fn(async () => null);
    return { service, cacheDelete };
  }

  it('drops the group when the instance is removed by phone number', async () => {
    const { service, cacheDelete } = serviceWithCache();

    await service.syncGroupMetadataCache({
      id: groupJid,
      participants: [`${ownNumber}@s.whatsapp.net`],
      action: 'remove',
    });

    expect(cacheDelete).toHaveBeenCalledWith(groupJid);
    expect(service.updateGroupMetadataCache).not.toHaveBeenCalled();
  });

  it('drops the group when the instance is removed by LID', async () => {
    const { service, cacheDelete } = serviceWithCache();

    await service.syncGroupMetadataCache({ id: groupJid, participants: [{ id: `${ownLid}@lid` }], action: 'remove' });

    expect(cacheDelete).toHaveBeenCalledWith(groupJid);
  });

  it('refreshes the group when someone else is removed', async () => {
    const { service, cacheDelete } = serviceWithCache();

    await service.syncGroupMetadataCache({ id: groupJid, participants: [{ id: other }], action: 'remove' });

    expect(cacheDelete).not.toHaveBeenCalled();
    expect(service.updateGroupMetadataCache).toHaveBeenCalledWith(groupJid);
  });

  it('refreshes the group when the instance is added back', async () => {
    const { service, cacheDelete } = serviceWithCache();

    await service.syncGroupMetadataCache({
      id: groupJid,
      participants: [`${ownNumber}@s.whatsapp.net`],
      action: 'add',
    });

    expect(cacheDelete).not.toHaveBeenCalled();
    expect(service.updateGroupMetadataCache).toHaveBeenCalledWith(groupJid);
  });

  it('drops the group after leaving it through the API', async () => {
    const { service, cacheDelete } = serviceWithCache();

    await expect(service.leaveGroup({ groupJid })).resolves.toEqual({ groupJid, leave: true });

    expect(cacheDelete).toHaveBeenCalledWith(groupJid);
  });
});

describe('BaileysStartupService.fetchGroupsByParticipant', () => {
  const phone = ['5511', '987654321'].join('');
  const phoneJid = `${phone}@s.whatsapp.net`;
  const lid = ['1000000', '00000001'].join('') + '@lid';
  const otherLid = ['1000000', '00000002'].join('') + '@lid';
  const otherGroupJid = ['1203630', '00000002'].join('') + '@g.us';
  const lidOnlyGroupJid = ['1203630', '00000003'].join('') + '@g.us';

  type FakeParticipant = { id?: string; phoneNumber?: string };
  type FakeGroup = { id: string; subject?: string; participants?: FakeParticipant[] };

  function serviceWith(groups: Record<string, FakeGroup> | undefined, lidMapping?: LidMappingResolver) {
    const service = fakeService();
    service.stateConnection = { state: 'open' };
    service.client = {
      ws: { isOpen: true },
      groupFetchAllParticipating: vi.fn(async () => groups),
      signalRepository: lidMapping ? { lidMapping } : undefined,
    };
    service.profilePicture = vi.fn();
    return service;
  }

  const groups: Record<string, FakeGroup> = {
    [groupJid]: {
      id: groupJid,
      subject: 'Equipe',
      participants: [{ id: lid, phoneNumber: phoneJid }],
    },
    [otherGroupJid]: {
      id: otherGroupJid,
      subject: 'Outro',
      participants: [{ id: otherLid }],
    },
    [lidOnlyGroupJid]: { id: lidOnlyGroupJid, subject: 'So LID', participants: [{ id: lid }] },
  };

  // No participant entry links phone and LID here, so only the LID mapping can connect them.
  const mappingGroups: Record<string, FakeGroup> = {
    [groupJid]: { id: groupJid, subject: 'Equipe', participants: [{ id: phoneJid }] },
    [lidOnlyGroupJid]: { id: lidOnlyGroupJid, subject: 'So LID', participants: [{ id: lid }] },
  };

  it('returns only the id and subject of the groups that match, without fetching pictures', async () => {
    const service = serviceWith(groups);

    const result = await service.fetchGroupsByParticipant({ participant: phone });

    expect(result).toEqual([
      { id: groupJid, subject: 'Equipe' },
      { id: lidOnlyGroupJid, subject: 'So LID' },
    ]);
    expect(service.client.groupFetchAllParticipating).toHaveBeenCalledTimes(1);
    expect(service.profilePicture).not.toHaveBeenCalled();
  });

  it('also finds groups that list the participant only by LID when the phone maps to that LID', async () => {
    const lidMapping = { getLIDForPN: vi.fn(async () => lid), getPNForLID: vi.fn(async () => null) };
    const service = serviceWith(mappingGroups, lidMapping);

    const result: GroupSummary[] = await service.fetchGroupsByParticipant({ participant: phone });

    expect(result.map((group) => group.id).sort()).toEqual([groupJid, lidOnlyGroupJid].sort());
    expect(lidMapping.getLIDForPN).toHaveBeenCalledWith(phoneJid);
  });

  it('accepts a LID and resolves its phone number', async () => {
    const lidMapping = {
      getLIDForPN: vi.fn(async () => null),
      getPNForLID: vi.fn(async () => phoneJid),
    };
    const service = serviceWith(mappingGroups, lidMapping);

    const result: GroupSummary[] = await service.fetchGroupsByParticipant({ participant: lid });

    expect(result.map((group) => group.id).sort()).toEqual([groupJid, lidOnlyGroupJid].sort());
    expect(lidMapping.getPNForLID).toHaveBeenCalledWith(lid);
  });

  it('falls back to the group metadata when the LID mapping fails', async () => {
    const lidMapping = {
      getLIDForPN: vi.fn(async () => {
        throw new Error('mapping unavailable');
      }),
      getPNForLID: vi.fn(async () => null),
    };
    const service = serviceWith(groups, lidMapping);

    await expect(service.fetchGroupsByParticipant({ participant: phone })).resolves.toEqual([
      { id: groupJid, subject: 'Equipe' },
      { id: lidOnlyGroupJid, subject: 'So LID' },
    ]);
    expect(service.logger.warn).toHaveBeenCalledWith(expect.stringContaining('getLIDForPN failed'));
  });

  it('uses the same captured client for groups and LID mapping when the socket is replaced mid-request', async () => {
    const staleMapping = { getLIDForPN: vi.fn(async () => lid), getPNForLID: vi.fn(async () => null) };
    const freshMapping = { getLIDForPN: vi.fn(async () => otherLid), getPNForLID: vi.fn(async () => null) };
    const service = fakeService();
    service.stateConnection = { state: 'open' };
    service.client = {
      ws: { isOpen: true },
      signalRepository: { lidMapping: staleMapping },
      groupFetchAllParticipating: vi.fn(async () => {
        service.client = {
          signalRepository: { lidMapping: freshMapping },
          groupFetchAllParticipating: vi.fn(async () => ({})),
        };
        return groups;
      }),
    };

    const result: GroupSummary[] = await service.fetchGroupsByParticipant({ participant: phone });

    expect(result.map((group) => group.id).sort()).toEqual([groupJid, lidOnlyGroupJid].sort());
    expect(staleMapping.getLIDForPN).toHaveBeenCalled();
    expect(freshMapping.getLIDForPN).not.toHaveBeenCalled();
  });

  it('answers an error when the instance has no connected client', async () => {
    const service = fakeService();
    service.stateConnection = { state: 'open' };

    await expect(service.fetchGroupsByParticipant({ participant: phone })).rejects.toMatchObject({ status: 400 });
  });

  it('answers an error when the socket closed while a client is still assigned', async () => {
    const service = serviceWith(groups);
    service.stateConnection = { state: 'close' };

    await expect(service.fetchGroupsByParticipant({ participant: phone })).rejects.toMatchObject({ status: 400 });
    expect(service.client.groupFetchAllParticipating).not.toHaveBeenCalled();
  });

  it('answers an error when the socket reports it is not open', async () => {
    const service = serviceWith(groups);
    service.client.ws.isOpen = false;

    await expect(service.fetchGroupsByParticipant({ participant: phone })).rejects.toMatchObject({ status: 400 });
    expect(service.client.groupFetchAllParticipating).not.toHaveBeenCalled();
  });

  it('answers an error when WhatsApp does not return the group list', async () => {
    await expect(serviceWith(undefined).fetchGroupsByParticipant({ participant: phone })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('answers an empty list when the instance has no groups', async () => {
    await expect(serviceWith({}).fetchGroupsByParticipant({ participant: phone })).resolves.toEqual([]);
  });

  it('answers an empty list when no group has the participant', async () => {
    const service = serviceWith(groups);

    await expect(service.fetchGroupsByParticipant({ participant: ['5511', '900000000'].join('') })).resolves.toEqual(
      [],
    );
  });

  it.each([
    ['a malformed participant', { participant: 'abcde' }],
    ['a group JID', { participant: groupJid }],
    ['a missing participant', {}],
  ])('rejects %s with 400 before querying WhatsApp', async (_name, query) => {
    const service = serviceWith(groups);

    await expect(service.fetchGroupsByParticipant(query as GroupParticipantQuery)).rejects.toMatchObject({
      status: 400,
    });
    expect(service.client.groupFetchAllParticipating).not.toHaveBeenCalled();
  });
});
