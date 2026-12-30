import { describe, expect, it, vi } from 'vitest';

vi.mock('@figuro/chatwoot-sdk/dist/core/request', () => ({ request: vi.fn(async () => ({ payload: [] })) }));
vi.mock('@api/server.module', () => ({}));

import { ChatwootService } from '@api/integrations/chatbot/chatwoot/services/chatwoot.service';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import { ConfigService } from '@config/env.config';
import i18next from '@utils/i18n';

const instance = { instanceName: 'cw-types', instanceId: 'instance-id' };
const phoneJid = ['5511', '900000002', '@', 's.whatsapp.net'].join('');

function buildService() {
  const service: any = new ChatwootService(
    { waInstances: { [instance.instanceName]: {} } } as any,
    new ConfigService(),
    { message: { findFirst: vi.fn(async () => null) } } as any,
    { has: vi.fn(), get: vi.fn(), set: vi.fn(), delete: vi.fn() } as any,
  );
  vi.spyOn(service, 'clientCw').mockResolvedValue({});
  const createConversation = vi.spyOn(service, 'createConversation').mockResolvedValue(42);
  vi.spyOn(service, 'isImportHistoryAvailable').mockReturnValue(false);
  const createMessage = vi.spyOn(service, 'createMessage').mockResolvedValue({ id: 1 });
  return { service, createConversation, createMessage };
}

async function deliver(message: Record<string, unknown>, key: Record<string, unknown> = {}) {
  const { service, createConversation, createMessage } = buildService();
  const messageType = Object.keys(message)[0];

  const result = await service.eventWhatsapp('messages.upsert', instance, {
    key: { id: `IN-${messageType}`, remoteJid: phoneJid, fromMe: false, ...key },
    pushName: 'Maria',
    message,
    messageType,
  });

  return { result, createConversation, contents: createMessage.mock.calls.map((call) => call[2]) };
}

const node = {
  header: { title: 'Appointment' },
  body: { text: 'Tomorrow at 10' },
  footer: { text: 'Reply below' },
  nativeFlowMessage: {
    buttons: [{ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Confirm', id: 'yes' }) }],
  },
};

describe('ChatwootService.eventWhatsapp message types without a plain text field', () => {
  it.each([
    ['a Cloud API template', { templateMessage: { interactiveMessageTemplate: node } }, 'Tomorrow at 10'],
    [
      'a classic template',
      { templateMessage: { hydratedTemplate: { hydratedContentText: 'Code ready' } } },
      'Code ready',
    ],
    ['a buttons message', { buttonsMessage: { contentText: 'Pick one', buttons: [] } }, 'Pick one'],
    ['an interactive message that is not PIX', { interactiveMessage: node }, 'Tomorrow at 10'],
    ['a template button reply', { templateButtonReplyMessage: { selectedDisplayText: 'Confirm' } }, 'Confirm'],
    ['a buttons reply', { buttonsResponseMessage: { selectedDisplayText: 'Confirm' } }, 'Confirm'],
    [
      'an interactive reply',
      {
        interactiveResponseMessage: {
          nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: JSON.stringify({ display_text: 'Confirm' }) },
        },
      },
      'Confirm',
    ],
    ['a poll', { pollCreationMessage: { name: 'Lunch?', options: [{ optionName: 'Yes' }] } }, 'Lunch?'],
    ['a poll v2', { pollCreationMessageV2: { name: 'Lunch?', options: [{ optionName: 'Yes' }] } }, 'Lunch?'],
    ['a poll v3', { pollCreationMessageV3: { name: 'Lunch?', options: [{ optionName: 'Yes' }] } }, 'Lunch?'],
    ['a group invite', { groupInviteMessage: { groupName: 'Team', caption: 'Join us' } }, 'Join us'],
    ['a group invite without caption', { groupInviteMessage: { groupName: 'Team' } }, 'Team'],
    [
      'a photo inside an album',
      { associatedChildMessage: { message: { imageMessage: { caption: 'Photo 1' } } } },
      'Photo 1',
    ],
  ])('delivers %s with its text', async (_name, message, text) => {
    const { contents } = await deliver(message);

    expect(contents).toHaveLength(1);
    expect(contents[0]).toContain(text);
  });

  it('delivers an album with its photo and video count', async () => {
    const { contents } = await deliver({ albumMessage: { expectedImageCount: 3, expectedVideoCount: 1 } });

    expect(contents).toEqual([i18next.t('cw.albumMessage', { images: 3, videos: 1 })]);
  });

  it.each(['en', 'pt-BR', 'es'])('has the album text translated to %s', (language) => {
    expect(i18next.getResource(language, 'translation', 'cw.albumMessage')).toEqual(expect.any(String));
  });

  it('keeps delivering a static PIX key as before, only once', async () => {
    const pix = {
      interactiveMessage: {
        nativeFlowMessage: {
          buttons: [
            {
              name: 'payment_info',
              buttonParamsJson: JSON.stringify({
                payment_settings: [
                  {
                    type: 'pix_static_code',
                    pix_static_code: { merchant_name: 'Loja', key: 'a@b.com', key_type: 'EMAIL' },
                  },
                ],
              }),
            },
          ],
        },
      },
    };

    const { contents } = await deliver(pix);

    expect(contents).toEqual(['*Loja*\nChave PIX: a@b.com (E-mail)']);
  });

  it('returns the Chatwoot message of an interactive message that is not PIX, so replies can quote it', async () => {
    const { result } = await deliver({ interactiveMessage: node });

    expect(result).toEqual({ id: 1 });
  });

  it('names the sender of an interactive message sent in a group', async () => {
    const group = ['120363', '000000001', '@', 'g.us'].join('');
    const participant = ['5511', '900000003', '@', 's.whatsapp.net'].join('');

    const { contents } = await deliver({ interactiveMessage: node }, { remoteJid: group, participant });

    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatch(/^\*\*\+55 .+ - Maria:\*\*\n\n\*\*Appointment\*\*/);
  });

  it('leaves a PIX message out of the history import, as before', () => {
    const { service } = buildService();
    const pix = {
      interactiveMessage: {
        nativeFlowMessage: {
          buttons: [
            {
              name: 'payment_info',
              buttonParamsJson: JSON.stringify({
                payment_settings: [
                  { type: 'pix_static_code', pix_static_code: { merchant_name: 'Loja', key: 'k1', key_type: 'EVP' } },
                ],
              }),
            },
          ],
        },
      },
    };

    expect(chatwootImport.getContentMessage(service, { key: { id: 'OLD-PIX' }, message: pix } as any)).toBe('');
  });

  it('does not open a conversation for a message type it cannot show', async () => {
    const { createConversation, contents } = await deliver({ keepInChatMessage: { keepType: 1 } });

    expect(createConversation).not.toHaveBeenCalled();
    expect(contents).toEqual([]);
  });
});
