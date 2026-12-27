/**
 * Модель медиа-полос карточки товара (каталог-UX, спека D4) — чистая логика
 * без React и без DOM (CI-ловушка: юнит-тесты идут до установки фронтовых
 * зависимостей). UI-слой (плитки, multi-select, DnD) придёт в следующих
 * шагах и будет звать эти функции.
 *
 * Модель: полоса на каждое поле `format:'image'` схемы записи — одиночное
 * строковое поле даёт полосу ёмкостью 1, массив с `items.format:'image'` —
 * полосу ёмкостью `maxItems` (нет maxItems → Infinity). Значения — НЕПРОЗРАЧНЫЕ
 * строки (ключи медиа-реестра или временные `fd-upload://…`) — модуль их не
 * интерпретирует и не валидирует.
 *
 * Все операции чистые: принимают текущий frontmatter, возвращают ПАТЧ —
 * только изменившиеся поля (одиночная полоса кодируется строкой, '' — пусто;
 * массив-полоса — новым массивом строк). Патч применяется вызывающим через
 * существующие setByDotPath-обновления формы (совместимость с undo, F-7).
 *
 * Инвариант одиночной полосы — принудительный (паттерн setLayer сортировщика
 * Les-Mubles): новое значение занимает полосу, а старое ВЫТЕСНЯЕТСЯ в первую
 * массив-полосу со свободным местом. Если места под вытесненное нет нигде —
 * операция над этим элементом отклоняется целиком (данные не теряем никогда).
 * Не влезающее в capacity не переносится и попадает в счётчик `rejected`.
 */

/** Структурное подмножество JsonSchemaDef (api.ts) + `maxItems`, которого в
 *  типе JsonSchemaDef нет, но который сервер в contract-JSON отдаёт. Любой
 *  JsonSchemaDef сюда присваивается без приведения. */
export interface MediaFieldSchema {
  type?: string;
  description?: string;
  format?: string;
  maxItems?: number;
  items?: { type?: string; format?: string };
}

export interface MediaItemSchema {
  properties?: Record<string, MediaFieldSchema>;
}

export interface LaneDef {
  /** Имя поля frontmatter (ключ полосы). */
  key: string;
  /** Подпись: description поля, иначе само имя поля. */
  label: string;
  /** 1 для одиночного поля; maxItems ?? Infinity для массива. */
  capacity: number;
  kind: 'single' | 'array';
}

/** Ссылка на плитку: полоса + индекс в её текущем значении. */
export interface LaneRef {
  lane: string;
  index: number;
}

export interface LanePatchResult {
  /** Frontmatter-патч: только изменившиеся поля. */
  patch: Record<string, unknown>;
  /** Сколько элементов не удалось разместить (остались где были / не добавлены). */
  rejected: number;
}

export function buildLanes(itemSchema: MediaItemSchema): LaneDef[] {
  const lanes: LaneDef[] = [];
  for (const [key, def] of Object.entries(itemSchema.properties ?? {})) {
    if (def.type === 'array' && def.items?.format === 'image') {
      lanes.push({
        key,
        label: def.description ?? key,
        capacity: typeof def.maxItems === 'number' ? def.maxItems : Infinity,
        kind: 'array',
      });
    } else if (def.type !== 'array' && def.format === 'image') {
      lanes.push({ key, label: def.description ?? key, capacity: 1, kind: 'single' });
    }
  }
  return lanes;
}

/** Текущее содержимое полос из frontmatter: одиночное поле → [] или
 *  [значение]; массив → строки без пустых слотов и не-строк. */
export function lanesValue(
  frontmatter: Record<string, unknown>,
  lanes: LaneDef[],
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const lane of lanes) {
    const raw = frontmatter[lane.key];
    if (lane.kind === 'single') {
      result[lane.key] = typeof raw === 'string' && raw !== '' ? [raw] : [];
    } else {
      result[lane.key] = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === 'string' && v !== '')
        : [];
    }
  }
  return result;
}

/** Рабочая копия полос + сборка патча из изменившихся. */
function makeWorking(frontmatter: Record<string, unknown>, lanes: LaneDef[]) {
  const before = lanesValue(frontmatter, lanes);
  const working: Record<string, string[]> = {};
  for (const lane of lanes) working[lane.key] = [...before[lane.key]];

  const toPatch = (): Record<string, unknown> => {
    const patch: Record<string, unknown> = {};
    for (const lane of lanes) {
      const was = before[lane.key];
      const now = working[lane.key];
      if (was.length === now.length && was.every((v, i) => v === now[i])) continue;
      patch[lane.key] = lane.kind === 'single' ? (now[0] ?? '') : now;
    }
    return patch;
  };
  return { working, toPatch };
}

/** Вытеснение из одиночной полосы: старое значение — в первую массив-полосу
 *  со свободным местом. false — места нет нигде (операцию надо откатить). */
function evict(working: Record<string, string[]>, lanes: LaneDef[], value: string): boolean {
  for (const lane of lanes) {
    if (lane.kind !== 'array') continue;
    if (working[lane.key].length < lane.capacity) {
      working[lane.key].push(value);
      return true;
    }
  }
  return false;
}

/**
 * Перенос выделенных плиток в полосу `targetLane`. Элементы, уже стоящие в
 * целевой полосе, и битые ссылки — no-op (не rejected). В одиночную полосу
 * входит только первый элемент выделения (с вытеснением старого — см. шапку
 * модуля), остальные rejected; в массив — до её capacity, лишние rejected и
 * остаются на местах.
 */
