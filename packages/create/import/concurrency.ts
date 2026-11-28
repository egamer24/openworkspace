/**
 * Runs `task` for each item with at most `limit` running at once, taking
 * items in order as tasks finish. The first task that fails stops taking
 * new items; the ones already running finish, the source is closed (an
 * async generator's `finally` runs) and that first failure is thrown.
 */
export async function forEachConcurrent<Item>(
  items: AsyncIterable<Item> | Iterable<Item>,
  limit: number,
  task: (item: Item, index: number) => Promise<void>,
  exclusive?: (item: Item) => boolean
) {
  const active = new Set<Promise<void>>();
  let failure: { cause: unknown } | undefined;

  const rememberFailure = (cause: unknown) => {
    failure ??= { cause };
  };

  let index = 0;

  try {
    for await (const item of items) {
      // An ordered restore line needs the preceding messages and draft owners.
      const alone = exclusive?.(item);

      if (alone) await Promise.all(active);

      if (failure) break;

      const running = task(item, index++)
        .catch(rememberFailure)
        .finally(() => {
          active.delete(running);
        });

      active.add(running);

      if (alone) await running;
      else if (active.size >= Math.max(1, limit)) await Promise.race(active);

      if (failure) break;
    }
  } finally {
    await Promise.all(active);
  }

  if (failure) throw failure.cause;
}
