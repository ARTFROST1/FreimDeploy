/**
 * Deploy-console line grouping (Task 5, ui-redesign wave, spec §3.3): splits
 * a flat `LogLine[]` stream into one section per `service` plus a default
 * section for untagged (project-level) lines, so `deploy-console.tsx` can
 * render one card per service instead of one endlessly growing flat log.
 *
 * Kept out of `deploy-log.tsx` (a .tsx component) on purpose — the
 * `LogLine` shape is mirrored below as `DeployLogGroupLine` instead of
 * imported, so this stays a plain .ts module the CI frontend-test guard can
 * import without pulling in react (docs/map/testing.md).
 */

/** Structurally identical to `LogLine` (`ui/src/components/deploy-log.tsx`) —
 * duplicated, not imported, so this module never imports a .tsx file. */
export interface DeployLogGroupLine {
  message: string;
  timestamp: string;
  type?: 'log' | 'error' | 'info';
  service?: string;
}

export interface DeployLogGroup<T extends DeployLogGroupLine = DeployLogGroupLine> {
  /** The `service` tag every line in this group shares; `undefined` for the
   * default (project-level / untagged) group. */
  service: string | undefined;
  /** Display name: `service` as-is, or the configured default label. */
  label: string;
  /** Lines kept for display, oldest-first, capped to `cap` (see below). */
  lines: T[];
  /** True when ANY line originally in this group (before capping) is
   * `type: 'error'` — a truncated-away error still marks the group. */
  hasError: boolean;
  /** How many of the oldest lines were dropped from the head to respect the
   * cap; 0 when the group never exceeded it. */
  truncatedCount: number;
  /** `lastTimestamp - firstTimestamp` across the FULL (pre-cap) group, in
   * ms; `null` when fewer than two lines have a parseable `timestamp`, and
   * also when the span comes out at exactly zero — see `groupDuration`. */
  durationMs: number | null;
}

export interface GroupDeployLogLinesOptions {
  /** Label for the group of lines with no `service` tag. Default: 'Деплой'. */
  defaultLabel?: string;
  /** Max lines retained per group; oldest lines are dropped once exceeded.
   * Default: 5000 (spec §3.3 — no virtualization, just a client-side cap). */
  cap?: number;
}

const DEFAULT_CAP = 5000;
const DEFAULT_LABEL = 'Деплой';

function groupDuration(lines: readonly DeployLogGroupLine[]): number | null {
  if (lines.length < 2) return null;
  const firstLine = lines[0];
  const lastLine = lines[lines.length - 1];
  if (!firstLine || !lastLine) return null;
  const first = new Date(firstLine.timestamp).getTime();
  const last = new Date(lastLine.timestamp).getTime();
  if (Number.isNaN(first) || Number.isNaN(last)) return null;
  const span = last - first;
  // UI-F3. A zero span is not a measurement — it is the signature of lines
  // that never carried a real per-line time. The pipeline persists the log
  // MESSAGES only (deploy-logs.ts), so `parseHistoricalLogs` stamps every
  // replayed line with one `new Date()`; the moment a live deploy ends the
  // console falls back to that parse, and every card that had just shown
  // "6s" started claiming "0ms" under a deploy the header called 25s.
  // A live group whose first and last event really do land in the same
  // millisecond has nothing worth printing either, so one rule covers both:
  // no span, no number. `null` is what the card already hides on.
  if (span <= 0) return null;
  return span;
}

/**
 * Group a flat, chronologically-ordered `LogLine[]`-shaped stream by
 * `service`. Groups are returned in order of first appearance of their
 * `service` value in `lines` (the default/untagged group included) — line
 * order WITHIN each group is preserved exactly as given.
 */
export function groupDeployLogLines<T extends DeployLogGroupLine>(
  lines: readonly T[],
  options?: GroupDeployLogLinesOptions,
): DeployLogGroup<T>[] {
  const cap = options?.cap ?? DEFAULT_CAP;
  const defaultLabel = options?.defaultLabel ?? DEFAULT_LABEL;

  const order: (string | undefined)[] = [];
  const byKey = new Map<string | undefined, T[]>();

  for (const l of lines) {
    const key = l.service;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = [];
      byKey.set(key, bucket);
      order.push(key);
    }
    bucket.push(l);
  }

  return order.map((key) => {
    const all = byKey.get(key)!;
    const truncatedCount = Math.max(0, all.length - cap);
    const kept = truncatedCount > 0 ? all.slice(truncatedCount) : all;
    return {
      service: key,
      label: key ?? defaultLabel,
      lines: kept,
      hasError: all.some((l) => l.type === 'error'),
      truncatedCount,
      durationMs: groupDuration(all),
    };
  });
}
