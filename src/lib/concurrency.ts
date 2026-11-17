export async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop?: () => boolean,
): Promise<void> {
  if (items.length === 0) return;

  const n = Math.min(concurrency, items.length);
  let cursor = 0;
  let firstErr: unknown = null;

  const runWorker = async (): Promise<void> => {
    while (true) {
      // Атомарно забираем следующий индекс из общего курсора.
      const idx = cursor++;
      if (idx >= items.length) return;
      if (shouldStop?.()) return;

      try {
        await worker(items[idx], idx);
      } catch (err) {
        // Падение одного воркера не должно ронять остальные до конца пула.
        if (firstErr === null) firstErr = err;
      }

      if (shouldStop?.()) return;
    }
  };

  await Promise.all(Array.from({ length: n }, runWorker));

  if (firstErr !== null) throw firstErr;
}

export function createMutex() {
  // Цепочка промисов: каждая новая критическия секция ждёт завершения предыдущей.
  let chain: Promise<void> = Promise.resolve();

  return {
    runExclusive<R>(fn: () => Promise<R>): Promise<R> {
      let resolve!: (value: R) => void;
      let reject!: (reason?: unknown) => void;
      const outer = new Promise<R>((res, rej) => {
        resolve = res;
        reject = rej;
      });

      const prev = chain;
      chain = prev.then(
        async () => {
          try {
            resolve(await fn());
          } catch (err) {
            reject(err);
          }
        },
        async () => {
          // Предыдущий сегмент упал — очередь не встаёт колом, продолжаем серию.
          try {
            resolve(await fn());
          } catch (err) {
            reject(err);
          }
        },
      );

      return outer;
    },
  };
}
