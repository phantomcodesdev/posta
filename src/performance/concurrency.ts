/**
 * Bounded concurrency & multi-user fairness utilities.
 * Prevents unlimited `Promise.all` fan-outs from exhausting Neon PostgreSQL pools,
 * Redis sockets, or CPU/memory under traffic spikes.
 */

export async function mapWithConcurrency<TInput, TResult>(
  items: readonly TInput[],
  concurrency: number,
  mapper: (item: TInput, index: number) => Promise<TResult>,
): Promise<TResult[]> {
  if (items.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results = new Array<TResult>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      const item = items[current];
      if (item !== undefined) {
        results[current] = await mapper(item, current);
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Round-robin interleaving by tenant key (e.g. `userId`).
 * Preserves relative FIFO order within each user while preventing a single user with
 * dozens of destinations from monopolizing a batch ahead of other users' pending work.
 */
export function interleaveByKey<T>(
  items: readonly T[],
  getKey: (item: T) => string | null | undefined,
): T[] {
  if (items.length <= 2) {
    return [...items];
  }

  const buckets = new Map<string, T[]>();
  const keyOrder: string[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === undefined) continue;
    const rawKey = getKey(item);
    const key = rawKey && rawKey.length > 0 ? rawKey : `__anon_${i}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
      keyOrder.push(key);
    }
    bucket.push(item);
  }

  if (keyOrder.length <= 1) {
    return [...items];
  }

  const interleaved: T[] = [];
  const cursors = new Map<string, number>();
  let remaining = items.length;

  while (remaining > 0) {
    for (const key of keyOrder) {
      const bucket = buckets.get(key);
      if (!bucket) continue;
      const cursor = cursors.get(key) ?? 0;
      if (cursor < bucket.length) {
        const entry = bucket[cursor];
        if (entry !== undefined) {
          interleaved.push(entry);
        }
        cursors.set(key, cursor + 1);
        remaining -= 1;
      }
    }
  }

  return interleaved;
}
