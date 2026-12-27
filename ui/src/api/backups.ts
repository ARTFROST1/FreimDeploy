import type {
  BackupHealthSummary,
  BackupJobView,
  BackupRun,
  BackupServerStatus,
  BucketChecksResult,
  ProvisionBackupInput,
  RestoreDryRunPlan,
  RestoreFailure,
  RestoreRun,
  SnapshotInfo,
} from '@fd/shared';
import { api } from './client';

export interface BackupConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  passphrase: string;
  configured: boolean;
}

export interface BackupObject {
  key: string;
  date: string;
  size: number;
}

export interface SaveBackupConfigInput {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey?: string;
  secretKey?: string;
  passphrase?: string;
  password: string;
}

export function fetchBackupConfig() {
  return api.get<BackupConfig>('/api/backups/config');
}

export function saveBackupConfig(data: SaveBackupConfigInput) {
  return api.put<{ configured: boolean }>('/api/backups/config', data);
}

export function testBackupConnection() {
  return api.post<{ ok: boolean; error?: string }>('/api/backups/config/test');
}

export function fetchBackups() {
  return api.get<BackupObject[]>('/api/backups');
}

export function createBackup() {
  return api.post<BackupObject>('/api/backups');
}

export function restoreBackup(key: string, password: string) {
  return api.post<{ restored: boolean; message: string }>('/api/backups/restore', {
    key,
    password,
  });
}

// --- restic-мир этапов 3–6 (stage 7, task 3 — серверные бэкапы) ---

export function fetchServerBackupStatus(serverId: string) {
  return api.get<BackupServerStatus>(`/api/backups/servers/${serverId}/status`);
}

/** Re-auth included: the route reveals an S3 secret to a remote server. */
export function provisionServerBackup(serverId: string, data: ProvisionBackupInput) {
  return api.post<{ instances: string[] }>(`/api/backups/servers/${serverId}/provision`, data);
}

export function runServerBackup(serverId: string) {
  return api.post<{
    jobId: string;
    coalesced: boolean;
    instance: string;
    queued: Array<{ instance: string; jobId: string; coalesced: boolean }>;
  }>(`/api/backups/servers/${serverId}/run`);
}

// --- stage 7, task 4: run history, retention policy, restore banner ---

export function fetchBackupRuns(params?: { serverId?: string; limit?: number }) {
  const query = new URLSearchParams();
  if (params?.serverId) query.set('serverId', params.serverId);
  if (params?.limit) query.set('limit', String(params.limit));
  const qs = query.toString();
  return api.get<BackupRun[]>(`/api/backups/runs${qs ? `?${qs}` : ''}`);
}

export interface RetentionPolicyView {
  keepDaily: number;
  keepMonthly: number;
  keepYearly: number;
  predeployKeepDays: number;
  /** N новейших снимков вне GFS-сетки — защита дня порчи (BKP-F20). */
  keepLast: number;
}

export function fetchBackupPolicy() {
  return api.get<RetentionPolicyView>('/api/backups/policy');
}

export interface PruneResultView {
  instance: string;
  ok: boolean;
  /** True when the server-side safety net refused a forget-to-zero pass. */
  refused: boolean;
  reason?: string;
  keptCount: number;
  forgottenCount: number;
  error: string | null;
}

export function pruneServerBackups(serverId: string) {
  // По результату на КАЖДЫЙ слой: prune чистит слои раздельно (BKP-F12), и
  // одна пара чисел на «весь репозиторий» приписывала бы цифры одного слоя
  // всему серверу.
  return api.post<{ results: PruneResultView[] }>(`/api/backups/servers/${serverId}/prune`);
}

export function fetchRestoreStatus() {
  return api.get<{ lastFailure: RestoreFailure | null }>('/api/backups/restore/status');
}

// --- stage 7b: granular restore from restic snapshots ---

export function fetchServerSnapshots(serverId: string) {
  return api.get<SnapshotInfo[]>(`/api/backups/servers/${serverId}/snapshots`);
}

export interface RestoreRequest {
  snapshotId: string;
  projectSlug: string;
  subpath?: string;
  targetServerId?: string;
}

