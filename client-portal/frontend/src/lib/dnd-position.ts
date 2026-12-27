/**
 * Маппинг drop-позиций DnD медиа-полос в операции модели (каталог-UX A4,
 * спека D4) — чистая логика без React и DOM (CI-ловушка: юнит-тесты идут до
 * установки фронтовых зависимостей, см. lib/route.ts).
 *
 * UI (MediaLanes.tsx) считает точку вставки по геометрии (`insertIndexAt`:
 * до/после середины плитки), а `planDrop` переводит её в операцию:
 *   - та же массив-полоса → `reorder` (from/to для reorderInLane; вставка
 *     ПРАВЕЕ исходной позиции сдвигается на -1 — элемент сперва изымается);
 *   - другая полоса → `move` (moveToLane ДОПИСЫВАЕТ в конец: позиционной
 *     вставки между полосами в модели нет намеренно — инвариант одиночной
 *     полосы и capacity важнее пиксельной точности второго жеста);
 *   - всё бессмысленное (та же позиция, одиночная полоса сама в себя,
 *     неизвестные полосы) → `noop`.
 */
import type { LaneDef, LaneRef } from './media-lanes';

export type DropPlan =
  | { kind: 'noop' }
  | { kind: 'reorder'; lane: string; from: number; to: number }
  | { kind: 'move'; targetLane: string };

/** Точка вставки от плитки, над которой висит курсор: до середины — перед
 *  ней (index), после — за ней (index + 1). */
export function insertIndexAt(tileIndex: number, afterMidpoint: boolean): number {
  return tileIndex + (afterMidpoint ? 1 : 0);
}

export function planDrop(
  lanes: LaneDef[],
  source: LaneRef,
  targetLane: string,
  insertIndex: number,
): DropPlan {
  const target = lanes.find((l) => l.key === targetLane);
  const src = lanes.find((l) => l.key === source.lane);
  if (!target || !src) return { kind: 'noop' };

  if (source.lane === targetLane) {
    // Внутри одиночной полосы переставлять нечего (там максимум 1 элемент).
    if (target.kind !== 'array') return { kind: 'noop' };
    const to = insertIndex > source.index ? insertIndex - 1 : insertIndex;
    if (to === source.index) return { kind: 'noop' };
    return { kind: 'reorder', lane: targetLane, from: source.index, to };
  }

  return { kind: 'move', targetLane };
}
