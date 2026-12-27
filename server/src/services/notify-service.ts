import type { DbClient } from '@fd/db';
import { BRAND_NAME, type SelfUpdateRun } from '@fd/shared';
import { getSetting, getDecryptedSetting } from './settings-service.js';
import { maskUrl } from './backup-notify.js';
import { redactSecretsInText } from '../lib/secret-patterns.js';

/**
 * Task П7 (2026-08-24): deploy notifications over Telegram + a generic
 * webhook. Same outbound-only, best-effort contract as
 * `backup-notify.ts` — a dead/slow third-party endpoint must never take the
 * deploy pipeline down with it, so every function here logs and swallows
 * rather than throws. `maskUrl` is reused from `backup-notify.ts` rather
 * than copied (both modules mask the same shape of secret: a bearer token
 * sitting in a URL's path/query, not a header).
 */

const DEFAULT_TIMEOUT_MS = 10_000;

/** A logged/sent error string past this length carries no extra signal and
 *  risks dragging a chunk of build log into a chat message. */
const MAX_ERROR_LEN = 500;

export const TELEGRAM_TOKEN_SETTING_KEY = 'notify_telegram_token';
export const TELEGRAM_CHAT_ID_SETTING_KEY = 'notify_telegram_chat_id';
export const WEBHOOK_URL_SETTING_KEY = 'notify_webhook_url';
export const NOTIFY_ON_SUCCESS_SETTING_KEY = 'notify_on_deploy_success';
export const NOTIFY_ON_FAILED_SETTING_KEY = 'notify_on_deploy_failed';

/** Narrower than `typeof fetch` — see backup-notify.ts's `FetchLike` for why
 *  this shape (not `Request`-accepting) is what both real `fetch` and a
 *  test's mock naturally satisfy. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface NotifyDeps {
  /** Injectable for tests — defaults to the global `fetch`. Tests must NEVER
   *  hit the real network (Global Constraints). */
  fetchImpl?: FetchLike;
  /** Injectable for tests; defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export type DeployNotifyStatus = 'success' | 'failed' | 'cancelled';

export interface DeployNotifyEvent {
  projectName: string;
  status: DeployNotifyStatus;
  durationMs: number;
  commitSha?: string;
  error?: string;
}

/** `notify_on_deploy_success` — default OFF: a green deploy is the expected
 *  outcome, and pinging Telegram on every routine push would train the owner
 *  to ignore the channel by the time it actually matters. */
export function isNotifyOnSuccessEnabled(db: DbClient): boolean {
  return getSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY) === 'true';
}

/** `notify_on_deploy_failed` — default ON: a failed deploy is exactly the
 *  silent-until-you-look event this feature exists to surface, so it opts
 *  every install in rather than requiring the owner to discover the toggle
 *  after the first outage they missed. Absent setting (never saved) reads as
 *  enabled, same convention as `backup-notify.ts`'s implicit defaults. */
export function isNotifyOnFailedEnabled(db: DbClient): boolean {
  const value = getSetting(db, NOTIFY_ON_FAILED_SETTING_KEY);
  return value === null ? true : value === 'true';
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Plain-text message body — deliberately no Telegram `parse_mode`. A project
 * name is owner-chosen but a deploy `error` can carry attacker-influenced
 * content (a build script's stderr, a framework's error output on a
 * malicious commit); rendering it as Markdown/HTML would let that content
 * re-interpret as formatting or links in the chat. Telegram's default (no
 * `parse_mode` field at all) treats the whole `text` as inert plain text, so
 * there is nothing to inject into.
 */
export function buildTelegramText(event: DeployNotifyEvent): string {
  const statusLabel =
    event.status === 'success' ? 'успешен' : event.status === 'failed' ? 'провален' : event.status;
  const lines = [
    `${BRAND_NAME}: деплой ${event.projectName} ${statusLabel}`,
    `Длительность: ${formatDuration(event.durationMs)}`,
  ];
  if (event.commitSha) lines.push(`Commit: ${event.commitSha.slice(0, 7)}`);
  if (event.status === 'failed' && event.error) {
    // Redact BEFORE truncating — a secret pattern that straddles the cutoff
    // must still be caught in full; truncating first could hand back half a
    // token unmasked.
    lines.push('', redactSecretsInText(event.error).slice(0, MAX_ERROR_LEN));
  }
  return lines.join('\n');
}

/**
 * POST the Telegram Bot API `sendMessage` call. Returns `false` (never
 * throws) on any non-2xx response, timeout, or network failure — the same
 * contract as `backup-notify.ts`'s `pingDeadman`/`sendAlertWebhook`.
 */
