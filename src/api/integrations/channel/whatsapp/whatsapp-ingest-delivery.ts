import { waitAtMost } from '@utils/keyed-serial-runner';

export interface ChatwootDeliveryWaitHooks<T> {
  /** The delivery rejected (in time or late). */
  onFailure(error: unknown): void;
  /** The wait ran out; the caller goes on without Chatwoot ids. */
  onTimeout(): void;
  /** The delivery resolved after the wait ran out. */
  onLate(value: T): void;
}

/**
 * The chat lane waits for its Chatwoot delivery at most `waitMs` before it writes
 * the native row (task 67: a delivery that never settled held the lane, and every
 * later native row of the chat, for a day). Resolves the delivery's value, or null
 * when there is none, it failed, or it did not settle in time; a late value goes
 * to `onLate` so the caller can still record the Chatwoot ids.
 */
export async function waitForChatwootDelivery<T>(
  delivery: Promise<T> | null | undefined,
  waitMs: number,
  hooks: ChatwootDeliveryWaitHooks<T>,
): Promise<T | null> {
  if (!delivery) return null;
  let late = false;
  let resolved: { value: T } | null = null;
  const reportLate = (value: T) => {
    try {
      hooks.onLate(value);
    } catch {
      // A late patch must never surface as an unhandled rejection.
    }
  };
  const guarded = delivery.then(
    (value) => {
      resolved = { value };
      if (late) reportLate(value);
      return value;
    },
    (error) => {
      hooks.onFailure(error);
      return null;
    },
  );
  const result = await waitAtMost(guarded, waitMs);
  if (result.settled) return result.value ?? null;
  late = true;
  hooks.onTimeout();
  // Settled between the deadline and this line: still a late value.
  if (resolved) reportLate((resolved as { value: T }).value);
  return null;
}
