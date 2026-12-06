const DEFAULT_DELAY_MS = 3000;
export const MAX_RECONNECT_DELAY_MS = 2_147_483_647;

export const DEFAULT_RECONNECT_CONFIG = {
  MAX_DELAY_MS: 0,
  JITTER_PERCENT: 20,
  STABLE_MS: 120_000,
  MAX_ATTEMPTS: 0,
  CIRCUIT_MAX_DROPS: 0,
  CIRCUIT_WINDOW_MS: 1_800_000,
};

export type ReconnectConfig = typeof DEFAULT_RECONNECT_CONFIG;

type RetryDecision =
  | { kind: 'retry'; attempt: number; delayMs: number }
  | { kind: 'circuitOpen'; drops: number; newlyOpened: boolean }
  | { kind: 'attemptLimit'; attempts: number };

export class ReconnectPolicy {
  private attempts = 0;
  private drops: number[] = [];
  private circuitOpen = false;
  private openedAt?: number;

  constructor(
    private readonly config: ReconnectConfig = DEFAULT_RECONNECT_CONFIG,
    private readonly now = Date.now,
    private readonly random = Math.random,
  ) {}

  opened() {
    this.openedAt ??= this.now();
  }

  disconnected() {
    if (this.openedAt !== undefined && this.now() - this.openedAt >= this.config.STABLE_MS) {
      this.attempts = 0;
      this.drops = [];
      this.circuitOpen = false;
    }
    this.openedAt = undefined;
  }

  retry(): RetryDecision {
    const { CIRCUIT_MAX_DROPS, CIRCUIT_WINDOW_MS, MAX_ATTEMPTS, MAX_DELAY_MS, JITTER_PERCENT } = this.config;

    if (this.circuitOpen) {
      return { kind: 'circuitOpen', drops: this.drops.length, newlyOpened: false };
    }

    if (CIRCUIT_MAX_DROPS > 0) {
      const now = this.now();
      this.drops = this.drops.filter((drop) => now - drop < CIRCUIT_WINDOW_MS);
      this.drops.push(now);
      if (this.drops.length >= CIRCUIT_MAX_DROPS) {
        this.circuitOpen = true;
        return { kind: 'circuitOpen', drops: this.drops.length, newlyOpened: true };
      }
    }

    if (MAX_ATTEMPTS > 0 && this.attempts >= MAX_ATTEMPTS) {
      return { kind: 'attemptLimit', attempts: this.attempts };
    }

    const attempt = ++this.attempts;
    if (MAX_DELAY_MS === 0) {
      return { kind: 'retry', attempt, delayMs: DEFAULT_DELAY_MS };
    }

    const nominalDelay = DEFAULT_DELAY_MS * 2 ** (attempt - 1);
    const jitter = JITTER_PERCENT / 100;
    const minDelay = Math.min(MAX_DELAY_MS, nominalDelay * (1 - jitter));
    const maxDelay = Math.min(MAX_DELAY_MS, nominalDelay * (1 + jitter));
    const delayMs = Math.round(minDelay + (maxDelay - minDelay) * this.random());
    return { kind: 'retry', attempt, delayMs };
  }
}
