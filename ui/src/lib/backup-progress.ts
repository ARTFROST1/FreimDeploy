// Логика карточки «Сейчас выполняется» на /backups (и индикатора в блоке
// бэкапов сервера). Kept out of .tsx on purpose: ui tests only import
// plain-TS modules (repo convention, see ui/src/lib/__tests__).
//
// Контекст: между 202 «поставлено в очередь» и финальной строкой
// backup_runs/restore_runs панель не показывала ничего — владелец узнал о
// провале restore из journalctl (после BKP-16). Сервер теперь отдаёт живые
// джобы в GET /api/backups/jobs/active; здесь — всё вычислимое из них.
import { RESTORE_STAGES } from '@fd/shared';
import type { BackupJobView, RestoreStage } from '@fd/shared';

/** RU-подписи стадий восстановления — ключи совпадают со stage_failed. */
export const RESTORE_STAGE_LABELS: Record<RestoreStage, string> = {
  restic_restore: 'скачивание снимка',
  overlay: 'сборка файлов',
  sqlite_validate: 'проверка баз',
  transport: 'доставка на сервер',
  pre_restore_snapshot: 'снимок перед перезаписью',
  apply: 'применение',
};

export interface StageDot {
  key: RestoreStage;
  label: string;
  state: 'done' | 'active' | 'pending';
}

/**
 * Лента стадий восстановления. Пока джоба queued (stage=null) все стадии
 * pending; у работающей — всё до текущей закрашено. Стадии идут строго по
 * порядку RESTORE_STAGES, так что индекс однозначен.
 */
export function restoreStageDots(stage: RestoreStage | null): StageDot[] {
  const activeIdx = stage === null ? -1 : RESTORE_STAGES.indexOf(stage);
  return RESTORE_STAGES.map((key, i) => ({
    key,
    label: RESTORE_STAGE_LABELS[key],
    state: i < activeIdx ? 'done' : i === activeIdx ? 'active' : 'pending',
  }));
}

/** Заголовок строки активной джобы; имя сервера подставляет вызывающий. */
export function describeActiveJob(job: BackupJobView, serverName: string | null): string {
  const where = serverName ? ` — ${serverName}` : '';
  if (job.type === 'restore') {
    const what = job.subpath
      ? `${job.projectSlug ?? '?'}/${job.subpath}`
      : (job.projectSlug ?? '?');
    const snap = job.snapshotId ? ` из ${job.snapshotId.slice(0, 8)}` : '';
    return `Восстановление ${what}${snap}${where}`;
  }
  const layer = job.instance === 'platform' ? 'слой панели' : 'слой сайтов';
  return `Бэкап (${layer})${where}`;
}

/** Подпись состояния под заголовком. */
export function describeJobState(job: BackupJobView): string {
  if (job.status === 'queued') return 'в очереди — выполнится после текущих деплоев';
  if (job.type === 'restore' && job.stage) {
    return `идёт: ${RESTORE_STAGE_LABELS[job.stage]}`;
  }
  return 'выполняется…';
}

/**
 * Джобы, ушедшие из active-списка с прошлого опроса, — по ним UI забирает
 * терминальный исход через GET /jobs/:id и показывает тост. Сюда попадает
 * только то, что мы уже ВИДЕЛИ активным: джобы, завершившиеся между двумя
 * опросами страницы, покажет история прогонов, а не тост.
 */
export function finishedJobIds(prevIds: string[], current: BackupJobView[]): string[] {
  const alive = new Set(current.map((j) => j.id));
  return prevIds.filter((id) => !alive.has(id));
}

/** Итоговый тост по терминальной джобе (null — не терминальна, молчим). */
export function describeJobOutcome(job: BackupJobView): { ok: boolean; text: string } | null {
  if (job.status === 'success') {
    return {
      ok: true,
      text: job.type === 'restore' ? 'Восстановление завершено' : 'Бэкап завершён',
    };
  }
  if (job.status === 'failed' || job.status === 'cancelled') {
    const kind = job.type === 'restore' ? 'Восстановление' : 'Бэкап';
    const reason = job.status === 'cancelled' ? 'отменено' : (job.error ?? 'ошибка без деталей');
    return { ok: false, text: `${kind}: ${reason}` };
  }
  return null;
}

/**
 * Интервал опроса active-джобов: часто, пока что-то живо, редко — как
 * дежурный пульс (кто-то мог запустить бэкап с другой страницы/по таймеру).
 */
export function activeJobsPollMs(current: BackupJobView[] | undefined): number {
  return current && current.length > 0 ? 2_000 : 15_000;
}
