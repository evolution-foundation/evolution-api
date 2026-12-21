import { DisconnectReason } from 'baileys';

// 440: another client took over the session, reconnecting would only fight it.
const NO_RECONNECT = new Set<number>([
  DisconnectReason.loggedOut,
  DisconnectReason.connectionReplaced,
  DisconnectReason.forbidden,
  402,
  406,
]);

const FIRST_DELAY_MS = 3_000;
const MAX_DELAY_MS = 60_000;

/**
 * Delay before reconnecting after a close, or `false` to stay closed. `attempt` counts the
 * reconnects since the connection last opened, starting at 1. A `loggedOut` right after a
 * `restartRequired` (515) stream error is part of the restart and reconnects. Before pairing,
 * 408 means the QR codes ran out, so the instance stays closed.
 */
export function reconnectDelayMs(
  statusCode: number | undefined,
  attempt: number,
  afterRestartRequired: boolean,
  isLoggedIn: boolean,
): number | false {
  const restartLogout = statusCode === DisconnectReason.loggedOut && afterRestartRequired;
  if (NO_RECONNECT.has(statusCode) && !restartLogout) {
    return false;
  }
  if (statusCode === DisconnectReason.timedOut && !isLoggedIn) {
    return false;
  }

  return Math.min(FIRST_DELAY_MS * 2 ** Math.max(attempt - 1, 0), MAX_DELAY_MS);
}

/** Stream errors that WhatsApp Web treats as a logout: code 516 or a `<conflict>` other than `replaced`. */
export function isLogoutStreamError(node: { attrs?: { code?: string | number }; content?: unknown }): boolean {
  if (String(node?.attrs?.code) === '516') {
    return true;
  }

  const children = Array.isArray(node?.content) ? node.content : [];
  return children.some((child) => child?.tag === 'conflict' && child?.attrs?.type !== 'replaced');
}

export type ReconnectLimits = {
  /** Reconnects allowed since the connection last opened; 0 means no limit. */
  MAX_ATTEMPTS: number;
  /** Drops within CIRCUIT_WINDOW_MS that stop automatic reconnects; 0 turns the circuit off. */
  CIRCUIT_MAX_DROPS: number;
  CIRCUIT_WINDOW_MS: number;
  /** A connection open at least this long forgets the earlier drops. */
  STABLE_MS: number;
};

export class ReconnectCircuit {
  private drops: number[] = [];
  private openedAt?: number;

  constructor(
    private readonly limits: ReconnectLimits,
    private readonly now: () => number = Date.now,
  ) {}

  opened() {
    this.openedAt = this.now();
  }

  /** Records a drop and tells whether to reconnect; `attempt` counts from 1 since the last open. */
  allow(attempt: number): 'retry' | 'attemptLimit' | 'circuitOpen' {
    const now = this.now();
    if (this.openedAt !== undefined && now - this.openedAt >= this.limits.STABLE_MS) {
      this.drops = [];
    }
    this.openedAt = undefined;

    if (this.limits.CIRCUIT_MAX_DROPS > 0) {
      this.drops = this.drops.filter((drop) => now - drop < this.limits.CIRCUIT_WINDOW_MS);
      this.drops.push(now);
      if (this.drops.length >= this.limits.CIRCUIT_MAX_DROPS) return 'circuitOpen';
    }

    if (this.limits.MAX_ATTEMPTS > 0 && attempt > this.limits.MAX_ATTEMPTS) return 'attemptLimit';

    return 'retry';
  }
}

export type ReconnectFailureDecision =
  | { action: 'retry'; delayMs: number }
  | { action: 'stop'; reason: 'attemptLimit' | 'circuitOpen' };

/**
 * What to do when a reconnect attempt itself throws (for example `connectToWhatsapp` failing because the
 * database or Redis was briefly unreachable while the auth state was loaded). No socket exists at that point and no
 * further `close` event will arrive, so without another attempt the instance stays dead while still reporting `open`.
 * `attempt` counts the reconnects since the connection last opened, starting at 1.
 */
export function decideReconnectAfterFailure(circuit: ReconnectCircuit, attempt: number): ReconnectFailureDecision {
  const verdict = circuit.allow(attempt);
  if (verdict !== 'retry') {
    return { action: 'stop', reason: verdict };
  }

  return { action: 'retry', delayMs: Math.min(FIRST_DELAY_MS * 2 ** Math.max(attempt - 1, 0), MAX_DELAY_MS) };
}
