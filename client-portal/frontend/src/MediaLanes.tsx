import { useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { Button, buttonVariants, cn } from '@fd/uikit';
import type { JsonSchemaDef } from './api';
import { uploadImage } from './api';
import { resolvePreview, type UploadCache } from './image-preview';
import {
  addUploads,
  buildLanes,
  lanesValue,
  moveToLane,
  removeItems,
  reorderInLane,
  type LaneDef,
  type LaneRef,
} from './lib/media-lanes';
import { insertIndexAt, planDrop } from './lib/dnd-position';
import { planUploads, type UploadRefusal } from './lib/upload-queue';
import { t, ru } from './i18n';

/**
 * Медиа-полосы формы товара (каталог-UX A4, спека D4) — паттерн сортировщика
 * Les-Mubles (/sortirovka/): полоса-зона на каждое image-поле схемы,
 * multi-select плиток с панелью действий, плюс два жеста, которых у
 * сортировщика не было — нативный HTML5 DnD и пачечная загрузка. Вся
 * механика перекладывания живёт в чистой модели lib/media-lanes.ts;
 * планирование пачки — lib/upload-queue.ts; маппинг drop-позиций —
 * lib/dnd-position.ts (drift-guard: __tests__/media-lanes-wiring.test.ts).
 *
 * Компонент ЧИСТО презентационный по данным: значения полос — обычные поля
 * frontmatter, каждый патч модели применяется серией `onFieldChange(key,
 * value)` — тем же setByDotPath-потоком CatalogLayout, что и у остальных
 * полей формы (functional setState, так что серия за один тик не теряет
 * промежуточных шагов), поэтому dirty-tracking, recovery-состояния и
 * валидация работают как раньше без единой новой точки записи.
 *
 * F-7 (stale-closure): каждая операция строит патч от `frontmatterRef` —
 * зеркала ТЕКУЩЕГО пропса, не от замыкания рендера. Критично для
 * последовательной очереди загрузок: между файлами лежит await сети, к
 * этому моменту пропс уже перерендерен с патчем предыдущего файла.
 *
 * Тач-устройства живут кнопками панели действий: HTML5 DnD там просто не
 * стреляет (drag-события не эмулируются), и это осознанно — никакого
 * touch-DnD не выдумываем.
 */
export function MediaLanes({
  itemSchema,
  frontmatter,
  savedFrontmatter,
  uploadCache,
  onFieldChange,
  onClearFieldError,
  fieldErrors,
}: {
  itemSchema: JsonSchemaDef;
  frontmatter: Record<string, unknown>;
  savedFrontmatter: Record<string, unknown>;
  uploadCache: UploadCache;
  onFieldChange: (fieldPath: string, value: unknown) => void;
  onClearFieldError: (path: string) => void;
  fieldErrors: Record<string, string>;
}) {
  // JsonSchemaDef структурно совместим с MediaItemSchema (см. её doc
  // comment) — buildLanes видит те же image-поля, что isMediaField
  // (lib/form-sections.ts) отправил в секцию «Медиа».
  const lanes = useMemo(() => buildLanes({ properties: itemSchema.properties }), [itemSchema]);
  const values = lanesValue(frontmatter, lanes);

  // F-7: свежий frontmatter для обработчиков и async-хвостов очереди —
  // см. шапку компонента.
  const frontmatterRef = useRef(frontmatter);
  frontmatterRef.current = frontmatter;

  // Выделение — списком ссылок (полоса, индекс). Любая операция над
  // полосами сдвигает индексы, поэтому после неё выделение СБРАСЫВАЕТСЯ
  // целиком (как `selected = {}` сортировщика) — честнее, чем пытаться
  // перематывать ссылки за перекладкой.
  const [selected, setSelected] = useState<LaneRef[]>([]);
  const isSelected = (lane: string, index: number) =>
    selected.some((r) => r.lane === lane && r.index === index);
  const toggleTile = (lane: string, index: number) => {
    setSelected((prev) =>
      prev.some((r) => r.lane === lane && r.index === index)
        ? prev.filter((r) => !(r.lane === lane && r.index === index))
        : [...prev, { lane, index }],
    );
  };

  // Итог последнего действия панели/DnD, который иначе прошёл бы молча
  // (rejected при нехватке места). null — молчать.
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Очередь загрузки: активная полоса + прогресс. Пока не null — все кнопки
  // загрузки заблокированы (сервер принимает по одному файлу, и вторая
  // параллельная очередь смешала бы прогресс и порядок приземления).
  const [uploading, setUploading] = useState<{ lane: string; done: number; total: number } | null>(
    null,
  );
  // Ошибки последней пачки, по полосам (отказы плана + сбои сети + отказ
  // приземления). Сбрасываются при старте следующей пачки в ту же полосу.
  const [uploadErrors, setUploadErrors] = useState<Record<string, string[]>>({});

  // DnD: источник — в ref (dataTransfer.getData в dragover недоступен по
  // спецификации HTML5), подсветка позиции вставки — в состоянии.
  const dragSourceRef = useRef<LaneRef | null>(null);
  const [dragOver, setDragOver] = useState<{ lane: string; insert: number } | null>(null);

  /** Серия onFieldChange по ключам патча + чистка fieldErrors затронутых
   *  полос: любая перекладка сдвигает индексы, и точечные ошибки
   *  `/{lane}/{i}` мигрировали бы на чужие элементы — правило из
   *  removeImage (SchemaForm.tsx): снести все ошибки под полосой, следующая
   *  валидация насыплет актуальные. */
  const applyPatch = (patch: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(patch)) {
      onFieldChange(key, value);
      const path = `/${key}`;
      for (const errKey of Object.keys(fieldErrors)) {
        if (errKey === path || errKey.startsWith(`${path}/`)) onClearFieldError(errKey);
      }
    }
  };

  /** Blob-lifecycle (правила removeImage, SchemaForm.tsx:635-659): значение
   *  `fd-upload://`, которое после патча не осталось НИ в одной полосе, —
   *  revoke + чистка uploadCache. Перенос между полосами сюда не попадает:
   *  значение живо, просто в другом поле. */
  const revokeOrphans = (removedValues: string[], patch: Record<string, unknown>) => {
    const after = lanesValue({ ...frontmatterRef.current, ...patch }, lanes);
    const alive = new Set(Object.values(after).flat());
    for (const value of removedValues) {
      if (!value.startsWith('fd-upload://') || alive.has(value)) continue;
      const cached = uploadCache.get(value);
      if (cached) URL.revokeObjectURL(cached.url);
      uploadCache.delete(value);
    }
  };

  const handleMove = (targetLane: string) => {
    setActionNotice(null);
    const { patch, rejected } = moveToLane(frontmatterRef.current, lanes, selected, targetLane);
    applyPatch(patch);
    setSelected([]);
    if (rejected > 0) setActionNotice(ru.mediaMoveRejected(rejected));
  };

  const handleRemove = () => {
    setActionNotice(null);
    const current = frontmatterRef.current;
    const vals = lanesValue(current, lanes);
    const removedValues = selected
      .filter((r) => r.index >= 0 && r.index < (vals[r.lane]?.length ?? 0))
      .map((r) => vals[r.lane][r.index]);
    const patch = removeItems(current, lanes, selected);
    applyPatch(patch);
    revokeOrphans(removedValues, patch);
    setSelected([]);
  };

  const refusalText = (r: UploadRefusal): string =>
    r.reason === 'type'
      ? ru.mediaRefusedType(r.name)
      : r.reason === 'size'
        ? ru.mediaRefusedSize(r.name)
        : ru.mediaRefusedCapacity(r.name);

  /** Пачечная загрузка в полосу: план (отказы типа/размера/лимита — сразу,
   *  без сети), затем строго ПОСЛЕДОВАТЕЛЬНО существующим uploadImage —
   *  сервер принимает по одному; каждый успешный файл приземляется в полосы
   *  НЕМЕДЛЕННО отдельным addUploads-патчем, чтобы сбой N-го не терял
   *  уже загруженные N-1. Ошибка конкретного файла запоминается — и едем
   *  дальше. */
  const handleFiles = async (laneKey: string, files: File[]) => {
    if (files.length === 0 || uploading !== null) return;
    setActionNotice(null);

    const plan = planUploads(
      files.map((f) => ({ name: f.name, type: f.type, size: f.size })),
      frontmatterRef.current,
      lanes,
      laneKey,
    );
    const errors: string[] = plan.refused.map(refusalText);
    setUploadErrors((prev) => ({ ...prev, [laneKey]: [...errors] }));
    setUploading({ lane: laneKey, done: 0, total: plan.accepted.length });

    for (let i = 0; i < plan.accepted.length; i++) {
      const file = files[plan.accepted[i]];
      setUploading({ lane: laneKey, done: i + 1, total: plan.accepted.length });
      try {
        const { tempPath } = await uploadImage(file);
        const url = URL.createObjectURL(file);
        uploadCache.set(tempPath, { file, url });
        // План — совет на момент старта: пока пачка грузилась, места могло
        // не стать (другая пачка/действия). Приземление решает заново.
        const { patch, rejected } = addUploads(frontmatterRef.current, lanes, laneKey, [tempPath]);
        if (rejected > 0) {
          URL.revokeObjectURL(url);
          uploadCache.delete(tempPath);
          errors.push(ru.mediaRefusedCapacity(file.name));
          setUploadErrors((prev) => ({ ...prev, [laneKey]: [...errors] }));
        } else {
          applyPatch(patch);
        }
      } catch (err) {
        errors.push(
          ru.mediaUploadFailed(file.name, err instanceof Error ? err.message : String(err)),
        );
        setUploadErrors((prev) => ({ ...prev, [laneKey]: [...errors] }));
      }
    }
    setUploading(null);
  };

  const handleDrop = (laneKey: string) => (e: React.DragEvent) => {
    e.preventDefault();
    const source = dragSourceRef.current;
    const insert =
      dragOver?.lane === laneKey
        ? dragOver.insert
        : (lanesValue(frontmatterRef.current, lanes)[laneKey]?.length ?? 0);
    dragSourceRef.current = null;
    setDragOver(null);
    if (!source) return;
    setActionNotice(null);
    const plan = planDrop(lanes, source, laneKey, insert);
    if (plan.kind === 'reorder') {
      applyPatch(reorderInLane(frontmatterRef.current, lanes, plan.lane, plan.from, plan.to));
    } else if (plan.kind === 'move') {
      const { patch, rejected } = moveToLane(
        frontmatterRef.current,
        lanes,
        [source],
        plan.targetLane,
      );
      applyPatch(patch);
      if (rejected > 0) setActionNotice(ru.mediaMoveRejected(rejected));
    } else {
      return; // noop — выделение не трогаем
    }
    setSelected([]); // индексы сдвинулись
  };

  /** Кнопка «→ в …» панели: одиночная цель принимает ровно одну отметку не
   *  из себя самой; массив-цель — хоть что-то не из себя и хотя бы один
   *  свободный слот (частичный перенос разрешён — остаток честно отклонит
   *  moveToLane и скажет notice). */
  const moveDisabled = (target: LaneDef): boolean => {
    const outside = selected.filter((r) => r.lane !== target.key).length;
    if (target.kind === 'single') return outside !== 1;
    return outside === 0 || (values[target.key]?.length ?? 0) >= target.capacity;
  };

  /** Заголовок-счётчик: одиночная — имя файла или «Не выбрана», конечный
   *  массив — «N из M», бесконечный — просто N. */
  const laneCount = (lane: LaneDef): string => {
    const items = values[lane.key] ?? [];
    if (lane.kind === 'single') {
      const value = items[0];
      if (!value) return t('mediaLaneNotChosen');
      return uploadCache.get(value)?.file.name ?? value.split('/').pop() ?? value;
    }
    return Number.isFinite(lane.capacity)
      ? ru.mediaLaneCountOf(items.length, lane.capacity)
      : String(items.length);
  };

  const dirtyDot = (laneKey: string) =>
    JSON.stringify(frontmatter[laneKey] ?? null) !==
    JSON.stringify(savedFrontmatter[laneKey] ?? null) ? (
      <span className="inline-block size-1.5 shrink-0 rounded-full bg-primary" />
    ) : null;

  return (
    <div className="space-y-2.5">
      {lanes.map((lane) => {
        const items = values[lane.key] ?? [];
        const laneError = fieldErrors[`/${lane.key}`];
        const itemErrors = items
          .map((_, i) => fieldErrors[`/${lane.key}/${i}`])
          .filter((v): v is string => Boolean(v));
        const laneUploading = uploading?.lane === lane.key ? uploading : null;
        const batchErrors = uploadErrors[lane.key] ?? [];
        const isDragTarget = dragOver?.lane === lane.key;

        const tiles = items.map((value, i) => {
          const src = resolvePreview(value, uploadCache);
          const sel = isSelected(lane.key, i);
          return (
            <button
              key={`${i}:${value}`}
              type="button"
              className={cn('fd-media-tile', sel && 'fd-media-tile--selected')}
              aria-pressed={sel}
              title={value}
              draggable
              onClick={() => toggleTile(lane.key, i)}
              onDragStart={(e) => {
                dragSourceRef.current = { lane: lane.key, index: i };
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', value);
              }}
              onDragEnd={() => {
                dragSourceRef.current = null;
                setDragOver(null);
              }}
              onDragOver={(e) => {
                if (!dragSourceRef.current) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                const rect = e.currentTarget.getBoundingClientRect();
                const after = e.clientX - rect.left > rect.width / 2;
                const insert = insertIndexAt(i, after);
                setDragOver((prev) =>
                  prev?.lane === lane.key && prev.insert === insert
                    ? prev
                    : { lane: lane.key, insert },
                );
              }}
            >
              {src ? (
                <img loading="lazy" src={src} alt="" />
              ) : (
                <span className="fd-media-tile__noimg" aria-hidden="true" />
              )}
              {sel && (
                <span className="fd-media-tile__check" aria-hidden="true">
                  <Check className="size-4" />
                </span>
              )}
            </button>
          );
        });
        // Плейсхолдер позиции вставки — тонкая планка в потоке плиток.
        if (isDragTarget && dragOver) {
          tiles.splice(
            Math.max(0, Math.min(dragOver.insert, tiles.length)),
            0,
            <span key="placeholder" className="fd-media-lane__placeholder" aria-hidden="true" />,
          );
        }

        return (
          <div
            key={lane.key}
            className={cn('fd-media-lane', isDragTarget && 'fd-media-lane--dragover')}
            onDragOver={(e) => {
              // Fallback за пределами плиток: вставка в конец полосы.
              if (!dragSourceRef.current) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              setDragOver((prev) =>
                prev?.lane === lane.key ? prev : { lane: lane.key, insert: items.length },
              );
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(null);
            }}
            onDrop={handleDrop(lane.key)}
          >
            <h4 className="mb-2 flex items-center gap-1.5 text-[13.5px] font-medium text-foreground">
              {lane.label}
              {dirtyDot(lane.key)}
              <span className="overflow-hidden text-ellipsis whitespace-nowrap text-xs font-normal text-muted-foreground">
                {laneCount(lane)}
              </span>
            </h4>
            <div className="fd-media-lane__grid">
              {tiles.length > 0 ? (
                tiles
              ) : (
                <span className="text-xs text-muted-foreground">
                  {lane.kind === 'single' ? t('mediaLaneNotChosen') : t('mediaLaneEmpty')}
                </span>
              )}
              <label
                className={cn(
                  buttonVariants({ variant: 'ghost' }),
                  'fd-media-lane__upload cursor-pointer',
                  uploading && 'pointer-events-none opacity-45',
                )}
              >
                {laneUploading
                  ? ru.mediaUploadProgress(laneUploading.done, laneUploading.total)
                  : t('mediaUpload')}
                <input
                  className="fd-image-picker__input"
                  type="file"
                  multiple
                  // CMS-F24: без image/svg+xml — загрузка SVG запрещена осознанно
                  // (исполняемый XML, санитайзера нет), и предлагать
                  // клиенту заведомо отказной формат незачем. Это
                  // подсказка диалогу, а не защита: отказ на сервере остаётся.
                  accept="image/png,image/jpeg,image/webp"
                  disabled={uploading !== null}
                  onChange={(e) => {
                    // CMS-F23: КОПИЮ списка снимаем ДО сброса значения.
                    // `e.target.files` — живая ссылка на сам инпут, а не
                    // снимок: присваивание `value = ''` опустошает её же,
                    // и раньше в handleFiles приезжал пустой список —
                    // выбор файлов не делал ровно ничего и молча.
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = '';
                    void handleFiles(lane.key, files);
                  }}
                />
              </label>
            </div>
            {laneError && <p className="mt-1.5 text-xs text-status-error">{laneError}</p>}
            {itemErrors.map((msg, i) => (
              <p key={i} className="mt-1.5 text-xs text-status-error">
                {msg}
              </p>
            ))}
            {batchErrors.map((msg, i) => (
              <p key={i} className="mt-1.5 text-xs text-status-error">
                {msg}
              </p>
            ))}
          </div>
        );
      })}

      {actionNotice && <p className="text-xs text-status-error">{actionNotice}</p>}

      {selected.length > 0 && (
        <div className="sticky bottom-2 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3 shadow-[0_-2px_10px_rgba(0,0,0,0.08)]">
          <span className="text-[13px] font-semibold text-foreground">
            {ru.mediaSelected(selected.length)}
          </span>
          {lanes.map((target) => (
            <Button
              key={target.key}
              type="button"
              variant="outline"
              size="sm"
              disabled={moveDisabled(target)}
              onClick={() => handleMove(target.key)}
            >
              {ru.mediaMoveTo(target.label)}
            </Button>
          ))}
          <Button type="button" variant="destructive" size="sm" onClick={handleRemove}>
            {t('mediaRemove')}
          </Button>
          <span className="flex-1" />
          <Button type="button" variant="ghost" size="sm" onClick={() => setSelected([])}>
            {t('mediaClearSelection')}
          </Button>
        </div>
      )}
    </div>
  );
}
