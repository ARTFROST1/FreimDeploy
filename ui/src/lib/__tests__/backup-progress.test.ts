// Логика карточки «Сейчас выполняется» (/backups) — появилась после живого
// BKP-16: владелец запустил восстановление, оно упало на apply (BKP-F21), а
// панель не показала ни хода, ни провала. Здесь закрепляется контракт: что
// считается активным, как стадии превращаются в ленту и когда UI обязан
// сходить за терминальным исходом.
import { describe, expect, it } from 'vitest';
import { RESTORE_STAGES } from '@fd/shared';
import type { BackupJobView } from '@fd/shared';
import {
  RESTORE_STAGE_LABELS,
  activeJobsPollMs,
  describeActiveJob,
  describeJobOutcome,
  describeJobState,
  finishedJobIds,
  restoreStageDots,
} from '../backup-progress';

function job(over: Partial<BackupJobView> = {}): BackupJobView {
  return {
    id: 'j1',
    type: 'restore',
    status: 'running',
    serverId: 'srv-1',
    instance: null,
    projectSlug: 'astro-starter',
    snapshotId: 'cef99c953ccd86a0',
    subpath: null,
    stage: 'transport',
    error: null,
    createdAt: '2026-08-18T00:00:00Z',
    startedAt: '2026-08-18T00:00:05Z',
    finishedAt: null,
    ...over,
  };
}

describe('restoreStageDots', () => {
  it('размечает пройденное/текущее/будущее по порядку RESTORE_STAGES', () => {
    const dots = restoreStageDots('sqlite_validate');
    // Длина ленты считается от самого RESTORE_STAGES: новая стадия (§6.10 —
    // снимок перед перезаписью) не должна требовать правки этой цифры руками.
    expect(dots.map((d) => d.state)).toEqual([
      'done',
      'done',
      'active',
      ...RESTORE_STAGES.slice(3).map(() => 'pending'),
    ]);
    expect(dots.map((d) => d.key)).toEqual([...RESTORE_STAGES]);
  });

  it('у queued-джобы (stage=null) все стадии pending — ничего не «идёт»', () => {
    expect(restoreStageDots(null).every((d) => d.state === 'pending')).toBe(true);
  });

  it('у каждой стадии есть русская подпись', () => {
    for (const s of RESTORE_STAGES) {
      expect(RESTORE_STAGE_LABELS[s]).toBeTruthy();
    }
  });
});

describe('describeActiveJob / describeJobState', () => {
  it('restore: проект, короткий снимок, сервер; подпуть — если точечное', () => {
    expect(describeActiveJob(job(), 'local')).toBe(
      'Восстановление astro-starter из cef99c95 — local',
    );
    expect(describeActiveJob(job({ subpath: 'data/notes.txt' }), null)).toBe(
      'Восстановление astro-starter/data/notes.txt из cef99c95',
    );
  });

  it('backup: слой по-русски', () => {
    const b = job({ type: 'backup', instance: 'sites', projectSlug: null, snapshotId: null });
    expect(describeActiveJob(b, 'local')).toBe('Бэкап (слой сайтов) — local');
    expect(describeActiveJob({ ...b, instance: 'platform' }, null)).toBe('Бэкап (слой панели)');
  });

  it('состояние: очередь объясняет сериализацию, running-restore называет стадию', () => {
    expect(describeJobState(job({ status: 'queued', stage: null }))).toContain('в очереди');
    expect(describeJobState(job())).toBe('идёт: доставка на сервер');
    expect(describeJobState(job({ type: 'backup', stage: null }))).toBe('выполняется…');
  });
});

describe('finishedJobIds', () => {
  it('возвращает только исчезнувшие из active ранее ВИДЕННЫЕ джобы', () => {
    const current = [job({ id: 'a' }), job({ id: 'c' })];
    expect(finishedJobIds(['a', 'b'], current)).toEqual(['b']);
    // Новую джобу 'c' никто не «завершал» — она просто появилась.
    expect(finishedJobIds([], current)).toEqual([]);
  });
});

describe('describeJobOutcome', () => {
  it('успех/провал/отмена — терминальны; провал несёт текст ошибки', () => {
    expect(describeJobOutcome(job({ status: 'success' }))?.ok).toBe(true);
    const failed = describeJobOutcome(
      job({ status: 'failed', error: 'restore failed at apply: …' }),
    );
    expect(failed?.ok).toBe(false);
    expect(failed?.text).toContain('apply');
    expect(describeJobOutcome(job({ status: 'cancelled' }))?.text).toContain('отменено');
  });

  it('живые статусы — не повод для тоста', () => {
    expect(describeJobOutcome(job({ status: 'running' }))).toBeNull();
    expect(describeJobOutcome(job({ status: 'queued' }))).toBeNull();
  });
});

describe('activeJobsPollMs', () => {
  it('частый пульс при живых джобах, дежурный — на пустом списке', () => {
    expect(activeJobsPollMs([job()])).toBeLessThan(activeJobsPollMs([]));
    expect(activeJobsPollMs(undefined)).toBe(activeJobsPollMs([]));
  });
});
