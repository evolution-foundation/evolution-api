import { FetchGroupsByParticipant } from '@api/dto/group.dto';
import { EvolutionStartupService } from '@api/integrations/channel/evolution/evolution.channel.service';
import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';
import {
  expandPhoneDigitVariants,
  filterGroupsByParticipant,
  GroupMetadataLike,
  LidMappingResolver,
  parseParticipantQuery,
} from '@api/integrations/channel/whatsapp/helpers/groupParticipantMatcher.helper';
import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { GroupRouter } from '@api/routes/group.router';
import { fetchGroupsByParticipantSchema } from '@validate/group.schema';
import type { Request, Response } from 'express';
import { validate } from 'jsonschema';
import { describe, expect, it, type Mock, vi } from 'vitest';

const { mockFetchGroupsByParticipant } = vi.hoisted(() => ({
  mockFetchGroupsByParticipant: vi.fn(),
}));

vi.mock('@api/server.module', () => ({
  groupController: {
    fetchGroupsByParticipant: mockFetchGroupsByParticipant,
  },
  chatbotController: { emit: vi.fn() },
  waMonitor: {},
  eventManager: {},
}));

interface BaileysGroupClientStub {
  groupFetchAllParticipating: Mock;
  signalRepository?: {
    lidMapping?: LidMappingResolver;
  };
}

interface BaileysGroupServiceStub {
  client: BaileysGroupClientStub;
  profilePicture: Mock;
}

describe('groupParticipantMatcher helper (#2913)', () => {
  it('parses formatted phone numbers, WhatsApp PN JIDs, and LIDs while rejecting malformed inputs', () => {
    const brMobile = parseParticipantQuery('+55 (11) 98765-4321');
    expect(brMobile).toEqual({
      kind: 'phone',
      digits: '5511987654321',
      variants: ['5511987654321', '551187654321'],
    });

    const brNoNine = parseParticipantQuery('551187654321');
    expect(brNoNine).toEqual({
      kind: 'phone',
      digits: '551187654321',
      variants: ['551187654321', '5511987654321'],
    });

    const pnJid = parseParticipantQuery('5511987654321:4@s.whatsapp.net');
    expect(pnJid?.kind).toBe('phone');
    if (pnJid?.kind === 'phone') {
      expect(pnJid.digits).toBe('5511987654321');
    }

    const lid = parseParticipantQuery('123456789012345:2@lid');
    expect(lid).toEqual({
      kind: 'lid',
      lidUser: '123456789012345',
      lidJid: '123456789012345@lid',
    });

    expect(parseParticipantQuery('')).toBeNull();
    expect(parseParticipantQuery('   ')).toBeNull();
    expect(parseParticipantQuery('not-a-number')).toBeNull();
    expect(parseParticipantQuery('120363000000000001@g.us')).toBeNull();
    expect(parseParticipantQuery('12345')).toBeNull();
    expect(expandPhoneDigitVariants('14155550199')).toEqual(['14155550199']);
  });

  it('never matches phone digits against LID digits', async () => {
    const sameDigits = '5511987654321';
    const groups: GroupMetadataLike[] = [
      {
        id: '120363000000000001@g.us',
        subject: 'LID Only With Colliding Digits',
        participants: [{ id: `${sameDigits}@lid`, lid: `${sameDigits}@lid` }],
      },
    ];

    const phoneTarget = parseParticipantQuery(sameDigits);
    expect(phoneTarget).not.toBeNull();
    const phoneMatches = await filterGroupsByParticipant(groups, phoneTarget!);
    expect(phoneMatches).toEqual([]);

    const lidTarget = parseParticipantQuery(`${sameDigits}@lid`);
    expect(lidTarget).not.toBeNull();
    const lidMatches = await filterGroupsByParticipant(groups, lidTarget!);
    expect(lidMatches).toEqual([{ id: '120363000000000001@g.us', subject: 'LID Only With Colliding Digits' }]);
  });

  it('matches across phoneNumber, jid, id, lid, Brazilian 9th digit, lidMapping, and cross-group metadata fallback', async () => {
    const groups: GroupMetadataLike[] = [
      {
        id: '120363000000000001@g.us',
        subject: 'Sales Team',
        participants: [
          {
            id: '999888777666555@lid',
            lid: '999888777666555@lid',
            phoneNumber: '551187654321@s.whatsapp.net',
          },
        ],
      },
      {
        id: '120363000000000002@g.us',
        subject: 'LID-Only Ops Group',
        participants: [
          {
            id: '999888777666555@lid',
            jid: '999888777666555@lid',
          },
        ],
      },
      {
        id: '120363000000000003@g.us',
        subject: 'Unrelated Group',
        participants: [
          {
            id: '5521999990000@s.whatsapp.net',
            phoneNumber: '5521999990000@s.whatsapp.net',
          },
        ],
      },
    ];

    // Even if lidMapping throws, cross-group metadata links the phone to the LID and finds both groups
    const failingLidMapping: LidMappingResolver = {
      getLIDForPN: vi.fn(async () => {
        throw new Error('signal store unavailable');
      }),
      getPNForLID: vi.fn(async () => {
        throw new Error('signal store unavailable');
      }),
    };

    const byPhone = await filterGroupsByParticipant(
      groups,
      parseParticipantQuery('+55 (11) 98765-4321')!,
      failingLidMapping,
    );
    expect(byPhone).toEqual([
      { id: '120363000000000001@g.us', subject: 'Sales Team' },
      { id: '120363000000000002@g.us', subject: 'LID-Only Ops Group' },
    ]);

    // Using lidMapping when a group only exposes phoneNumber and the caller passes a LID
    const pnOnlyGroups: GroupMetadataLike[] = [
      {
        id: '120363000000000009@g.us',
        subject: 'Legacy PN Group',
        participants: [{ id: '5511987654321@s.whatsapp.net' }],
      },
    ];
    const workingLidMapping: LidMappingResolver = {
      getPNForLID: vi.fn(async () => '5511987654321@s.whatsapp.net'),
    };
    const byLid = await filterGroupsByParticipant(
      pnOnlyGroups,
      parseParticipantQuery('999888777666555@lid')!,
      workingLidMapping,
    );
    expect(byLid).toEqual([{ id: '120363000000000009@g.us', subject: 'Legacy PN Group' }]);

    // Chained multi-group identity propagation regardless of group order
    const chainedGroups: GroupMetadataLike[] = [
      {
        id: '120363000000000010@g.us',
        subject: 'Earlier LID-Only Group',
        participants: [{ id: '777666555444333@lid' }],
      },
      {
        id: '120363000000000011@g.us',
        subject: 'Bridge Group',
        participants: [{ lid: '777666555444333@lid', phoneNumber: '5511977770000@s.whatsapp.net' }],
      },
    ];
    const chainedMatches = await filterGroupsByParticipant(
      chainedGroups,
      parseParticipantQuery('5511977770000')!,
    );
    expect(chainedMatches).toEqual([
      { id: '120363000000000010@g.us', subject: 'Earlier LID-Only Group' },
      { id: '120363000000000011@g.us', subject: 'Bridge Group' },
    ]);
  });
});

