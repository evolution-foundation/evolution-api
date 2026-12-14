import { describe, expect, it, vi } from 'vitest';
import { validate } from 'jsonschema';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { updateContactSchema } from '@validate/chat.schema';

const number = ['5511', '900000001'].join('');
const pnJid = `${number}@s.whatsapp.net`;
const lidJid = ['1234567', '89012345'].join('') + '@lid';

function fakeService({ exists = true, lidForPn = `${lidJid.replace('@', ':12@')}`, pnForLid = null as string } = {}) {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { name: 'baileys-test' },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    configService: { get: () => ({ SAVE_DATA: { CONTACTS: true } }) },
    whatsappNumber: vi.fn(async () => [{ exists, jid: pnJid, number }]),
    contactHandle: { 'contacts.update': vi.fn() },
    prismaRepository: { contact: { updateMany: vi.fn() } },
    client: {
      addOrEditContact: vi.fn(),
      signalRepository: {
        lidMapping: { getLIDForPN: vi.fn(async () => lidForPn), getPNForLID: vi.fn(async () => pnForLid) },
      },
    },
  });
  return service;
}

describe('BaileysStartupService.updateContact', () => {
  it('writes the name to the WhatsApp contact list under the phone number, with the LID in the action', async () => {
    const service = fakeService();

    const result = await service.updateContact({ number, fullName: 'Ana Souza', firstName: 'Ana' });

    expect(service.client.addOrEditContact).toHaveBeenCalledWith(pnJid, {
      fullName: 'Ana Souza',
      firstName: 'Ana',
      lidJid,
    });
    expect(service.contactHandle['contacts.update']).toHaveBeenCalledWith([{ id: pnJid, name: 'Ana Souza' }]);
    expect(result).toEqual({ update: 'success', remoteJid: pnJid, lid: lidJid, fullName: 'Ana Souza' });
  });

  it('resolves the phone number of a LID before writing the contact', async () => {
    const service = fakeService({ pnForLid: `${number}:3@s.whatsapp.net` });

    await service.updateContact({ number: lidJid, fullName: 'Ana Souza' });

    expect(service.client.addOrEditContact).toHaveBeenCalledWith(pnJid, { fullName: 'Ana Souza', lidJid });
  });

  it('rejects groups', async () => {
    const service = fakeService();

    await expect(
      service.updateContact({ number: ['120363', '000000000@g.us'].join(''), fullName: 'Group' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(service.client.addOrEditContact).not.toHaveBeenCalled();
  });

  it('rejects a number that is not on WhatsApp', async () => {
    const service = fakeService({ exists: false });

    await expect(service.updateContact({ number, fullName: 'Ana' })).rejects.toMatchObject({ status: 400 });
    expect(service.client.addOrEditContact).not.toHaveBeenCalled();
  });
});

describe('updateContactSchema', () => {
  it('requires number and fullName', () => {
    expect(validate({ number, fullName: 'Ana' }, updateContactSchema).valid).toBe(true);
    expect(validate({ number }, updateContactSchema).valid).toBe(false);
  });
});
