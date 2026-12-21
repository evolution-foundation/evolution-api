import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  decideReconnectAfterFailure,
  isLogoutStreamError,
  ReconnectCircuit,
  reconnectDelayMs,
} from '@api/integrations/channel/whatsapp/baileys-reconnect';
import { ConfigService } from '@config/env.config';

describe('reconnectDelayMs', () => {
  it('reconnects a paired session after a dropped connection (408), which Baileys 7.2 also reports for stream errors without a code', () => {
    expect(reconnectDelayMs(408, 1, false, true)).toBe(3_000);
  });

  it('stays closed on 408 before pairing, when the QR codes ran out', () => {
    expect(reconnectDelayMs(408, 1, false, false)).toBe(false);
  });

  it('backs off on consecutive attempts up to one minute', () => {
    expect([1, 2, 3, 4, 5, 6, 10].map((attempt) => reconnectDelayMs(428, attempt, false, true))).toEqual([
      3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000,
    ]);
  });

  it('reconnects after restartRequired (515) and server errors (500, 503), paired or not', () => {
    for (const isLoggedIn of [true, false]) {
      expect(reconnectDelayMs(515, 1, false, isLoggedIn)).toBe(3_000);
      expect(reconnectDelayMs(500, 1, false, isLoggedIn)).toBe(3_000);
      expect(reconnectDelayMs(503, 1, false, isLoggedIn)).toBe(3_000);
    }
  });

  it('stays closed when another client took over the session (440)', () => {
    expect(reconnectDelayMs(440, 1, false, true)).toBe(false);
    expect(reconnectDelayMs(440, 1, true, true)).toBe(false);
  });

  it('stays closed after a logout (401) unless it follows a 515 restart', () => {
    expect(reconnectDelayMs(401, 1, false, true)).toBe(false);
    expect(reconnectDelayMs(401, 1, true, true)).toBe(3_000);
  });

  it('stays closed on forbidden (403) and the 402/406 codes', () => {
    expect(reconnectDelayMs(403, 1, true, true)).toBe(false);
    expect(reconnectDelayMs(402, 1, false, true)).toBe(false);
    expect(reconnectDelayMs(406, 1, false, true)).toBe(false);
  });
});

describe('isLogoutStreamError', () => {
  it('flags code 516 and conflicts other than replaced', () => {
    expect(isLogoutStreamError({ attrs: { code: '516' } })).toBe(true);
    expect(isLogoutStreamError({ attrs: {}, content: [{ tag: 'conflict', attrs: { type: 'device_removed' } }] })).toBe(
      true,
    );
  });

  it('does not flag restarts, replaced sessions or stream errors without a code', () => {
    expect(isLogoutStreamError({ attrs: { code: '515' } })).toBe(false);
    expect(isLogoutStreamError({ attrs: {}, content: [{ tag: 'conflict', attrs: { type: 'replaced' } }] })).toBe(false);
    expect(isLogoutStreamError({ attrs: {}, content: [{ tag: 'ack', attrs: {} }] })).toBe(false);
  });
});

