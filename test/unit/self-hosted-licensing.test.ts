// Self-hosted build: proves the license gate is gone and nothing in the
// licensing module or route telemetry reaches an outside server.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@licensing/store', () => ({
  setDB: () => {},
  loadOrCreateInstanceID: async () => '11111111-2222-4333-8444-555555555555',
  loadRuntimeData: async () => null,
  saveRuntimeData: async () => {},
  removeRuntimeData: async () => {},
}));

import {
  activateWithCode,
  completeActivation,
  gateMiddleware,
  initializeRuntime,
  initRegistration,
  publicSnapshot,
  shutdown,
  startHeartbeat,
  validateContext,
} from '@licensing/runtime';
import { getUnsigned, postSigned, postUnsigned } from '@licensing/transport';

const SECRET = 'my-global-api-key-should-never-leave';
let outbound: string[] = [];

beforeEach(() => {
  outbound = [];
  const record = (name: string) => (...args: unknown[]) => {
    outbound.push(`${name} ${JSON.stringify(args[0] ?? '')}`);
    throw new Error(`blocked outbound call: ${name}`);
  };
  vi.spyOn(http, 'request').mockImplementation(record('http.request') as never);
  vi.spyOn(https, 'request').mockImplementation(record('https.request') as never);
  vi.spyOn(net, 'connect').mockImplementation(record('net.connect') as never);
  vi.spyOn(net, 'createConnection').mockImplementation(record('net.createConnection') as never);
  vi.spyOn(tls, 'connect').mockImplementation(record('tls.connect') as never);
  vi.spyOn(axios, 'post').mockImplementation(record('axios.post') as never);
  vi.spyOn(axios, 'get').mockImplementation(record('axios.get') as never);
  vi.spyOn(globalThis, 'fetch').mockImplementation(record('fetch') as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('self-hosted licensing runtime', () => {
  it('boots active without contacting anyone and drops the global API key', async () => {
    const rc = await initializeRuntime({ tier: 'evolution-api', version: '2.4.0', globalApiKey: SECRET });

    expect(rc.isActive()).toBe(true);
    expect(validateContext(rc)).toEqual([true, '']);
    expect(rc.globalApiKey).toBe('');
    expect(JSON.stringify(rc.snapshot())).not.toContain(SECRET);
    expect(publicSnapshot(rc).status).toBe('active');
    expect(outbound).toEqual([]);
  });

  it('lets business routes through the gate (no 503 LICENSE_REQUIRED)', async () => {
    const rc = await initializeRuntime({ globalApiKey: SECRET });
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };

    gateMiddleware(rc)({ path: '/instance/fetchInstances', headers: {} } as never, res as never, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('sends no heartbeat, no deactivation and no registration', async () => {
    vi.useFakeTimers();
    const rc = await initializeRuntime({ globalApiKey: SECRET });
    startHeartbeat(rc, new Date());
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000); // three hours
    vi.useRealTimers();

    await shutdown(rc);
    await expect(initRegistration(rc, 'http://localhost/cb')).rejects.toThrow(/disabled/);
    await expect(activateWithCode(rc, 'code')).rejects.toThrow(/disabled/);
    await expect(completeActivation(rc, 'key', 'tier', 1)).rejects.toThrow(/disabled/);

    expect(outbound).toEqual([]);
  });

  it('transport refuses every licensing call before opening a socket', async () => {
    await expect(postSigned('/v1/activate', { a: 1 }, SECRET)).rejects.toThrow(/disabled/);
    await expect(postUnsigned('/v1/register/auto', { email: 'x' })).rejects.toThrow(/disabled/);
    await expect(getUnsigned('/v1/register/status')).rejects.toThrow(/disabled/);
    expect(outbound).toEqual([]);
  });
});

describe('route telemetry', () => {
  it('is off unless TELEMETRY_ENABLED=true', async () => {
    delete process.env.TELEMETRY_ENABLED;
    vi.resetModules();
    const { configService } = await import('@config/env.config');
    expect(configService.get<{ ENABLED: boolean }>('TELEMETRY').ENABLED).toBe(false);

    const { sendTelemetry } = await import('@utils/sendTelemetry');
    await sendTelemetry('/chat/findMessages/Main%20Acc');
    expect(outbound).toEqual([]);
  });
});
