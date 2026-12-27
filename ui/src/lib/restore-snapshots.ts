import type { SnapshotInfo } from '@fd/shared';

/**
 * Какие снимки вообще имеет смысл предлагать для восстановления ДАННЫХ
 * ПРОЕКТА, и что сказать, если предложить нечего.
 *
 * BKP-F14, живой прогон 2026-08-17: список показывал `дата · короткий id` и
 * ничего больше, вперемешку снимки обоих слоёв. Владелец опознавал нужный по
 * id вручную. Выбрать снимок платформы было можно — и он бы честно провалился
 * («nothing matched») уже ПОСЛЕ полной распаковки репозитория, потому что
 * данных проектов в слое платформы нет по определению.
 *
 * Отсюда правило: в этом диалоге показываем снимки слоя сайтов и снимки без
 * тега (опознать нельзя — пусть решает человек), а снимки платформы убираем
 * совсем. Убрать честнее, чем показать неработающий вариант: интерфейс не
 * должен предлагать то, что заведомо не сработает.
 *
 * Возвращается ещё и `hiddenPlatform` — сколько снимков скрыто. Без этого
 * пустой список выглядел бы как «снимков нет», хотя они есть, просто не те:
 * это и было бы новым враньём интерфейса вместо старого.
 */
export interface RestoreSnapshotChoices {
  eligible: SnapshotInfo[];
  hiddenPlatform: number;
}

export function restoreSnapshotChoices(
  snapshots: SnapshotInfo[] | undefined,
): RestoreSnapshotChoices {
  const all = snapshots ?? [];
  return {
    eligible: all.filter((s) => s.instance !== 'platform'),
    hiddenPlatform: all.filter((s) => s.instance === 'platform').length,
  };
}

/**
 * Подпись строки в списке. Слой сайтов не подписываем — в этом диалоге он
 * единственный ожидаемый, и метка на каждой строке была бы шумом. Подписываем
 * ровно исключения: снимок без тега и снимок перед деплоем.
 */
export function restoreSnapshotLabel(s: SnapshotInfo, locale = 'ru-RU'): string {
  const when = s.time ? new Date(s.time).toLocaleString(locale) : 'без даты';
  const marks: string[] = [s.shortId];
  if (s.instance === null) marks.push('слой неизвестен');
  if (s.predeploy) marks.push('перед деплоем');
  return `${when} · ${marks.join(' · ')}`;
}