export async function sendTelegramMessage(
  token: string,
  chatId: string,
  text: string,
  deps: NotifyDeps = {},
): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // No `parse_mode` — see buildTelegramText's doc comment.
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      // The token lives in the URL path; mask it the same way backup-notify
      // masks the deadman/webhook URLs.
      console.error(
        `[notify-service] telegram sendMessage to ${maskUrl(url)} returned HTTP ${res.status}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      `[notify-service] telegram sendMessage to ${maskUrl(url)} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * Общий POST произвольного JSON-payload'а на вебхук — вынесен из
 * `sendDeployWebhook`, чтобы `sendPanelUpdateNotification` (обновление
 * панели — не деплой, форма payload'а другая) не дублировала таймаут,
 * маскировку URL в логе и контракт «никогда не бросает». `sendDeployWebhook`
 * ниже — тонкая обёртка над этой функцией с деплойным payload'ом.
 */
export async function postJsonWebhook(
  url: string,
  payload: unknown,
  deps: NotifyDeps = {},
): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.error(`[notify-service] webhook ${maskUrl(url)} returned HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      `[notify-service] webhook ${maskUrl(url)} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * POST the deploy event as JSON to a generic webhook. Same never-throws
 * contract as every other sender in this file — delegated to
 * `postJsonWebhook`.
 */
export async function sendDeployWebhook(
  url: string,
  event: DeployNotifyEvent,
  deps: NotifyDeps = {},
): Promise<boolean> {
  const payload: Record<string, unknown> = {
    event: 'deploy',
    project: event.projectName,
    status: event.status,
    durationMs: event.durationMs,
    commitSha: event.commitSha ?? null,
    timestamp: new Date().toISOString(),
  };
  if (event.status === 'failed' && event.error) {
    payload.error = redactSecretsInText(event.error).slice(0, MAX_ERROR_LEN);
  }
  return postJsonWebhook(url, payload, deps);
}

/**
 * The pipeline's one entry point (task П7). Reads the configured channels
 * and flags, decides whether THIS event is notify-worthy, and fires
 * whichever channels are configured. Never throws — a dead Telegram API or a
 * misconfigured webhook must never fail a deploy that otherwise succeeded
 * (or double-fail one that didn't).
 *
 * `cancelled` is NEVER sent, regardless of either flag: an owner-initiated
 * cancellation is a deliberate action, not an incident — there is nothing to
 * alert on, and `notify_on_deploy_failed` is about failures, not about
 * deploys that never got a chance to fail or succeed.
 */
export async function sendDeployNotification(
  db: DbClient,
  event: DeployNotifyEvent,
  deps: NotifyDeps = {},
): Promise<void> {
  if (event.status === 'cancelled') return;
  if (event.status === 'success' && !isNotifyOnSuccessEnabled(db)) return;
  if (event.status === 'failed' && !isNotifyOnFailedEnabled(db)) return;

  const token = getDecryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY);
  const chatId = getSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY);
  const webhookUrl = getDecryptedSetting(db, WEBHOOK_URL_SETTING_KEY);

  const sends: Promise<boolean>[] = [];
  if (token && chatId) {
    sends.push(sendTelegramMessage(token, chatId, buildTelegramText(event), deps));
  }
  if (webhookUrl) {
    sends.push(sendDeployWebhook(webhookUrl, event, deps));
  }
  // Both channels fire concurrently and independently — a dead webhook must
  // not delay or suppress the Telegram message, and vice versa. Each sender
  // already swallows its own errors, so nothing here can reject.
  await Promise.all(sends);
}

/**
 * Исход обновления панели (спека 2026-09-07-self-update-design.md §4.5).
 * Каналы те же, что у деплоев, флаги `notify_on_deploy_*` НЕ применяются:
 * обновление панели — не деплой, а «панель перезапустилась ночью» — ровно то
 * событие, о котором владелец хочет знать всегда.
 */
export function buildPanelUpdateText(run: SelfUpdateRun): string {
  const who =
    run.trigger === 'auto' ? 'автоматически' : `вручную${run.actor ? `, ${run.actor}` : ''}`;
  const pair = `${run.fromVersion} → ${run.toVersion}`;
  switch (run.result) {
    case 'success':
      return `✅ Панель ${BRAND_NAME} обновлена ${pair} (${who}).`;
    case 'failed':
      // `error` заполняется ТОЛЬКО когда не прошёл сам `systemctl start`
      // (`startSelfUpdate`): обновление не начиналось, откатывать было нечего —
      // обещать откат здесь значило бы соврать о том, чего не было. Журнала у
      // не стартовавшего юнита тоже нет, поэтому причина едет текстом.
      return run.error
        ? `❌ Обновление панели ${pair} НЕ удалось запустить (${who}) — панель осталась на ${run.fromVersion}. Причина: ${run.error}`
        : `❌ Обновление панели ${pair} НЕ удалось (${who}) — выполнен откат на ${run.fromVersion}. Журнал: Настройки → Платформа → Обновления.`;
    case 'noop':
      return `ℹ️ Обновление панели запущено (${who}), но ставить нечего — уже ${run.fromVersion}.`;
    default:
      return `Обновление панели ${pair} (${who}): ${run.result}.`;
  }
}

/**
 * Уведомление об исходе самообновления панели — задача 3 из
 * 2026-09-07-self-update-design.md. В отличие от `sendDeployNotification`
 * шлётся всегда, если канал настроен: `notify_on_deploy_success/failed`
 * относятся к деплоям клиентских сайтов, а не к обновлению самой панели.
 * Никогда не бросает — оба отправителя уже глотают свои ошибки.
 */
export async function sendPanelUpdateNotification(
  db: DbClient,
  run: SelfUpdateRun,
  deps: NotifyDeps = {},
): Promise<void> {
  const token = getDecryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY);
  const chatId = getSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY);
  const webhookUrl = getDecryptedSetting(db, WEBHOOK_URL_SETTING_KEY);

  const sends: Promise<boolean>[] = [];
  if (token && chatId) {
    sends.push(sendTelegramMessage(token, chatId, buildPanelUpdateText(run), deps));
  }
  if (webhookUrl) {
    sends.push(postJsonWebhook(webhookUrl, { type: 'panel_update', ...run }, deps));
  }
  await Promise.all(sends);
}
