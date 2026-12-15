/**
 * Runs tasks one at a time per key and in parallel across keys.
 *
 * WhatsApp ingest uses it per chat: the messages.upsert loop only admits each
 * message to the durable inbound ledger, then queues the rest of that message's
 * work (Chatwoot delivery, native row, media, contact) here. A slow document in
 * one chat no longer delays every other chat of the same batch, while messages of
 * one chat keep their arrival order.
 *
 * A task that never settles must not hold its key forever (task 67: one hung
 * media delivery held a group's lane for a day, so no later message of that
 * group got its native row). With `timeoutMs` the lane moves on after that long;
 * the late task keeps running in the background and is told so through
 * `lane.timedOut`, so it can re-check its writes.
 */
export interface LaneTask {
  /** Marks what the task is doing now; reported on timeout and by `stalled()`. */
  stage(name: string): void;
  /** True once the lane gave up waiting for this task. */
  readonly timedOut: boolean;
}

export interface LaneTimeout {
  key: string;
  stage: string;
  elapsedMs: number;
}

export interface LaneStall {
  key: string;
  stage: string;
  ageMs: number;
  queued: number;
}

export interface KeyedSerialRunnerOptions {
  onError?: (key: string, error: unknown) => void;
  /** Per-task limit; 0 or less waits forever (the old behaviour). */
  timeoutMs?: number;
  onTimeout?: (timeout: LaneTimeout) => void;
  /** A timed-out task settled after all (ok or failed). */
  onLateSettle?: (late: LaneTimeout & { failed: boolean }) => void;
}

interface Running {
  startedAt: number;
  stage: string;
}

export class KeyedSerialRunner {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<void>>();
  private readonly running = new Map<string, Running>();
  private readonly queued = new Map<string, number>();
  private readonly options: KeyedSerialRunnerOptions;

  constructor(options: KeyedSerialRunnerOptions | ((key: string, error: unknown) => void) = {}) {
    this.options = typeof options === 'function' ? { onError: options } : options;
  }

  run(key: string, task: (lane: LaneTask) => Promise<void>): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    this.queued.set(key, (this.queued.get(key) ?? 0) + 1);
    const next = previous.then(() => this.execute(key, task)).catch((error) => this.options.onError?.(key, error));
    this.tails.set(key, next);
    this.pending.add(next);
    void next.finally(() => {
      this.pending.delete(next);
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
    return next;
  }

  private execute(key: string, task: (lane: LaneTask) => Promise<void>): Promise<void> {
    const left = (this.queued.get(key) ?? 1) - 1;
    if (left > 0) this.queued.set(key, left);
    else this.queued.delete(key);
    const state: Running = { startedAt: Date.now(), stage: 'start' };
    this.running.set(key, state);
    let timedOut = false;
    const lane: LaneTask = {
      stage: (name) => {
        state.stage = name;
      },
      get timedOut() {
        return timedOut;
      },
    };
    const work = Promise.resolve().then(() => task(lane));
    const timeoutMs = this.options.timeoutMs ?? 0;
    const finish = () => {
      if (this.running.get(key) === state) this.running.delete(key);
    };
    if (!(timeoutMs > 0)) return work.finally(finish);

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        finish();
        const info = { key, stage: state.stage, elapsedMs: Date.now() - state.startedAt };
        try {
          this.options.onTimeout?.(info);
        } catch {
          // Reporting must never hold the lane.
        }
        void work.then(
          () => this.options.onLateSettle?.({ ...info, elapsedMs: Date.now() - state.startedAt, failed: false }),
          (error) => {
            this.options.onLateSettle?.({ ...info, elapsedMs: Date.now() - state.startedAt, failed: true });
            this.options.onError?.(key, error);
          },
        );
        resolve();
      }, timeoutMs);
      timer.unref?.();
      work.then(
        () => {
          if (timedOut) return;
          clearTimeout(timer);
          finish();
          resolve();
        },
        (error) => {
          if (timedOut) return;
          clearTimeout(timer);
          finish();
          reject(error);
        },
      );
    });
  }

  get size(): number {
    return this.pending.size;
  }

  /** Lanes whose current task has run for at least `minAgeMs`, oldest first. */
  stalled(minAgeMs: number, now = Date.now()): LaneStall[] {
    const stalls: LaneStall[] = [];
    for (const [key, state] of this.running) {
      const ageMs = now - state.startedAt;
      if (ageMs >= minAgeMs) stalls.push({ key, stage: state.stage, ageMs, queued: this.queued.get(key) ?? 0 });
    }
    return stalls.sort((a, b) => b.ageMs - a.ageMs);
  }

  /** Waits for queued work, at most `timeoutMs`. Resolves true when everything finished. */
  async drain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.pending.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), left);
      });
      const result = await Promise.race([Promise.allSettled([...this.pending]).then(() => 'done' as const), timedOut]);
      clearTimeout(timer);
      if (result === 'timeout') return this.pending.size === 0;
    }
    return true;
  }
}

/**
 * Waits for `promise` at most `timeoutMs`. Resolves `{ settled: false }` on timeout
 * (the promise keeps running); a rejection is passed through.
 */
export async function waitAtMost<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  if (!(timeoutMs > 0)) return { settled: true, value: await promise };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ settled: false }>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.then((value) => ({ settled: true as const, value })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
