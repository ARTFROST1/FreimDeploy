/**
 * Runs `fn` over `items` with at most `limit` in flight — bounded concurrency
 * for fan-outs to GitHub / the client's site. Жил приватно в
 * entries-service.ts (и в почти той же форме в site-pages-service.ts);
 * вынесен в lib, когда батч-роут `GET /api/content` (CMS-F5) стал третьим
 * потребителем.
 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length) as R[];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}
