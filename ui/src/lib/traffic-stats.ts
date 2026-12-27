import type { TopPath, TrafficStats } from '@fd/shared';

/**
 * Pure aggregates for the «Трафик, N дней» card (task П5, ROADMAP §3.5).
 * `TrafficStats[]` comes straight off `GET /:id/traffic` — one row per UTC
 * day already aggregated server-side; everything here just reduces that
 * array for display, no fetching.
 */

/** One point per day, oldest first — feeds the sparkline. */
export function requestsSparkline(stats: TrafficStats[]): number[] {
  return stats.map((s) => s.requests);
}

export function totalRequests(stats: TrafficStats[]): number {
  return stats.reduce((sum, s) => sum + s.requests, 0);
}

export function totalBytes(stats: TrafficStats[]): number {
  return stats.reduce((sum, s) => sum + s.bytesOut, 0);
}

/**
 * Share of 4xx+5xx among all requests in the window, `null` when there is
 * nothing to divide by — mirrors `dashboard-stats.ts`'s `deploySuccessRate`
 * convention (a rate with no denominator is not zero, it is unknown).
 */
export function errorRate(stats: TrafficStats[]): number | null {
  const total = totalRequests(stats);
  if (total === 0) return null;
  const errors = stats.reduce((sum, s) => sum + s.status4xx + s.status5xx, 0);
  return errors / total;
}

/**
 * Top 5 paths across the whole window, merging each day's own top-5
 * (`topPathsJson` — server keeps only the top 5 per day, so a path popular
 * across many small days but absent from any single day's top 5 is not
 * recoverable here; acceptable for a summary card, not a full report).
 */
export function topPathsAcrossWindow(stats: TrafficStats[], limit = 5): TopPath[] {
  const counts = new Map<string, number>();
  for (const day of stats) {
    for (const { path, count } of day.topPaths) {
      counts.set(path, (counts.get(path) ?? 0) + count);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([path, count]) => ({ path, count }));
}

const UNITS = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];

/** Human-readable byte count, Russian units, one decimal above КБ. */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 Б';
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNITS.length - 1);
  const value = bytes / 1024 ** exponent;
  const formatted = exponent === 0 ? String(value) : value.toFixed(1);
  return `${formatted} ${UNITS[exponent]}`;
}