describe('BaileysStartupService.fetchGroupsByParticipant & channel stubs (#2913)', () => {
  it('calls groupFetchAllParticipating once, skips profilePicture, and returns only id and subject', async () => {
    const groupFetchAllParticipating = vi.fn(async () => ({
      '120363000000000001@g.us': {
        id: '120363000000000001@g.us',
        subject: 'Engineering',
        desc: 'Extra field that must not be returned',
        participants: [{ id: '5511999990001@s.whatsapp.net' }],
      },
      '120363000000000002@g.us': {
        id: '120363000000000002@g.us',
        subject: 'Other',
        participants: [{ id: '5511999990002@s.whatsapp.net' }],
      },
    }));

    const service = Object.create(BaileysStartupService.prototype) as BaileysStartupService;
    const internal = service as unknown as BaileysGroupServiceStub;
    internal.profilePicture = vi.fn(async () => ({ profilePictureUrl: 'https://example.test/pic.jpg' }));
    internal.client = {
      groupFetchAllParticipating,
      signalRepository: {
        lidMapping: {
          getLIDForPN: vi.fn(async () => null),
        },
      },
    };

    const result = await service.fetchGroupsByParticipant({ participant: '5511999990001' });

    expect(groupFetchAllParticipating).toHaveBeenCalledTimes(1);
    expect(internal.profilePicture).not.toHaveBeenCalled();
    expect(result).toEqual([{ id: '120363000000000001@g.us', subject: 'Engineering' }]);
    expect(Object.keys(result[0] ?? {})).toEqual(['id', 'subject']);
  });

  it('returns empty array when groupFetchAllParticipating resolves to undefined', async () => {
    const service = Object.create(BaileysStartupService.prototype) as BaileysStartupService;
    const internal = service as unknown as BaileysGroupServiceStub;
    internal.client = {
      groupFetchAllParticipating: vi.fn(async () => undefined),
    };

    const result = await service.fetchGroupsByParticipant({ participant: '5511999990001' });
    expect(result).toEqual([]);
  });

  it('rejects malformed participant input with 400 Bad Request', async () => {
    const service = Object.create(BaileysStartupService.prototype) as BaileysStartupService;
    await expect(service.fetchGroupsByParticipant({ participant: '120363000000000001@g.us' })).rejects.toMatchObject({
      status: 400,
      error: 'Bad Request',
    });
  });

  it('throws 400 Bad Request on Cloud API and Evolution channel stubs', async () => {
    const business = Object.create(BusinessStartupService.prototype) as BusinessStartupService;
    const evolution = Object.create(EvolutionStartupService.prototype) as EvolutionStartupService;

    await expect(business.fetchGroupsByParticipant()).rejects.toMatchObject({
      status: 400,
      error: 'Bad Request',
    });
    await expect(evolution.fetchGroupsByParticipant()).rejects.toMatchObject({
      status: 400,
      error: 'Bad Request',
    });
  });
});

