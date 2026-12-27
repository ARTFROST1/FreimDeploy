import { api } from './client';
import type { LoginInput, SetupInput, ChangePasswordInput, CurrentUser } from '@fd/shared';
import { solveChallenge } from '@/lib/pow';

export interface PowChallenge {
  challenge: string;
  difficulty: number;
  expiresAt: number;
  sig: string;
}

export interface PowSolution extends PowChallenge {
  solution: string;
}

/** Fetch a proof-of-work challenge. Unauthenticated — it precedes login. */
export function getChallenge() {
  return api.get<PowChallenge>('/api/auth/challenge');
}

/**
 * Fetch a challenge and solve it.
 *
 * Takes a few hundred milliseconds of CPU by design: it is what makes a
 * high-rate credential-stuffing run expensive instead of free. `onProgress`
 * exists so the button can say something honest while it works.
 */
export async function solvePow(onProgress?: (fraction: number) => void): Promise<PowSolution> {
  const challenge = await getChallenge();
  const solution = await solveChallenge(challenge.challenge, challenge.difficulty, { onProgress });
  return { ...challenge, solution };
}

export function login(data: LoginInput & { pow?: PowSolution }) {
  return api.post<{ authenticated: boolean; user: CurrentUser }>('/api/auth/login', data);
}

export function logout() {
  return api.post<{ loggedOut: boolean }>('/api/auth/logout');
}

/**
 * Who am I. Also refreshes the session's idle timer (the panel polls it), and
 * since task П4 carries the caller's role and permission list — the UI hides
 * exactly what the server would refuse, because both sides read
 * `permissionsForRole` from `@fd/shared`.
 */
export function checkAuth() {
  return api.get<{ authenticated: boolean; user: CurrentUser | null }>('/api/auth/check');
}

/**
 * Итог мастера настройки. Всё, что нужно финальному экрану (QA F-18): куда
 * панель переехала и поднялась ли она там на самом деле.
 */
export interface SetupResult {
  setup: boolean;
  /** Адрес панели — `frostdeploy.<апекс>`. Null, если введён IP, а не домен. */
  panelDomain: string | null;
  panelUrl: string | null;
  /** Адрес CMS-портала — `cms.<домен платформы>`. */
  portalDomain: string | null;
  /** Конфиг Caddy применён — панель уже отвечает на новом адресе. */
  caddyApplied: boolean;
  /** Применить не удалось; текст причины показываем как есть. */
  caddyError: string | null;
  /** Применять было нечего (нет локального сервера) — это НЕ успех. */
  caddySkipped: string | null;
}

export function setup(data: SetupInput) {
  return api.post<SetupResult>('/api/settings/setup', data);
}

export function changePassword(data: ChangePasswordInput) {
  return api.put<{ changed: boolean }>('/api/settings/password', data);
}

// ─── Second factor ───────────────────────────────────────────────────────────

export interface TotpStatus {
  enabled: boolean;
  /** A secret exists but enrolment was never confirmed with a live code. */
  pendingSetup: boolean;
  recoveryCodesRemaining: number;
}

export function getTotpStatus() {
  return api.get<TotpStatus>('/api/settings/totp');
}

/** Begin enrolment — returns the secret and the otpauth:// URI for the QR code. */
export function beginTotpSetup() {
  return api.post<{ secret: string; uri: string }>('/api/settings/totp/setup');
}

/** Confirm with a live code; returns the one-time recovery codes. */
export function enableTotp(code: string) {
  return api.post<{ enabled: boolean; recoveryCodes: string[] }>('/api/settings/totp/enable', {
    code,
  });
}

/** Disabling is a downgrade, so the password is required again. */
export function disableTotp(password: string) {
  return api.post<{ enabled: boolean }>('/api/settings/totp/disable', { password });
}

// ─── Client-certificate gate (mTLS) ──────────────────────────────────────────

export interface MtlsClient {
  name: string;
  notAfter: string | null;
  expiresInDays: number | null;
  expired: boolean;
  expiringSoon: boolean;
}

/**
 * Испытательное включение (F-10): гейт уже требует сертификат, но откатится
 * сам, если владелец не подтвердит доступ из соединения, прошедшего сквозь
 * этот самый гейт. Разбор — `server/src/services/mtls-service.ts`.
 */
export interface MtlsTrial {
  /** Дедлайн отката, epoch ms. */
  until: number;
  /** Сколько осталось; `0`, когда окно вышло. */
  remainingMs: number;
  /** Окно вышло без подтверждения — гейт уже не активен. */
  expired: boolean;
}

export interface MtlsStatus {
  /** Stored intent. */
  enabled: boolean;
  /** Whether Caddy is actually demanding a certificate right now. */
  active: boolean;
  caInitialised: boolean;
  hasClients: boolean;
  canEnable: boolean;
  clients: MtlsClient[];
  revoked: string[];
  blockers: string[];
  paths: { ca: string; bundle: string };
  /** `null` — испытания нет: гейт включён насовсем либо выключен. */
  trial: MtlsTrial | null;
}

export function getMtlsStatus() {
  return api.get<MtlsStatus>('/api/settings/mtls');
}

/** `password` is required only when turning the gate OFF. */
export function setMtlsEnabled(enabled: boolean, password?: string) {
  return api.put<MtlsStatus>('/api/settings/mtls', { enabled, password });
}

/**
 * Force Caddy to re-read the trust bundle. Needed after issuing or revoking a
 * device, because the rendered config is unchanged and Caddy skips such reloads.
 */
export function applyMtls() {
  return api.post<MtlsStatus>('/api/settings/mtls/apply');
}

// ─── Sessions & audit ────────────────────────────────────────────────────────

export interface SessionSummary {
  id: string;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}

export function listSessions() {
  return api.get<{ sessions: SessionSummary[] }>('/api/auth/sessions');
}

export function revokeSession(id: string) {
  return api.delete<{ revoked: boolean }>(`/api/auth/sessions/${id}`);
}

export interface LoginAttempt {
  id: string;
  account: string;
  ip: string | null;
  userAgent: string | null;
  ok: boolean;
  stage: string;
  createdAt: string;
}

export function getLoginAttempts(limit = 50) {
  return api.get<{
    attempts: LoginAttempt[];
    failuresSinceLastSuccess: number;
    lock: { locked: boolean; retryAfterSec: number; recentFailures: number };
  }>(`/api/settings/login-attempts?limit=${limit}`);
}
