import { validate } from 'jsonschema';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@api/server.module', () => ({}));

import { WebhookController } from '@api/integrations/event/webhook/webhook.controller';
import { webhookSchema } from '@api/integrations/event/webhook/webhook.schema';
import { instanceSchema } from '@validate/instance.schema';

const validUrls = [
  'https://example.com/hook',
  'http://localhost:8080/hook',
  'https://[::1]:8443/hook?token=abc',
  'HTTPS://example.com/hook',
  'hTtPs://example.com/hook',
  '  https://example.com/hook  ',
];

const invalidUrls = [
  'ftp://example.com/hook',
  'example.com/hook',
  'https://',
  'https://?token=abc',
  'https://#fragment',
  'https:///hook',
  'https://example.com:invalid/hook',
  'https://[invalid]/hook',
  'https://example.com/hook with spaces',
  '   ',
];

describe('webhook settings schema', () => {
  it.each(validUrls)('accepts %j on an enabled webhook', (url) => {
    expect(validate({ webhook: { enabled: true, url } }, webhookSchema).valid).toBe(true);
  });

  it.each(invalidUrls)('rejects %j on an enabled webhook', (url) => {
    expect(validate({ webhook: { enabled: true, url } }, webhookSchema).valid).toBe(false);
  });

  it('does not check the url of a disabled webhook', () => {
    expect(validate({ webhook: { enabled: false, url: 'ftp://legacy' } }, webhookSchema).valid).toBe(true);
  });

  it('rejects a long malformed url in linear time', () => {
    const url = `http://${'a'.repeat(50_000)} x`;
    const startedAt = performance.now();

    expect(validate({ webhook: { enabled: true, url } }, webhookSchema).valid).toBe(false);
    expect(validate({ instanceName: 'hook', webhook: { url } }, instanceSchema).valid).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});

describe('instance creation schema', () => {
  const create = (webhook?: Record<string, unknown>) =>
    validate({ instanceName: 'hook', integration: 'WHATSAPP-BAILEYS', ...(webhook && { webhook }) }, instanceSchema);

  it('does not need webhook settings', () => {
    expect(create().valid).toBe(true);
  });

  it.each(validUrls)('accepts the webhook url %j', (url) => {
    expect(create({ url }).valid).toBe(true);
    expect(create({ enabled: true, url }).valid).toBe(true);
  });

  it.each(invalidUrls.filter((url) => url.trim()))('rejects the webhook url %j', (url) => {
    expect(create({ url }).valid).toBe(false);
    expect(create({ enabled: true, url }).valid).toBe(false);
  });

  it('requires a url when the webhook is enabled', () => {
    expect(create({ enabled: true }).valid).toBe(false);
    expect(create({ enabled: true, url: '' }).valid).toBe(false);
  });

  it('keeps accepting a disabled webhook or an empty url', () => {
    expect(create({ enabled: false }).valid).toBe(true);
    expect(create({ enabled: false, url: '' }).valid).toBe(true);
    expect(create({ enabled: false, url: 'ftp://legacy' }).valid).toBe(true);
    expect(create({ url: '' }).valid).toBe(true);
  });

  it('explains what is wrong with the url', () => {
    const descriptions = create({ url: 'ftp://example.com/hook' }).errors.map((e) => e.schema['description']);
    expect(descriptions).toContain('The "url" must be a valid http or https URL');
  });
});

describe('WebhookController.set', () => {
  const setup = () => {
    const upsert = vi.fn(async (args: any) => args.create);
    const controller = new WebhookController(
      { webhook: { upsert } } as any,
      { waInstances: { hook: { instanceId: 'instance-id' } } } as any,
    );
    return { upsert, controller };
  };

  it('stores a trimmed url with a lowercase scheme on create and update', async () => {
    const { upsert, controller } = setup();

    await controller.set('hook', { webhook: { enabled: true, events: [], url: '  HTTPS://example.com/hook  ' } });

    const { create, update } = upsert.mock.calls[0][0];
    expect(create.url).toBe('https://example.com/hook');
    expect(update.url).toBe('https://example.com/hook');
  });

  it('rejects a malformed url on an enabled webhook before storing it', async () => {
    const { upsert, controller } = setup();

    for (const url of [
      'https://?',
      'https://example.com:invalid/hook',
      'https://[invalid]/hook',
      'ftp://example.com',
    ]) {
      await expect(controller.set('hook', { webhook: { enabled: true, events: [], url } })).rejects.toMatchObject({
        status: 400,
        message: ['The "url" must be a valid http or https URL'],
      });
    }
    expect(upsert).not.toHaveBeenCalled();
  });

  it('stores the url of a disabled webhook as it came', async () => {
    const { upsert, controller } = setup();

    await controller.set('hook', { webhook: { enabled: false, events: [], url: 'ftp://legacy' } });

    expect(upsert.mock.calls[0][0].create.url).toBe('ftp://legacy');
  });

  it('stores an empty url as it came, as instance creation may send it', async () => {
    const { upsert, controller } = setup();

    await controller.set('hook', { webhook: { enabled: true, events: [], url: '' } });

    expect(upsert.mock.calls[0][0].create.url).toBe('');
  });
});