describe('fetchGroupsByParticipantSchema & GroupRouter validation (#2913)', () => {
  it('validates phone numbers and LIDs and rejects missing or malformed values', () => {
    expect(validate({ participant: '5511999990001' }, fetchGroupsByParticipantSchema).valid).toBe(true);
    expect(validate({ participant: '+55 (11) 99999-0001' }, fetchGroupsByParticipantSchema).valid).toBe(true);
    expect(validate({ participant: '123456789012345@lid' }, fetchGroupsByParticipantSchema).valid).toBe(true);
    expect(validate({ participant: '5511999990001@s.whatsapp.net' }, fetchGroupsByParticipantSchema).valid).toBe(true);

    expect(validate({}, fetchGroupsByParticipantSchema).valid).toBe(false);
    expect(validate({ participant: '' }, fetchGroupsByParticipantSchema).valid).toBe(false);
    expect(validate({ participant: 'abc' }, fetchGroupsByParticipantSchema).valid).toBe(false);
    expect(validate({ participant: '120363000000000001@g.us' }, fetchGroupsByParticipantSchema).valid).toBe(false);
  });

  it('routes GET /fetchGroupsByParticipant/:instanceName through participantQueryValidate', async () => {
    mockFetchGroupsByParticipant.mockReset();
    mockFetchGroupsByParticipant.mockResolvedValue([{ id: '120363000000000001@g.us', subject: 'Team' }]);

    const groupRouter = new GroupRouter();
    const layers = groupRouter.router.stack as Array<{
      route?: {
        path?: string;
        methods?: Record<string, boolean>;
        stack: Array<{ handle: (req: Request, res: Response) => Promise<void> }>;
      };
    }>;
    const routeLayer = layers.find(
      (layer) => layer.route?.path === '/fetchGroupsByParticipant/:instanceName' && layer.route.methods?.get,
    );
    expect(routeLayer).toBeDefined();

    const handler = routeLayer!.route!.stack[0]!.handle;

    const status = vi.fn().mockReturnThis();
    const json = vi.fn();
    const res = { status, json } as unknown as Response;
    const req = {
      params: { instanceName: 'demo-instance' },
      query: { participant: '5511999990001' },
    } as unknown as Request;

    await handler(req, res);

    expect(mockFetchGroupsByParticipant).toHaveBeenCalledWith(
      { instanceName: 'demo-instance' },
      expect.objectContaining({ participant: '5511999990001' }),
    );
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith([{ id: '120363000000000001@g.us', subject: 'Team' }]);

    // Missing participant query rejects with 400 Bad Request
    const badReq = {
      params: { instanceName: 'demo-instance' },
      query: {},
    } as unknown as Request;
    await expect(handler(badReq, res)).rejects.toMatchObject({ status: 400, error: 'Bad Request' });

    // Malformed participant rejects with 400 Bad Request
    const malformedReq = {
      params: { instanceName: 'demo-instance' },
      query: { participant: '120363000000000001@g.us' },
    } as unknown as Request;
    await expect(handler(malformedReq, res)).rejects.toMatchObject({ status: 400, error: 'Bad Request' });

    const dto = new FetchGroupsByParticipant();
    dto.participant = '5511999990001';
    expect(dto.participant).toBe('5511999990001');
  });
});
