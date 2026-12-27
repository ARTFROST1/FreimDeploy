import { api } from './client';
import type { DomainMoveReport } from '../lib/domain-move';
import type { GithubOnboardingState, GithubAppWebhookSync } from '@fd/shared';

interface PlatformSettings {
  github_pat?: string;
  platform_domain?: string;
  admin_domain?: string;
  setup_completed?: string;
  /** Состояние экрана первого запуска (спека 2026-09-06, §3) —
   * `'pending' | 'dismissed' | 'done'`; отсутствие ключа читается сервером
   * как `done` (обратная совместимость установок до этой волны). */
  github_onboarding?: GithubOnboardingState;
  // Task П7 — deploy notifications. Encrypted fields (token/webhook URL)
  // come back masked ('••••••••') when set, same convention as github_pat.
  notify_telegram_token?: string;
  notify_telegram_chat_id?: string;
  notify_webhook_url?: string;
  notify_on_deploy_success?: string;
  notify_on_deploy_failed?: string;
  /** Тумблер ночного самообновления (спека 2026-09-07, §5.1) — `'true'|'false'`. */
  self_update_auto_enabled?: string;
  [key: string]: string | undefined;
}

export function fetchSettings() {
  return api.get<PlatformSettings>('/api/settings');
}

export interface GithubTokenValidation {
  valid: boolean;
  expiresAt: string | null;
}

export interface UpdateSettingsResponse {
  updated: boolean;
  /** Present only when a NEW github_pat was saved (never when it was cleared). */
  githubToken?: GithubTokenValidation;
  /** Present only when github_pat was submitted empty, i.e. deliberately
   * removed (QA F-9) — a cleared field is not a rejected token. */
  githubPatCleared?: true;
  /**
   * Present only when platform_domain actually changed: куда переехала панель,
   * каким серверам не доехал конфиг Caddy и что стало с адресами сайтов у
   * клиентов CMS-портала. Разбирается в lib/domain-move.ts.
   */
  domainMove?: DomainMoveReport;
  /**
   * Present only when admin_domain alone actually changed: исход сверки
   * вебхука GitHub App с новым адресом панели (ROADMAP §8.0). При смене
   * домена платформы тот же исход едет внутри `domainMove`.
   */
  githubAppWebhook?: GithubAppWebhookSync;
}

export function updateSettings(data: Partial<PlatformSettings>) {
  return api.put<UpdateSettingsResponse>('/api/settings', data);
}

/**
 * The panel's combined GitHub access state (QA F-7). `configured` means "we can
 * talk to GitHub at all" — a PAT is stored OR the GitHub App is installed —
 * while `pat`/`app` say which credential is in play. `valid`/`expiresAt` are
 * PAT-only by nature: an App installation token is minted per call.
 */
export interface GithubStatus {
  configured: boolean;
  expiresAt: string | null;
  valid: boolean | null;
  pat: { configured: boolean };
  app: { configured: boolean; installed: boolean };
}

export function fetchGithubStatus() {
  return api.get<GithubStatus>('/api/settings/github-status');
}

/**
 * Decrypt the stored PAT on demand for the settings field's eye icon (QA F-8) —
 * `GET /api/settings` only ever hands out the mask `••••••••`, so there is no
 * real value to reveal client-side until this is called. Same shape and same
 * audited, one-secret-at-a-time contract as `revealEnvVar` in api/projects.ts.
 */
export function revealGithubPat() {
  return api.get<{ value: string }>('/api/settings/github-pat/reveal');
}

/** Remove the stored PAT entirely (QA F-9). The empty value is the signal —
 * see the `patSubmission` switch in server/src/routes/settings.ts. */
export function clearGithubPat() {
  return updateSettings({ github_pat: '' });
}

export function checkSetupStatus() {
  return api.get<{ completed: boolean }>('/api/settings/setup-status');
}

export interface DnsRecord {
  type: string;
  name: string;
  value: string;
  description: string;
}

export interface DnsRecordsResponse {
  domain: string;
  serverIp: string;
  isDirect: boolean;
  records: DnsRecord[];
}

export interface DnsVerifyResponse {
  domain: string;
  verified: boolean;
  actualIp?: string;
  serverIp: string;
}

export function fetchDnsRecords() {
  return api.get<DnsRecordsResponse>('/api/settings/dns-records');
}

export function verifyDns(domain?: string) {
  return api.post<DnsVerifyResponse>('/api/settings/dns-verify', { domain });
}

export interface AdminDomainSuggestion {
  suggestion: string | null;
  /** Domain the panel is served on right now (admin_domain, else the platform domain). */
  effective: string | null;
}

export function fetchAdminDomainSuggestion() {
  return api.get<AdminDomainSuggestion>('/api/settings/admin-domain-suggestion');
}

export interface IpWhitelist {
  list: string[];
  yourIp: string;
}

export function fetchIpWhitelist() {
  return api.get<IpWhitelist>('/api/settings/ip-whitelist');
}

export function saveIpWhitelist(list: string[]) {
  return api.put<IpWhitelist>('/api/settings/ip-whitelist', { list });
}

/**
 * Task П7 — probe whichever deploy notification channel(s) are currently
 * saved. `null` means that channel is not configured; `true`/`false` is a
 * real delivery result.
 */
export function testDeployNotify() {
  return api.post<{ telegram: boolean | null; webhook: boolean | null }>(
    '/api/settings/notify-test',
  );
}
