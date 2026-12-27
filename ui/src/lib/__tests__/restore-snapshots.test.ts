import { describe, it, expect } from 'vitest';
import type { SnapshotInfo } from '@fd/shared';
import { restoreSnapshotChoices, restoreSnapshotLabel } from '../restore-snapshots';

/**
 * BKP-F14, живой прогон 2026-08-17. Диалог восстановления данных проекта
 * показывал `дата · короткий id` без слоя, вперемешку снимки платформы и
 * сайтов. Владелец опознавал нужный по id вручную, а выбор снимка платформы
 * привёл бы к «nothing matched» уже после полной распаковки репозитория —
 * данных проектов в этом слое нет по определению.
 */

function snap(over: Partial<SnapshotInfo> = {}): SnapshotInfo {
  return {
    id: 'a'.repeat(64),
    shortId: 'aaaaaaaa',
    time: '2026-08-17T08:10:37Z',
    predeploy: false,
    instance: 'sites',
    ...over,
  };
}

describe('restoreSnapshotChoices', () => {
  it('убирает снимки платформы и считает, сколько скрыто', () => {
    const result = restoreSnapshotChoices([
      snap({ shortId: 's1', instance: 'sites' }),
      snap({ shortId: 'p1', instance: 'platform' }),
      snap({ shortId: 'p2', instance: 'platform' }),
    ]);

    expect(result.eligible.map((s) => s.shortId)).toEqual(['s1']);
    expect(result.hiddenPlatform).toBe(2);
  });

  it('оставляет снимок без тега — опознать нельзя, решает человек', () => {
    const result = restoreSnapshotChoices([snap({ shortId: 'u1', instance: null })]);

    expect(result.eligible.map((s) => s.shortId)).toEqual(['u1']);
    expect(result.hiddenPlatform).toBe(0);
  });

  it('пустой список снимков не ломает подсчёт', () => {
    expect(restoreSnapshotChoices(undefined)).toEqual({ eligible: [], hiddenPlatform: 0 });
    expect(restoreSnapshotChoices([])).toEqual({ eligible: [], hiddenPlatform: 0 });
  });

  /**
   * Отличать «снимков нет» от «есть, но не те» обязательно: иначе интерфейс
   * скажет «снимков нет» при полном репозитории — вместо старого вранья
   * появилось бы новое.
   */
  it('различает «совсем пусто» и «остались только снимки платформы»', () => {
    const onlyPlatform = restoreSnapshotChoices([snap({ instance: 'platform' })]);
    expect(onlyPlatform.eligible).toHaveLength(0);
    expect(onlyPlatform.hiddenPlatform).toBe(1);
  });
});

describe('restoreSnapshotLabel', () => {
  it('подписывает только исключения, слой сайтов не помечает', () => {
    const label = restoreSnapshotLabel(snap({ shortId: 'e1116adc' }), 'ru-RU');
    expect(label).toContain('e1116adc');
    expect(label).not.toContain('слой');
    expect(label).not.toContain('перед деплоем');
  });

  it('помечает снимок без тега', () => {
    expect(restoreSnapshotLabel(snap({ instance: null }))).toContain('слой неизвестен');
  });

  it('помечает снимок перед деплоем — по-русски, а не predeploy', () => {
    const label = restoreSnapshotLabel(snap({ predeploy: true }));
    expect(label).toContain('перед деплоем');
    expect(label).not.toContain('predeploy');
  });

  it('снимок без времени не даёт Invalid Date в интерфейсе', () => {
    expect(restoreSnapshotLabel(snap({ time: '' }))).toContain('без даты');
  });
});
