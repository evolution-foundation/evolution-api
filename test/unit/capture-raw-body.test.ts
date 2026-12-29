import { createHmac } from 'crypto';
import express, { json } from 'express';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { captureRawBody, RawBodyRequest } from '@utils/captureRawBody';

describe('captureRawBody', () => {
  const secret = 'test-secret';
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(json({ verify: captureRawBody }));
    app.post('/webhook', (req, res) => {
      const rawBody = (req as unknown as RawBodyRequest).rawBody;
      res.json({
        raw: rawBody ? rawBody.toString('utf8') : null,
        signature: rawBody ? `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}` : null,
        parsed: req.body,
      });
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('keeps the exact bytes the sender signed, which re-serializing the parsed body would change', async () => {
    const payload = '{ "entry":  [ { "id": "1" } ],\n  "text": "olá" }';
    const signature = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;

    const response = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    const body = await response.json();

    expect(body.raw).toBe(payload);
    expect(body.signature).toBe(signature);
    expect(JSON.stringify(body.parsed)).not.toBe(payload);
    expect(body.parsed).toEqual({ entry: [{ id: '1' }], text: 'olá' });
  });
});