describe('ReconnectCircuit', () => {
  const limits = { MAX_ATTEMPTS: 0, CIRCUIT_MAX_DROPS: 0, CIRCUIT_WINDOW_MS: 1_800_000, STABLE_MS: 120_000 };
  const clock = () => {
    let time = 0;
    return { now: () => time, advance: (ms: number) => (time += ms) };
  };

  it('never stops reconnecting with the defaults', () => {
    const circuit = new ReconnectCircuit(limits);
    expect(Array.from({ length: 100 }, (_, i) => circuit.allow(i + 1)).every((decision) => decision === 'retry')).toBe(
      true,
    );
  });

  it('stops after the configured number of attempts since the last open', () => {
    const circuit = new ReconnectCircuit({ ...limits, MAX_ATTEMPTS: 2 });
    expect([1, 2, 3].map((attempt) => circuit.allow(attempt))).toEqual(['retry', 'retry', 'attemptLimit']);
  });

  it('opens after too many drops in the window and closes once they age out', () => {
    const time = clock();
    const circuit = new ReconnectCircuit({ ...limits, CIRCUIT_MAX_DROPS: 3, CIRCUIT_WINDOW_MS: 60_000 }, time.now);

    expect([circuit.allow(1), circuit.allow(1), circuit.allow(1)]).toEqual(['retry', 'retry', 'circuitOpen']);
    time.advance(60_000);
    expect(circuit.allow(1)).toBe('retry');
  });

  it('forgets the drops after a connection that stayed open long enough', () => {
    const time = clock();
    const circuit = new ReconnectCircuit({ ...limits, CIRCUIT_MAX_DROPS: 2, STABLE_MS: 1_000 }, time.now);

    expect(circuit.allow(1)).toBe('retry');
    circuit.opened();
    time.advance(999);
    expect(circuit.allow(1)).toBe('circuitOpen');

    const stable = new ReconnectCircuit({ ...limits, CIRCUIT_MAX_DROPS: 2, STABLE_MS: 1_000 }, time.now);
    expect(stable.allow(1)).toBe('retry');
    stable.opened();
    time.advance(1_000);
    expect(stable.allow(1)).toBe('retry');
  });
});

describe('decideReconnectAfterFailure', () => {
  const limits = { MAX_ATTEMPTS: 0, CIRCUIT_MAX_DROPS: 0, CIRCUIT_WINDOW_MS: 1_800_000, STABLE_MS: 120_000 };

  it('retries a failed reconnect with the same backoff, up to one minute', () => {
    const circuit = new ReconnectCircuit(limits);
    expect(
      [1, 2, 3, 6, 10].map((attempt) => decideReconnectAfterFailure(circuit, attempt)),
    ).toEqual([3_000, 6_000, 12_000, 60_000, 60_000].map((delayMs) => ({ action: 'retry', delayMs })));
  });

  it('stops at the configured attempt limit so clients can see the instance is closed', () => {
    const circuit = new ReconnectCircuit({ ...limits, MAX_ATTEMPTS: 2 });
    expect(decideReconnectAfterFailure(circuit, 2)).toEqual({ action: 'retry', delayMs: 6_000 });
    expect(decideReconnectAfterFailure(circuit, 3)).toEqual({ action: 'stop', reason: 'attemptLimit' });
  });

  it('stops when the circuit opens', () => {
    const circuit = new ReconnectCircuit({ ...limits, CIRCUIT_MAX_DROPS: 2 });
    expect(decideReconnectAfterFailure(circuit, 1).action).toBe('retry');
    expect(decideReconnectAfterFailure(circuit, 2)).toEqual({ action: 'stop', reason: 'circuitOpen' });
  });
});

describe('CONFIG_RECONNECT_* settings', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('keep reconnecting without limits unless configured', () => {
    for (const name of ['MAX_ATTEMPTS', 'CIRCUIT_MAX_DROPS', 'CIRCUIT_WINDOW_MS', 'STABLE_MS']) {
      vi.stubEnv(`CONFIG_RECONNECT_${name}`, '');
    }
    expect(new ConfigService().get('BAILEYS').RECONNECT).toEqual({
      MAX_ATTEMPTS: 0,
      CIRCUIT_MAX_DROPS: 0,
      CIRCUIT_WINDOW_MS: 1_800_000,
      STABLE_MS: 120_000,
    });
  });

  it('read the configured limits and ignore invalid ones', () => {
    vi.stubEnv('CONFIG_RECONNECT_MAX_ATTEMPTS', '20');
    vi.stubEnv('CONFIG_RECONNECT_CIRCUIT_MAX_DROPS', '5');
    vi.stubEnv('CONFIG_RECONNECT_CIRCUIT_WINDOW_MS', '-1');
    vi.stubEnv('CONFIG_RECONNECT_STABLE_MS', 'abc');
    expect(new ConfigService().get('BAILEYS').RECONNECT).toEqual({
      MAX_ATTEMPTS: 20,
      CIRCUIT_MAX_DROPS: 5,
      CIRCUIT_WINDOW_MS: 1_800_000,
      STABLE_MS: 120_000,
    });
  });
});
