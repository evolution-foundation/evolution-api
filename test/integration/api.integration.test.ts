import { describe, expect, it, vi } from 'vitest';

import { API_URL, GLOBAL_API_KEY } from './env';

// Instance names persist in the database between runs, so every run gets its own.
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const nameA = `evolu8-a-${suffix}`;
const nameB = `evolu8-b-${suffix}`;

type Json = Record<string, any>;

async function call(path: string, init: { method?: string; key?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (init.key !== undefined) headers.apikey = init.key;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${API_URL}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let json: Json | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

describe('API integration (Baileys, no WhatsApp login)', () => {
  let tokenA: string;
  let tokenB: string;

  it('serves the welcome banner on GET /', async () => {
    const res = await call('/');
    expect(res.status).toBe(200);
    expect(res.json?.message).toContain('Welcome to the Evolution API');
  });

  it('denies instance creation without an apikey', async () => {
    const res = await call('/instance/create', { method: 'POST', body: { instanceName: nameA, integration: 'WHATSAPP-BAILEYS' } });
    expect(res.status).toBe(401);
  });

  it('denies instance creation with an unknown apikey', async () => {
    const res = await call('/instance/create', {
      method: 'POST',
      key: 'not-a-real-key',
      body: { instanceName: nameA, integration: 'WHATSAPP-BAILEYS' },
    });
    expect(res.status).toBe(401);
  });

  it('creates a Baileys instance with the global key and returns its token', async () => {
    const res = await call('/instance/create', {
      method: 'POST',
      key: GLOBAL_API_KEY,
      body: { instanceName: nameA, integration: 'WHATSAPP-BAILEYS' },
    });
    expect(res.status).toBe(201);
    expect(res.json?.instance).toEqual(expect.objectContaining({ instanceName: nameA, integration: 'WHATSAPP-BAILEYS' }));
    expect(typeof res.json?.hash).toBe('string');
    tokenA = res.json?.hash;
  });

  it('lists the created instance through fetchInstances with the global key', async () => {
    const res = await call(`/instance/fetchInstances?instanceName=${nameA}`, { key: GLOBAL_API_KEY });
    expect(res.status).toBe(200);
    expect(res.json).toHaveLength(1);
    expect(res.json?.[0]).toEqual(expect.objectContaining({ name: nameA, token: tokenA }));
  });

  it('reports the instance connection state with its own token', async () => {
    const res = await call(`/instance/connectionState/${nameA}`, { key: tokenA });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ instance: { instanceName: nameA, state: 'close' } });
  });

  it('creates a second instance and blocks its token on the first one', async () => {
    const created = await call('/instance/create', {
      method: 'POST',
      key: GLOBAL_API_KEY,
      body: { instanceName: nameB, integration: 'WHATSAPP-BAILEYS' },
    });
    expect(created.status).toBe(201);
    tokenB = created.json?.hash;

    const res = await call(`/instance/connectionState/${nameA}`, { key: tokenB });
    expect(res.status).toBe(401);
  });

  it('blocks a cross-instance delete', async () => {
    const res = await call(`/instance/delete/${nameA}`, { method: 'DELETE', key: tokenB });
    expect(res.status).toBe(401);
  });

  it('deletes an instance with its own token and removes it from the listing', async () => {
    const res = await call(`/instance/delete/${nameA}`, { method: 'DELETE', key: tokenA });
    expect(res.status).toBe(200);

    // The delete answers before the removal listener finishes (in-memory entry and rows), so the
    // listing settles on 404 "not found" a moment later.
    await vi.waitFor(
      async () => {
        const listed = await call(`/instance/fetchInstances?instanceName=${nameA}`, { key: GLOBAL_API_KEY });
        expect(listed.status).toBe(404);
      },
      { timeout: 15_000, interval: 250 },
    );
  });

  it('cleans up the second instance', async () => {
    const res = await call(`/instance/delete/${nameB}`, { method: 'DELETE', key: tokenB });
    expect(res.status).toBe(200);
  });
});
