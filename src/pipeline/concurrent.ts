/**
 * Runs `fn` over `items` with at most `n` in flight. An item whose keys overlap an item in flight waits until that one
 * finishes, so two jobs that touch the same record never run together; order is kept otherwise.
 */
export async function eachConcurrent<T>(items: T[], n: number, fn: (item: T) => Promise<void>, keys: (item: T) => string[] = () => []) {
  const queue = [...items];
  const busy = new Set<string>();
  let wake: () => void = () => {};
  let freed = new Promise<void>((r) => (wake = r));
  const worker = async () => {
    while (queue.length) {
      const i = queue.findIndex((it) => keys(it).every((k) => !busy.has(k)));
      if (i < 0) {
        await freed; // every waiting item overlaps one in flight
        continue;
      }
      const [item] = queue.splice(i, 1);
      const ks = keys(item);
      ks.forEach((k) => busy.add(k));
      try {
        await fn(item);
      } finally {
        ks.forEach((k) => busy.delete(k));
        const w = wake;
        freed = new Promise<void>((r) => (wake = r));
        w();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, n) }, worker));
}