export function moveToLane(
  current: Record<string, unknown>,
  lanes: LaneDef[],
  items: LaneRef[],
  targetLane: string,
): LanePatchResult {
  const target = lanes.find((l) => l.key === targetLane);
  const { working, toPatch } = makeWorking(current, lanes);
  if (!target) return { patch: {}, rejected: 0 };

  // Резолвим выделение в значения ДО каких-либо удалений (индексы — по
  // текущему состоянию), битое и уже-в-целевой отбрасываем как no-op.
  const laneKeys = new Set(lanes.map((l) => l.key));
  const selected = items
    .filter(
      (ref) =>
        laneKeys.has(ref.lane) &&
        ref.lane !== targetLane &&
        ref.index >= 0 &&
        ref.index < working[ref.lane].length,
    )
    .map((ref) => ({ ...ref, value: working[ref.lane][ref.index] }));

  let rejected = 0;
  // Удаляем по (lane, index) по убыванию индекса, чтобы не съезжали.
  const removeRefs = (refs: LaneRef[]) => {
    for (const ref of [...refs].sort((a, b) => b.index - a.index)) {
      working[ref.lane].splice(ref.index, 1);
    }
  };

  if (target.kind === 'single') {
    const first = selected[0];
    rejected += Math.max(0, selected.length - 1);
    if (first) {
      removeRefs([first]);
      const old = working[target.key][0];
      if (old !== undefined && !evict(working, lanes, old)) {
        // Места под вытесненное нет — откатываем перенос целиком.
        working[first.lane].splice(
          Math.min(first.index, working[first.lane].length),
          0,
          first.value,
        );
        rejected += 1;
      } else {
        working[target.key] = [first.value];
      }
    }
  } else {
    const room = target.capacity - working[target.key].length;
    const accepted = selected.slice(0, Math.max(0, room));
    rejected += selected.length - accepted.length;
    removeRefs(accepted);
    for (const it of accepted) working[target.key].push(it.value);
  }

  return { patch: toPatch(), rejected };
}

/** Перестановка внутри массив-полосы: элемент `from` встаёт на позицию `to`
 *  (клампится в границы). Одиночная/неизвестная полоса, невалидный `from`
 *  или итоговый no-op — пустой патч. */
export function reorderInLane(
  current: Record<string, unknown>,
  lanes: LaneDef[],
  laneKey: string,
  from: number,
  to: number,
): Record<string, unknown> {
  const lane = lanes.find((l) => l.key === laneKey);
  if (!lane || lane.kind !== 'array') return {};
  const { working, toPatch } = makeWorking(current, lanes);
  const arr = working[laneKey];
  if (from < 0 || from >= arr.length) return {};
  const clamped = Math.max(0, Math.min(to, arr.length - 1));
  if (clamped === from) return {};
  const [value] = arr.splice(from, 1);
  arr.splice(clamped, 0, value);
  return toPatch();
}

/** Удаление выделенных плиток. Одиночная полоса опустошается в `''`;
 *  битые ссылки игнорируются. */
export function removeItems(
  current: Record<string, unknown>,
  lanes: LaneDef[],
  items: LaneRef[],
): Record<string, unknown> {
  const { working, toPatch } = makeWorking(current, lanes);
  const laneKeys = new Set(lanes.map((l) => l.key));
  const valid = items.filter(
    (ref) => laneKeys.has(ref.lane) && ref.index >= 0 && ref.index < working[ref.lane].length,
  );
  for (const ref of [...valid].sort((a, b) => b.index - a.index)) {
    working[ref.lane].splice(ref.index, 1);
  }
  return toPatch();
}

/**
 * Приземление пачечной загрузки: пути ложатся в `targetLane` до её лимита,
 * остаток — в СЛЕДУЮЩИЕ за ней массив-полосы (в порядке объявления схемы;
 * назад не возвращаемся), что не влезло никуда — rejected. Одиночная целевая
 * полоса берёт первый файл с вытеснением старого значения (см. шапку модуля).
 */
export function addUploads(
  current: Record<string, unknown>,
  lanes: LaneDef[],
  targetLane: string,
  tempPaths: string[],
): LanePatchResult {
  const paths = tempPaths.filter((p) => typeof p === 'string' && p !== '');
  const targetIdx = lanes.findIndex((l) => l.key === targetLane);
  if (targetIdx === -1) return { patch: {}, rejected: paths.length };
  const { working, toPatch } = makeWorking(current, lanes);

  const queue = [...paths];
  let rejected = 0;

  const target = lanes[targetIdx];
  if (target.kind === 'single' && queue.length > 0) {
    const incoming = queue[0];
    const old = working[target.key][0];
    if (old !== undefined && !evict(working, lanes, old)) {
      rejected += 1; // старое не вытеснить — этот файл никуда не лёг
      queue.shift();
    } else {
      working[target.key] = [incoming];
      queue.shift();
    }
  }

  // Целевая массив-полоса и массив-полосы ПОСЛЕ целевой.
  const spillLanes = lanes.slice(targetIdx).filter((l) => l.kind === 'array');
  for (const lane of spillLanes) {
    while (queue.length > 0 && working[lane.key].length < lane.capacity) {
      working[lane.key].push(queue.shift()!);
    }
  }
  rejected += queue.length;

  return { patch: toPatch(), rejected };
}
