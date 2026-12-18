import { proto } from 'baileys';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const axiosGet = vi.hoisted(() => vi.fn());
vi.mock('axios', async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, default: { ...actual.default, get: axiosGet } };
});

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { InstanceController } from '@api/controllers/instance.controller';
import { BusinessStartupService } from '@api/integrations/channel/meta/whatsapp.business.service';
import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';

const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), verbose: vi.fn() };
const wuid = ['5511', '900000001'].join('') + '@s.whatsapp.net';

// A WhatsApp picture URL: the file id is in the path, and the signature (`oh`, `oe`) changes on every request.
const pictureUrl = (fileId: string, signature: string) =>
  `https://pps.whatsapp.net/v/t61.24694-24/${fileId}_n.jpg?ccb=11-4&oh=01_${signature}&oe=6900AAAA&_nc_sid=5e03e0`;

function controllerWith(service: object, stored: Record<string, any>) {
  const update = vi.fn();
  const controller = Object.assign(Object.create(InstanceController.prototype), {
    logger,
    waMonitor: { waInstances: { shop: service } },
    prismaRepository: {
      instance: {
        findUnique: vi.fn(async () => ({ id: 'instance-id', name: 'shop', ...stored })),
        update,
      },
    },
  });
  return { controller, update };
}

describe('InstanceController.refreshProfile', () => {
  const stored = {
    integration: 'WHATSAPP-BAILEYS',
    profileName: 'Old name',
    profilePicUrl: pictureUrl('111_222', 'first'),
  };

  it('saves a name changed on the phone, and reports it', async () => {
    const live = { reachable: true, profileName: 'New name', profilePicUrl: pictureUrl('111_222', 'first') };
    const { controller, update } = controllerWith({ refreshProfile: async () => live }, stored);

    const { instance } = await controller.refreshProfile({ instanceName: 'shop' });

    expect(instance).toMatchObject({ updated: true, nameChanged: true, pictureChanged: false });
    expect(update).toHaveBeenCalledWith({ where: { id: 'instance-id' }, data: { profileName: 'New name' } });
  });

  it('saves a fresh URL of the same picture without reporting a new picture', async () => {
    const fresh = pictureUrl('111_222', 'second');
    const live = { reachable: true, profileName: 'Old name', profilePicUrl: fresh };
    const { controller, update } = controllerWith({ refreshProfile: async () => live }, stored);

    const { instance } = await controller.refreshProfile({ instanceName: 'shop' });

    expect(instance).toMatchObject({ updated: false, nameChanged: false, pictureChanged: false });
    expect(update).toHaveBeenCalledWith({ where: { id: 'instance-id' }, data: { profilePicUrl: fresh } });
  });

  it('reports a new picture when the file changes', async () => {
    const live = { reachable: true, profileName: 'Old name', profilePicUrl: pictureUrl('333_444', 'first') };
    const { controller } = controllerWith({ refreshProfile: async () => live }, stored);

    const { instance } = await controller.refreshProfile({ instanceName: 'shop' });

    expect(instance).toMatchObject({ updated: true, pictureChanged: true });
  });

  it('clears the picture the account no longer has, and keeps it when it could not be read', async () => {
    const removed = controllerWith({ refreshProfile: async () => ({ reachable: true, profilePicUrl: null }) }, stored);
    const unread = controllerWith({ refreshProfile: async () => ({ reachable: true }) }, stored);

    expect((await removed.controller.refreshProfile({ instanceName: 'shop' })).instance).toMatchObject({
      pictureChanged: true,
      after: { profileName: 'Old name', profilePicUrl: null },
    });
    const { instance } = await unread.controller.refreshProfile({ instanceName: 'shop' });
    expect(instance).toMatchObject({ updated: false, after: { profilePicUrl: stored.profilePicUrl } });
    expect(unread.update).not.toHaveBeenCalled();
  });

  it('tells a new Cloud API display name under review', async () => {
    const live = {
      reachable: true,
      profileName: 'Old name',
      newDisplayName: 'Newer name',
      nameStatus: 'PENDING_REVIEW',
    };
    const { controller } = controllerWith(
      { refreshProfile: async () => live },
      { ...stored, integration: 'WHATSAPP-BUSINESS' },
    );

    const { instance } = await controller.refreshProfile({ instanceName: 'shop' });

    expect(instance).toMatchObject({ newDisplayName: 'Newer name', nameStatus: 'PENDING_REVIEW', updated: false });
  });

  it('refuses an instance that is not connected', async () => {
    const { controller, update } = controllerWith({ refreshProfile: async () => ({ reachable: false }) }, stored);

    await expect(controller.refreshProfile({ instanceName: 'shop' })).rejects.toMatchObject({ status: 400 });
    expect(update).not.toHaveBeenCalled();
  });

  it('does not ask on behalf of an EvoHub instance, which reaches WhatsApp through the hub', async () => {
    const refreshProfile = vi.fn();
    const { controller } = controllerWith({ refreshProfile }, { ...stored, integration: 'EVOHUB' });

    await expect(controller.refreshProfile({ instanceName: 'shop' })).rejects.toMatchObject({ status: 400 });
    expect(refreshProfile).not.toHaveBeenCalled();
  });
});

// A service with only what the tested methods touch; the methods themselves come from the real prototype.
function baileysService(client: Record<string, any>, state = 'open') {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    // `instance` first: the instanceId setter writes into it.
    instance: { name: 'shop', wuid },
    instanceId: 'instance-id',
    logger,
    stateConnection: { state },
    client: {
      resyncAppState: vi.fn(async () => undefined),
      query: vi.fn(async () => ({ tag: 'iq', attrs: {}, content: [] })),
      profilePictureUrl: vi.fn(async () => pictureUrl('111_222', 'first')),
      user: { name: 'Profile name' },
      ...client,
    },
  });
  return service;
}

