/**
 * Планирование пачечной загрузки в медиа-полосы (каталог-UX A4, спека D4) —
 * чистая логика без React и DOM (CI-ловушка: юнит-тесты идут до установки
 * фронтовых зависимостей, см. lib/route.ts). UI-слой (MediaLanes.tsx) зовёт
 * `planUploads` ДО первого сетевого запроса: явно негодные файлы (тип,
 * размер, нет места) отсекаются с внятной причиной, не тратя загрузку.
 *
 * Правила типа и размера — ЗЕРКАЛО серверных (routes/upload.ts: 5 МБ,
 * png/jpeg/webp, пустой MIME пропускается — сервер дорешает по magic-bytes);
 * сервер остаётся истиной, клиентская проверка лишь экономит трафик и даёт
 * русскую строку вместо серверной ошибки. Capacity считается честной
 * симуляцией через `addUploads` (плейсхолдеры-токены): у плана и у реального
 * приземления ОДНА семантика (одиночная цель берёт первый файл с
 * вытеснением, остаток — в массив-полосы от целевой и дальше), и дрейфа
 * между «влезет по плану» и «влезло на деле» нет по построению.
 *
 * План — совет на момент вызова: полосы могли измениться, пока очередь
 * грузилась, поэтому приземление каждого файла всё равно идёт через
 * `addUploads` от свежего frontmatter и может отказать (rejected) — UI
 * обязан обработать и это.
 */
import { addUploads, type LaneDef } from './media-lanes';

/** Метаданные File — ровно то, что нужно плану (сам File сюда не носим,
 *  чтобы тесты жили без DOM). */
export interface UploadCandidate {
  name: string;
  type: string;
  size: number;
}

export type RefusalReason = 'type' | 'size' | 'capacity';

export interface UploadRefusal {
  /** Индекс файла в исходной пачке (для показа имени и порядка). */
  index: number;
  name: string;
  reason: RefusalReason;
}

export interface UploadPlan {
  /** Индексы файлов исходной пачки, которые стоит грузить, в исходном
   *  порядке. */
  accepted: number[];
  refused: UploadRefusal[];
}

/** Зеркало MAX_UPLOAD_BYTES из client-portal/src/routes/upload.ts. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** Зеркало ALLOWED_MIME_TYPES из routes/upload.ts (svg сервер отклоняет,
 *  поэтому и план его не пропускает — даже если file-диалог его показал). */
export const ALLOWED_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

/** Префикс синтетических токенов симуляции: NUL в реальном значении поля
 *  (ключе реестра / fd-upload://) невозможен, коллизий нет. */
const PLAN_TOKEN = '\u0000plan\u0000';

export function planUploads(
  files: UploadCandidate[],
  frontmatter: Record<string, unknown>,
  lanes: LaneDef[],
  targetLane: string,
): UploadPlan {
  const refused: UploadRefusal[] = [];
  const valid: number[] = [];
  files.forEach((file, index) => {
    if (file.type !== '' && !ALLOWED_MIME_TYPES.has(file.type)) {
      refused.push({ index, name: file.name, reason: 'type' });
    } else if (file.size > MAX_UPLOAD_BYTES) {
      refused.push({ index, name: file.name, reason: 'size' });
    } else {
      valid.push(index);
    }
  });

  // Симуляция приземления ВСЕЙ валидной пачки разом: какие токены легли в
  // патч — те файлы и принимаем. «Кто именно не влез» addUploads решает сам
  // (обычно хвост очереди; особый случай — одиночная цель без места под
  // вытеснение отбрасывает первый), план это просто читает из результата.
  const tokens = valid.map((_, i) => `${PLAN_TOKEN}${i}`);
  const { patch } = addUploads(frontmatter, lanes, targetLane, tokens);
  const landed = new Set<string>();
  for (const value of Object.values(patch)) {
    if (typeof value === 'string') {
      if (value.startsWith(PLAN_TOKEN)) landed.add(value);
    } else if (Array.isArray(value)) {
      for (const s of value) {
        if (typeof s === 'string' && s.startsWith(PLAN_TOKEN)) landed.add(s);
      }
    }
  }

  const accepted: number[] = [];
  valid.forEach((fileIndex, i) => {
    if (landed.has(`${PLAN_TOKEN}${i}`)) accepted.push(fileIndex);
    else refused.push({ index: fileIndex, name: files[fileIndex].name, reason: 'capacity' });
  });
  // Отказы — в порядке исходной пачки (тип/размер и capacity собирались
  // двумя проходами).
  refused.sort((a, b) => a.index - b.index);

  return { accepted, refused };
}
