export async function limitConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
  onError: (error: unknown) => void,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await task(item);
      } catch (error) {
        onError(error);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency || items.length, items.length) }, worker));
}

export function bootConnectDelay(jitterMs: number, sample: number): number {
  // Node timers accept delays up to a signed 32-bit integer.
  const maxDelay = Math.min(jitterMs, 2_147_483_647);
  return Math.floor(sample * (maxDelay + 1));
}
