/**
 * Task П7 — pure helpers for the "Уведомления" card on the platform settings
 * page (ui/src/pages/platform-settings.tsx). Kept out of the .tsx file so it
 * can be unit-tested without react/jsdom (CI frontend-test constraint —
 * see docs/map/testing.md).
 */

/** Must match settings-service.ts's MASKED_VALUE exactly — the server
 *  echoes this string for any encrypted/sensitive setting that is set. */
export const NOTIFY_SECRET_MASK = '••••••••';

export interface NotifyFormState {
  telegramToken: string;
  telegramChatId: string;
  webhookUrl: string;
  onSuccess: boolean;
  onFailed: boolean;
}

/**
 * Derives the editable form state from GET /api/settings. The two encrypted
 * fields come back either MASKED_VALUE (set) or '' (unset) — never the real
 * secret — so the form simply mirrors whatever the server sent, same as
 * platform-settings.tsx's existing maskPat display for github_pat.
 *
 * `notify_on_deploy_failed` defaults to ON (task brief: failed=1 out of the
 * box) — absent from a fresh install's settings, `!== 'false'` reads that as
 * enabled without the caller needing to know the server-side default
 * separately.
 */
export function notifyFormFromSettings(
  settings: Record<string, string | undefined>,
): NotifyFormState {
  return {
    telegramToken: settings.notify_telegram_token ?? '',
    telegramChatId: settings.notify_telegram_chat_id ?? '',
    webhookUrl: settings.notify_webhook_url ?? '',
    onSuccess: settings.notify_on_deploy_success === 'true',
    onFailed: settings.notify_on_deploy_failed !== 'false',
  };
}

/**
 * Builds the PUT /api/settings body from the current form.
 *
 * PUT /api/settings (unlike backups.ts's bespoke /alerts/config route) has
 * no server-side "the mask means unchanged" handling — every key present in
 * the body is saved literally, including an encrypted one. So this is where
 * that convention lives instead: a secret field still holding
 * NOTIFY_SECRET_MASK (the owner never touched it) is omitted from the
 * payload entirely, rather than round-tripping the placeholder string back
 * as if it were the real token/URL. The chat id and both flags are not
 * secret and are always sent as the form's current value.
 */
export function buildNotifySettingsPayload(form: NotifyFormState): Record<string, string> {
  const payload: Record<string, string> = {
    notify_telegram_chat_id: form.telegramChatId,
    notify_on_deploy_success: String(form.onSuccess),
    notify_on_deploy_failed: String(form.onFailed),
  };
  if (form.telegramToken !== NOTIFY_SECRET_MASK) {
    payload.notify_telegram_token = form.telegramToken;
  }
  if (form.webhookUrl !== NOTIFY_SECRET_MASK) {
    payload.notify_webhook_url = form.webhookUrl;
  }
  return payload;
}

export type NotifyTestTone = 'success' | 'warning' | 'error';

export interface NotifyTestSummary {
  tone: NotifyTestTone;
  text: string;
}

/**
 * Renders POST /api/settings/notify-test's `{telegram, webhook}` result
 * (each `null` when that channel isn't configured, else a real delivery
 * bool) into one line + a severity for the toast/banner.
 */
export function summarizeNotifyTest(result: {
  telegram: boolean | null;
  webhook: boolean | null;
}): NotifyTestSummary {
  const parts: string[] = [];
  if (result.telegram !== null) {
    parts.push(result.telegram ? 'Telegram ✓' : 'Telegram ✗ (не доставлено)');
  }
  if (result.webhook !== null) {
    parts.push(result.webhook ? 'Webhook ✓' : 'Webhook ✗ (не доставлено)');
  }

  if (parts.length === 0) {
    return { tone: 'warning', text: 'Ни один канал не настроен' };
  }

  const tone: NotifyTestTone =
    result.telegram === false || result.webhook === false ? 'error' : 'success';
  return { tone, text: `Тестовое сообщение: ${parts.join(', ')}` };
}