export function restoreDryRun(serverId: string, data: RestoreRequest) {
  return api.post<RestoreDryRunPlan>(`/api/backups/servers/${serverId}/restore/dry-run`, data);
}

/** Re-auth included: a restore overwrites live project data. */
export function startRestore(serverId: string, data: RestoreRequest & { password: string }) {
  return api.post<{ jobId: string }>(`/api/backups/servers/${serverId}/restore`, data);
}

/**
 * §6.22 п.1: чек-лист бакета — то, что бакет ответил САМ. Панель эти настройки
 * не включает (решение и его причины — в
 * `server/src/services/backup-bucket-checks.ts`), но обязана сказать, включены
 * ли они: до этого состояние жило только в памяти владельца и в runbook'е.
 */
export function fetchBucketChecks(serverId: string) {
  return api.get<BucketChecksResult>(`/api/backups/servers/${serverId}/bucket-checks`);
}

export function fetchRestoreRuns(limit = 20) {
  return api.get<RestoreRun[]>(`/api/backups/restore/runs?limit=${limit}`);
}

// --- живой прогресс джобов бэкапа/восстановления (запрос владельца после
// BKP-16: backup_runs/restore_runs пишутся в конце, до того поллить нечего) ---

export function fetchActiveBackupJobs(serverId?: string) {
  const qs = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
  return api.get<BackupJobView[]>(`/api/backups/jobs/active${qs}`);
}

/** Терминальный исход джобы, когда она уже ушла из /jobs/active. */
export function fetchBackupJob(jobId: string) {
  return api.get<BackupJobView>(`/api/backups/jobs/${encodeURIComponent(jobId)}`);
}

// --- stage 7, task 5: health summary, deadman/webhook, watchdog token ---

export function fetchHealthSummary() {
  return api.get<BackupHealthSummary>('/api/backups/health/summary');
}

/** Both values come back masked ('••••••••') when set, '' when not. */
export function fetchAlertsConfig() {
  return api.get<{ deadmanUrl: string; webhookUrl: string }>('/api/backups/alerts/config');
}

/** Omit a field to keep it, send '' to clear, send the mask to keep as-is. */
export function saveAlertsConfig(data: { deadmanUrl?: string; webhookUrl?: string }) {
  return api.put<{ deadmanConfigured: boolean; webhookConfigured: boolean }>(
    '/api/backups/alerts/config',
    data,
  );
}

/**
 * Шлёт пробное сообщение в настроенные каналы. Без этого настройка
 * оповещений — акт веры: работает ли канал, выяснялось бы в аварии.
 */
export function testAlertChannels() {
  return api.post<{ deadman: boolean | null; webhook: boolean | null }>('/api/backups/alerts/test');
}

/** The plaintext token is returned exactly once; regenerating invalidates the old one. */
export function generateHealthToken() {
  return api.post<{ token: string }>('/api/backups/health-token');
}

// --- stage 8: owner sealed-box key + sealed password copies ---

/**
 * Секреты восстановления по подтверждению паролем (PLT-F16).
 *
 * Раскрытое значение НЕ должно попадать в состояние, которое уходит на сервер
 * при сохранении конфига, — то же правило, что у PAT и env-секретов
 * (`docs/map/security.md`). Поэтому вызывающий держит ответ в отдельном
 * стейте, а не подставляет его в форму хранилища.
 */
export function revealBackupSecrets(password: string) {
  return api.post<{ passphrase: string; encryptionKey: string }>('/api/backups/config/reveal', {
    password,
  });
}

export function fetchOwnerKey() {
  return api.get<{ publicKey: string; configured: boolean }>('/api/backups/owner-key');
}

/** 64 hex chars sets, '' clears. Generated OFFLINE by fd-unseal --gen-key. */
export function saveOwnerKey(publicKey: string) {
  return api.put<{ configured: boolean }>('/api/backups/owner-key', { publicKey });
}

export interface SealReportView {
  sealed: string[];
  skipped: { target: string; reason: string }[];
}

export function sealAllPasswords() {
  return api.post<SealReportView>('/api/backups/seal-passwords');
}

export function dismissRestoreFailure() {
  return api.post<{ dismissed: boolean }>('/api/backups/restore/status/dismiss');
}
