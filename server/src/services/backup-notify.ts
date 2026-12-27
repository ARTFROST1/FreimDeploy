import type { BackupAlert } from './backup-health.js';

/**
 * Stage 6, task 3 (docs/superpowers/plans/2026-08-15-backups-stage6-verification.md):
 * outbound-only notification transport for the backup subsystem. Two
 * independent one-way calls, both best-effort:
 *
 *   - `pingDeadman`: "I am alive" — GET/POST to an external healthchecks.io-
 *     style URL after a healthy cycle. The watchdog itself lives OUTSIDE this
 *     host (spec §12.3, §2 principle 3) and notices SILENCE on its own if the
 *     ping stops arriving — this function's only job is to send it when
 *     things are fine, never to detect or alert on failure itself.
 *   - `sendAlertWebhook`: "here is what's wrong" — POSTs the current
 *     `BackupAlert[]` (backup-health.ts) to a configured webhook (generic or
 *     Telegram-compatible endpoint), deduplicated so an unchanged alert set
 *     is not re-sent every tick.
 *
 * Both share the same non-fatal contract as `runPrune`/`runDrill`: a network
 * failure here is logged and swallowed, never thrown — the scheduler tick
 * that calls these must survive a dead or slow third-party endpoint exactly
 * as it survives a dead or slow restic call.
 */

const DEFAULT_TIMEOUT_MS = 10_000;

/** `settings` keys for the two secret URLs — stored via `setEncryptedSetting`
 *  (like `backup_passphrase`), never in plaintext, since both commonly embed
 *  a bearer token in their path or query (healthchecks.io's `/ping/<uuid>`,
 *  a Telegram/Slack webhook's `/bot<token>/...`). One exported constant per
 *  key so the route that writes it and the scheduler that reads it can't
 *  drift onto two different strings — same pattern as
 *  `BACKUP_HEALTH_TOKEN_SETTING_KEY` in backup-health.ts. */
export const DEADMAN_URL_SETTING_KEY = 'backup_deadman_url';
export const ALERT_WEBHOOK_URL_SETTING_KEY = 'backup_alert_webhook_url';

/**
 * Narrower than `typeof fetch` (global `fetch` also accepts a `Request`
 * object as its first argument) — both callers below only ever pass a plain
 * `string` URL, and the narrower shape is what a test's mock naturally
 * types as. The real global `fetch` satisfies this type by contravariance
 * (it accepts a strictly WIDER first-argument type), so no adapter is needed
 * to use it as the default.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface NotifyDeps {
  /** Injectable for tests — defaults to the global `fetch`. Tests must NEVER
   *  hit the real network (Global Constraints); production leaves this unset. */
  fetchImpl?: FetchLike;
  /** Injectable for tests; defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Reduces a URL to its origin, replacing everything after it with `***`.
 * Both the deadman URL and the webhook URL commonly carry a bearer token in
 * their PATH or QUERY (not a header), so the ordinary `redactSecrets`/
 * `redactValues` helpers (lib/executor/spawn.ts — built for command lines and
 * process output) do not catch this shape; this is the URL-specific
 * equivalent, used everywhere either URL might reach a log line.
 */
export function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/***`;
  } catch {
    return '***';
  }
}

/**
 * A stable, order-independent signature of an alert set — the whole basis
 * for `sendAlertWebhook`'s dedup: two calls with the same alerts (regardless
 * of the order `evaluateBackupHealth` happened to emit them in) must compare
 * equal. Sorting by `kind` then `serverId` before stringifying gives that
 * for free without a bespoke deep-equality check.
 */
export function alertSignature(alerts: BackupAlert[]): string {
  // Подпись — ИДЕНТИЧНОСТЬ инцидентов, не их полное содержимое (аудит слоёв
  // 2026-08-17): раньше стрингифицировался алерт целиком, включая hoursSince/
  // ratio, которые растут каждый тик, — сигнатуры никогда не совпадали, и
  // дедуп не подавлял НИЧЕГО: вебхук стрелял бы каждый час всё тем же
  // инцидентом. Тот же инцидент = тот же вид + тот же сервер + тот же слой;
  // «не приходил 27 ч» и «не приходил 28 ч» — не два разных события.
  const identities = alerts.map((a) => `${a.kind}\u0000${a.serverId}\u0000${a.instance}`).sort();
  return JSON.stringify(identities);
}

/**
 * GET the configured deadman URL. Returns `true` only on a 2xx response;
 * every other outcome (non-2xx, timeout, DNS failure, connection refused)
 * returns `false` and logs a MASKED warning — never throws. Called only
 * after a healthy cycle (backup-scheduler.ts's health tick): the entire
 * point of a deadman switch is that NOT calling this on failure is the
 * alert, so this function itself carries no failure-path alerting logic of
 * its own.
 */
export async function pingDeadman(url: string, deps: NotifyDeps = {}): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.warn(`[backup-notify] deadman ping to ${maskUrl(url)} returned HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      `[backup-notify] deadman ping to ${maskUrl(url)} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** Caller-owned dedup state: "the signature of the alert set we last
 *  successfully sent". A plain mutable object (not a class) so the scheduler
 *  can hold one instance for the process lifetime and reset it to
 *  `{ lastSentSignature: null }` on `stopHealthScheduler` between test runs. */
export interface AlertDedupState {
  lastSentSignature: string | null;
}

/**
 * POSTs the current alert set as JSON to `url`. Returns `false` (never
 * throws) on a non-2xx response, a network failure, OR when `deps.dedupState`
 * says this exact alert set (by `alertSignature`) was already the last one
 * sent — the "simple last-sent state" dedup the plan calls for, so a webhook
 * consumer (Telegram, generic HTTP sink) is not paged again every tick for a
 * condition it already knows about. `dedupState` is optional: omitting it
 * (e.g. a one-off manual send) always sends.
 */
export async function sendAlertWebhook(
  url: string,
  alerts: BackupAlert[],
  deps: NotifyDeps & { dedupState?: AlertDedupState } = {},
): Promise<boolean> {
  const signature = alertSignature(alerts);
  if (deps.dedupState && deps.dedupState.lastSentSignature === signature) {
    return false; // identical to what was already sent — suppressed, not an error
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alerts, generatedAt: new Date().toISOString() }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.error(`[backup-notify] alert webhook ${maskUrl(url)} returned HTTP ${res.status}`);
      return false;
    }
    if (deps.dedupState) deps.dedupState.lastSentSignature = signature;
    return true;
  } catch (err) {
    console.error(
      `[backup-notify] alert webhook ${maskUrl(url)} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}
