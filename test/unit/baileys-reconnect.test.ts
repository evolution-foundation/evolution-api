import { describe, expect, it } from 'vitest';

import { isLogoutStreamError, reconnectDelayMs } from '@api/integrations/channel/whatsapp/baileys-reconnect';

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