const certificate = (verifiedName: string) =>
  proto.VerifiedNameCertificate.encode({
    details: proto.VerifiedNameCertificate.Details.encode({ verifiedName }).finish(),
  }).finish();

describe('BaileysStartupService.refreshProfile', () => {
  it('re-syncs the app state that holds the name before reading it', async () => {
    const service = baileysService({});
    // The re-sync is what brings a name changed on the phone; the name is read after it.
    service.client.resyncAppState.mockImplementation(async () => {
      service.client.user.name = 'Name changed on the phone';
    });

    const live = await service.refreshProfile();

    expect(service.client.resyncAppState).toHaveBeenCalledWith(['critical_block'], false);
    expect(live).toEqual({
      reachable: true,
      profileName: 'Name changed on the phone',
      profilePicUrl: pictureUrl('111_222', 'first'),
    });
  });

  it('gives the business name of a WhatsApp Business account, from its certificate', async () => {
    const query = vi.fn(async () => ({
      tag: 'iq',
      attrs: {},
      content: [{ tag: 'verified_name', attrs: {}, content: certificate('Business name') }],
    }));
    const service = baileysService({ query });

    const live = await service.refreshProfile();

    expect(live.profileName).toBe('Business name');
    expect(query).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: { to: 's.whatsapp.net', xmlns: 'w:biz', type: 'get' },
      content: [{ tag: 'verified_name', attrs: { jid: wuid } }],
    });
  });

  it('keeps the stored name when the business name could not be asked, so a business is not renamed to a person', async () => {
    const timedOut = Object.assign(new Error('Timed Out'), { output: { statusCode: 408 } });
    const service = baileysService({ query: vi.fn(async () => Promise.reject(timedOut)) });

    expect((await service.refreshProfile()).profileName).toBeUndefined();
  });

  it('uses the profile name when WhatsApp answers that the account has no business name (404)', async () => {
    const notFound = Object.assign(new Error('item-not-found'), { data: 404 });
    const service = baileysService({ query: vi.fn(async () => Promise.reject(notFound)) });

    expect((await service.refreshProfile()).profileName).toBe('Profile name');
  });

  it('tells a removed picture (404) from one that could not be read', async () => {
    const notFound = Object.assign(new Error('item-not-found'), { data: 404 });
    const timedOut = Object.assign(new Error('Timed Out'), { output: { statusCode: 408 } });

    const boomNotFound = Object.assign(new Error('Not Found'), { output: { statusCode: 404 } });

    const removed = baileysService({ profilePictureUrl: vi.fn(async () => Promise.reject(notFound)) });
    const removedBoom = baileysService({ profilePictureUrl: vi.fn(async () => Promise.reject(boomNotFound)) });
    const unread = baileysService({ profilePictureUrl: vi.fn(async () => Promise.reject(timedOut)) });

    expect((await removed.refreshProfile()).profilePicUrl).toBeNull();
    expect((await removedBoom.refreshProfile()).profilePicUrl).toBeNull();
    expect((await unread.refreshProfile()).profilePicUrl).toBeUndefined();
  });

  it('asks nothing while the instance is not connected', async () => {
    const service = baileysService({}, 'close');

    expect(await service.refreshProfile()).toEqual({ reachable: false });
    expect(service.client.resyncAppState).not.toHaveBeenCalled();
    expect(service.client.query).not.toHaveBeenCalled();
    expect(service.client.profilePictureUrl).not.toHaveBeenCalled();
  });
});

describe('BusinessStartupService.refreshProfile', () => {
  beforeEach(() => axiosGet.mockReset());

  function businessService() {
    const service = Object.create(BusinessStartupService.prototype);
    Object.assign(service, {
      instance: { name: 'shop', number: '123456789012345', token: 'EAA' },
      logger,
      configService: { get: () => ({ URL: 'https://graph.facebook.com', VERSION: 'v23.0' }) },
    });
    return service;
  }

  it('reads the approved display name, a name under review and the business profile picture', async () => {
    axiosGet
      .mockResolvedValueOnce({
        data: { verified_name: 'Shop', new_display_name: 'Shop Plus', new_name_status: 'PENDING_REVIEW' },
      })
      .mockResolvedValueOnce({ data: { data: [{ profile_picture_url: pictureUrl('555_666', 'first') }] } });

    const live = await businessService().refreshProfile();

    expect(live).toEqual({
      reachable: true,
      profileName: 'Shop',
      profilePicUrl: pictureUrl('555_666', 'first'),
      newDisplayName: 'Shop Plus',
      nameStatus: 'PENDING_REVIEW',
    });
    expect(axiosGet).toHaveBeenCalledWith(
      'https://graph.facebook.com/v23.0/123456789012345?fields=verified_name,new_display_name,new_name_status',
      expect.objectContaining({ headers: { Authorization: 'Bearer EAA' } }),
    );
    expect(axiosGet).toHaveBeenCalledWith(
      'https://graph.facebook.com/v23.0/123456789012345/whatsapp_business_profile?fields=profile_picture_url',
      expect.anything(),
    );
  });

  it("passes on Meta's error instead of reporting the number without a name", async () => {
    axiosGet.mockRejectedValueOnce({ response: { data: { error: { message: 'Invalid OAuth access token' } } } });

    await expect(businessService().refreshProfile()).rejects.toThrow('Meta: Invalid OAuth access token');
  });
});
