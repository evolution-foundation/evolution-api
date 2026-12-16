import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';
import { validate } from 'jsonschema';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';
import { productMessageSchema } from '@validate/message.schema';

const number = ['5511', '900000001'].join('');
const businessOwnerJid = ['5511', '900000002'].join('') + '@s.whatsapp.net';

function fakeService() {
  const service = Object.create(BaileysStartupService.prototype);
  Object.assign(service, {
    instance: { name: 'baileys-test' },
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    sendMessageWithTyping: vi.fn(async () => ({})),
  });
  return service;
}

describe('BaileysStartupService.productMessage', () => {
  it('sends a catalog product with the image URL and the business owner', async () => {
    const service = fakeService();
    const productImage = 'https://example.com/product.jpg';
    const downloaded = { stream: Readable.from([Buffer.from('jpg')]) };
    service.downloadMediaStream = vi.fn(async () => downloaded);

    await service.productMessage({
      number,
      productId: '1234567890',
      businessOwnerJid,
      productImage,
      title: 'Shirt',
      currencyCode: 'BRL',
      priceAmount1000: 59900,
    });

    const [to, content] = service.sendMessageWithTyping.mock.calls[0];
    expect(service.downloadMediaStream).toHaveBeenCalledWith(productImage);
    expect(to).toBe(number);
    expect(content).toEqual(
      expect.objectContaining({
        businessOwnerJid,
        product: expect.objectContaining({
          productImage: downloaded,
          productId: '1234567890',
          title: 'Shirt',
          currencyCode: 'BRL',
          priceAmount1000: '59900',
          productImageCount: 1,
        }),
      }),
    );
  });

  it('sends a base64 image as a buffer', async () => {
    const service = fakeService();
    const image = Buffer.from('jpeg-bytes');

    await service.productMessage({ number, productId: '1', businessOwnerJid, productImage: image.toString('base64') });

    const [, content] = service.sendMessageWithTyping.mock.calls[0];
    expect(Buffer.isBuffer(content.product.productImage)).toBe(true);
    expect(content.product.productImage.equals(image)).toBe(true);
  });
});

describe('productMessageSchema', () => {
  const base = { number, productId: '1', businessOwnerJid, productImage: 'https://example.com/p.jpg' };

  it('accepts the minimal payload', () => {
    expect(validate(base, productMessageSchema).valid).toBe(true);
  });

  it('requires the business owner as a phone number JID', () => {
    expect(validate({ ...base, businessOwnerJid: '123@lid' }, productMessageSchema).valid).toBe(false);
    const { businessOwnerJid: _omit, ...withoutOwner } = base;
    expect(validate(withoutOwner, productMessageSchema).valid).toBe(false);
  });
});
