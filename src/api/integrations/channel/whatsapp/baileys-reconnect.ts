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
