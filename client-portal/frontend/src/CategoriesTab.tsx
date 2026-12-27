import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Loader2, Redo2, Undo2 } from 'lucide-react';
import { Badge, Button, cn } from '@fd/uikit';
import {
  fetchCollection,
  saveCollection,
  publishCollection,
  type EntrySummary,
  type JsonSchemaDef,
  type ApiError,
} from './api';
import { applyPathEdit } from './overlay-bridge';
import { FieldInput, blankItem, nextId, type UploadCache } from './SchemaForm';
import { buildCategoryOptions } from './lib/category-options';
import { itemKey, newItemKey } from './lib/item-key';
import { nextIdFromTitle, titleFieldOf } from './lib/auto-id';
import {
  buildCategoryTree,
  categoryIndexesFromErrorPaths,
  describeCategoryErrors,
  type CategoryTreeNode,
} from './lib/category-tree';
import {
  catalogConfirmClassName,
  catalogPaneHiddenOnMobileClassName,
  catalogPaneListClassName,
  catalogPaneMainClassName,
  catalogSplitClassName,
} from './lib/catalog-split-classes';
import { useHistory } from './use-history';
import type { StatusKind } from './ProductForm';
import { t, ru } from './i18n';

/**
 * Вкладка «Категории» каталога (каталог-UX A5, спека D5) — лёгкая замена
 * прежнего моста «категории через весь Editor»: тот экран грузил ВСЕ
 * коллекции батчем (~19 штук), sitemap и встраивал сайт в предпросмотр —
 * отсюда жалоба «категории грузятся долго». Эта вкладка грузит ровно ОДИН
 * fetchCollection('categories'); список товаров для счётчиков дерева
 * приходит пропсом `entries` — он уже загружен и кэширован в CatalogLayout
 * (drift-guard: __tests__/categories-tab.test.ts).
 *
 * Слева — дерево категорий (2 уровня, lib/category-tree.ts: счётчики
 * товаров по category-полю, «Без категории» для битых ссылок), справа —
 * карточка выбранной категории на существующих ветках SchemaForm/FieldInput.
 * Id-механика новой категории перенесена из Editor БЕЗ изменений: те же
 * пропсы isNewItem/takenIds/onIdProblemChange (вся хрупкая часть — idDraft и
 * C1-ref — живёт внутри самого FieldInput), тот же аккумулятор
 * `idProblemKeys` с тем же ключом, что и React-key (`new:${idx}` → `id:<id>`
 * после первого сохранения — одноразовый remount). Оба ключа строит
 * `lib/item-key.ts`: пространства разведены двоеточием, потому что `new-3`
 * — законный id и раньше сталкивался с ключом новой строки №3 (§5.3).
 *
 * Черновиковая механика — минимальный перенос Editor'а для ОДНОЙ коллекции:
 * dirty здесь ВЫЧИСЛЯЕТСЯ (JSON-сравнение value/savedValue — как isDirty в
 * CatalogLayout), pending — булево `hasDraft` с загрузки, true после save,
 * false после publish. Кнопки-состояния как в Editor: правка → «Сохранить»
 * активна → после сохранения активно «Опубликовать»; обе блокируются
 * id-проблемами (M6). publishCollection сам триггерит redeploy на сервере
 * (см. routes/content.ts) — вкладке остаётся только дёрнуть `onPublished`
 * (pollBuildStatus слоя: баннер сборки — page-level в CatalogLayout, он
 * виден и после ухода со вкладки).
 *
 * Undo/redo: use-history на значении коллекции — reset при загрузке и после
 * publish (правило из шапки use-history.ts; suppressNextRef в reset НЕ
 * добавлять). Cmd/Ctrl+Z / Cmd/Ctrl+Shift+Z — window-слушатель на время
 * жизни вкладки (Editor на этом роуте не смонтирован, конфликта нет).
 *
 * Несохранённые правки уходят в единый dirty-guard роутера: `onDirtyChange`
 * → categoriesDirty в CatalogLayout → dirtyRef (use-route.ts), с репортом
 * false при размонтировании.
 */
export function CategoriesTab({
  entries,
  switcher,
  onDirtyChange,
  onCategoriesValue,
  onPublished,
}: {
  /** Листинг товаров из CatalogLayout — ТОЛЬКО для счётчиков дерева. */
  entries: EntrySummary[];
  /** Переключатель «Товары | Категории» — рендерится слоем, чтобы шапка
   *  левой панели была одна на оба режима каталога. */
  switcher: ReactNode;
  /** Репорт «есть несохранённое» → categoriesDirty слоя → dirtyRef роутера. */
  onDirtyChange?: (hasUnsaved: boolean) => void;
  /** Свежая value категорий (после загрузки и каждого успешного save) —
   *  слой синхронизирует ей свой `categoriesValue` (пикеры/группировка). */
  onCategoriesValue?: (value: unknown) => void;
  /** Успешный publish с запущенной пересборкой → pollBuildStatus слоя. */
  onPublished?: () => void;
}) {
  const [itemSchema, setItemSchema] = useState<JsonSchemaDef | null>(null);
  const [value, setValue] = useState<unknown>(undefined);
  // Последний известный сохранённый снапшот — та же роль, что у
  // savedValues Editor'а / savedFormFrontmatter CatalogLayout'а.
  const [savedValue, setSavedValue] = useState<unknown>(undefined);
  // Черновик уже лежит на сервере и ждёт публикации (hasDraft / после save).
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Выбор карточки — ИНДЕКС в массиве категорий, не id: id новой категории
  // меняется под руками при вводе (idDraft, SchemaForm), индекс — нет.
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);

  /** Открыть первую категорию, к которой относится ошибка (CMS-F26). */
  function focusFirstErroredCategory(paths: readonly string[]): void {
    const [first] = categoryIndexesFromErrorPaths(paths);
    if (first !== undefined) setSelectedIdx(first);
  }
  const [status, setStatus] = useState<string | null>(null);
  const [statusKind, setStatusKind] = useState<StatusKind | null>(null);
  // Как statusIsValidationSummary Editor'а: пока true, строка статуса — ЖИВОЙ
  // счётчик ошибок (падает по мере исправления), а не текст момента отказа.
  const [statusIsValidation, setStatusIsValidation] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const valueRef = useRef(value);
  valueRef.current = value;
  // §5.3: трогал ли клиент поле id ТЕКУЩЕЙ карточки руками. Пока нет — id
  // новой категории следует за её именем (см. onFieldEdit и lib/auto-id.ts).
  // Сбрасывается на каждой смене выбранной карточки: у другой записи своя
  // история. Ref, а не state — на рендер это не влияет.
  const idTouchedRef = useRef(false);
  // Колбэки слоя — в ref'ах: load-эффект и unmount-cleanup не должны
  // перезапускаться/промахиваться из-за смены идентичности пропсов.
  const onCategoriesValueRef = useRef(onCategoriesValue);
  onCategoriesValueRef.current = onCategoriesValue;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onPublishedRef = useRef(onPublished);
  onPublishedRef.current = onPublished;

  // Свой кэш выбранных-но-неопубликованных картинок (если схема категорий
  // когда-нибудь получит image-поле) — НЕ общий с формой товара: у того кэша
  // свои точки release (openCreate/openEdit/backToList), живущие в чужом
  // жизненном цикле. Правило revoke — как у Editor: всё при размонтировании.
  const uploadCacheRef = useRef<UploadCache>(new Map());
  useEffect(() => {
    return () => {
      for (const entry of uploadCacheRef.current.values()) URL.revokeObjectURL(entry.url);
      uploadCacheRef.current.clear();
    };
  }, []);

  // M6 (перенос из Editor без изменений): id-проблемы видимых новых записей;
  // ключ — тот же, что и React-key карточки (lib/item-key.ts). Здесь смонтирована
  // максимум одна карточка, но контракт (Set + ключ) сохранён 1:1 — C1-ref в
  // FieldInput рассчитан именно на него.
  const [idProblemKeys, setIdProblemKeys] = useState<Set<string>>(new Set());
  const reportIdProblem = useCallback((key: string, hasProblem: boolean) => {
    setIdProblemKeys((prev) => {
      const already = prev.has(key);
      if (hasProblem === already) return prev;
      const next = new Set(prev);
      if (hasProblem) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // Undo/redo: применение снапшота = обычная правка (замена value + сброс
  // теперь индекс-нестабильных ошибок) — applyHistorySnapshot Editor'а без
  // реседа предпросмотра (вкладка сайт не встраивает). dirty пересчитается сам.
  const applySnapshot = useCallback((v: unknown) => {
    setValue(v);
    setFieldErrors({});
  }, []);
  const history = useHistory(value, applySnapshot);
  const historyRef = useRef(history);
  historyRef.current = history;

  // Cmd/Ctrl+Z / +Shift — на время жизни вкладки (см. одноимённый эффект
  // Editor.tsx: форменный стек полезнее пер-инпутного нативного undo).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      e.preventDefault();
      if (e.shiftKey) historyRef.current.redo();
      else historyRef.current.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ЕДИНСТВЕННАЯ загрузка вкладки (спека D5): один fetchCollection — ни
  // батча всех коллекций, ни sitemap, ни встраивания сайта (то, что делало
  // прежний экран категорий медленным). Схема приходит тем же ответом
  // (CollectionData.schema === itemSchema коллекции, см. routes/content.ts),
  // так что и fetchSchema не нужен.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const data = await fetchCollection('categories');
      if (cancelled) return;
      const v = data.value ?? [];
      setItemSchema(data.schema);
      setValue(v);
      setSavedValue(v);
      setPending(data.hasDraft);
      // Правило use-history: загрузка — новый baseline (иначе первый же
      // debounce-push положил бы загруженное значение ПОВЕРХ undefined и
      // Cmd+Z «отменял» бы загрузку).
      historyRef.current.reset(v);
      onCategoriesValueRef.current?.(v);
    })()
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Dirty вычисляется, не отмечается (паттерн isDirty CatalogLayout'а):
  // undo до сохранённого состояния честно гасит и кнопку, и guard.
  const dirty = JSON.stringify(value) !== JSON.stringify(savedValue);
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);
  // Размонтирование вкладки (уход с роута сквозь guard) обязано списать
  // categoriesDirty слоя — иначе мёртвый флаг дал бы ложный confirm.
  useEffect(() => {
    return () => onDirtyChangeRef.current?.(false);
  }, []);

  const tree = useMemo(() => buildCategoryTree(value, entries), [value, entries]);

  const arrayValue: unknown[] = Array.isArray(value) ? value : [];
  const selectedItem =
    selectedIdx !== null && selectedIdx < arrayValue.length
      ? (arrayValue[selectedIdx] as Record<string, unknown>)
      : undefined;
  const selectedItemId =
    typeof selectedItem?.['id'] === 'string' ? (selectedItem['id'] as string) : null;

  // Снапшот сохранённых id — тот же round-2 приём, что в array-ветке Editor:
  // isNew/key считаются от членства в savedIds, не от .find() по живому id.
  const savedIds = useMemo(
    () =>
      new Set(
        Array.isArray(savedValue)
          ? (savedValue as unknown[])
              .map((si) => (si as { id?: string }).id)
              .filter((id): id is string => typeof id === 'string')
          : [],
      ),
    [savedValue],
  );

  /**
   * §5.3: id НОВОЙ категории подхватывает её имя транслитом («Фурнитура» →
   * `furnitura`), пока клиент не тронул поле id руками. Раньше предлагался
   * машинный `categories-4` — и уезжал в маршруты сайта и в `parent` других
   * категорий, переживая всё остальное. Решает `lib/auto-id.ts`; здесь только
   * подача фактов: какое поле считается именем, что уже занято, трогали ли id.
   *
   * Оба edit'а идут ОДНИМ функциональным обновлением: id считается от того же
   * массива, в котором уже лежит новое имя.
   */
  function onFieldEdit(itemId: string | null, fieldPath: string, v: unknown) {
    if (fieldPath === 'id') idTouchedRef.current = true;
    setValue((prev: unknown) => {
      const next = applyPathEdit(
        'array',
        prev,
        { collection: 'categories', itemId, field: fieldPath },
        v,
      );

      const titleField = titleFieldOf(itemSchema?.properties);
      if (!titleField || fieldPath !== titleField) return next;

      const arr = Array.isArray(next) ? (next as Array<Record<string, unknown>>) : [];
      const candidate = nextIdFromTitle({
        isNew: itemId === null || !savedIds.has(itemId),
        idTouched: idTouchedRef.current,
        collection: 'categories',
        currentId: itemId,
        title: v,
        takenIds: new Set(
          arr
            .map((it) => it['id'])
            .filter((id): id is string => typeof id === 'string' && id !== itemId),
        ),
      });
      if (!candidate) return next;

      return applyPathEdit(
        'array',
        next,
        { collection: 'categories', itemId, field: 'id' },
        candidate,
      );
    });
  }

  function clearFieldError(path: string) {
    setFieldErrors((fe) => {
      if (!(path in fe)) return fe;
      const next = { ...fe };
      delete next[path];
      return next;
    });
  }

  function addCategory() {
    if (!itemSchema) return;
    const arr = Array.isArray(valueRef.current) ? (valueRef.current as unknown[]) : [];
    const existingIds = arr.map((it) => (it as { id?: string }).id ?? '');
    const id = nextId('categories', existingIds);
    const item = blankItem(itemSchema, id);
    setValue([...arr, item]);
    // Вставка сдвигает индексы instancePath'ов — сброс целиком, как addItem
    // Editor'а; сервер перевалидирует на следующем save/publish.
    setFieldErrors({});
    setSelectedIdx(arr.length);
    setConfirmingDelete(false);
    // Новая карточка — id ещё машинный и ничей: пусть подхватит имя (§5.3).
    idTouchedRef.current = false;
  }

  function removeSelected() {
    if (selectedIdx === null) return;
    const arr = Array.isArray(valueRef.current) ? (valueRef.current as unknown[]) : [];
    setValue(arr.filter((_, i) => i !== selectedIdx));
    // Удаление сдвигает индексы — тот же сброс, что в removeItem Editor'а.
    setFieldErrors({});
    setSelectedIdx(null);
    setConfirmingDelete(false);
  }

  async function handleSave() {
    if (!dirty || idProblemKeys.size > 0 || busy) return;
    setBusy(true);
    setStatusIsValidation(false);
    setStatus(t('saving'));
    setStatusKind(null);
    // Снапшот отправляемого — как valueToSave в handleSave Editor'а: если
    // клиент продолжит печатать во время await, dirty (сравнение с ЭТИМ
    // снапшотом) честно останется true.
    const valueToSave = valueRef.current;
    try {
      await saveCollection('categories', valueToSave);
      setSavedValue(valueToSave);
      setPending(true);
      setFieldErrors({});
      setStatus(t('draftSaved'));
      setStatusKind('success');
      // Пикеры и группировка слоя видят то же, что вернул бы свежий
      // fetchCollection (сервер отдаёт черновик при hasDraft).
      onCategoriesValueRef.current?.(valueToSave);
    } catch (err) {
      const fields = (err as ApiError)?.fields;
      if (fields && fields.length > 0) {
        setFieldErrors(Object.fromEntries(fields.map((f) => [f.path, f.message])));
        setStatus(ru.fieldsToFix(fields.length));
        setStatusKind('error');
        setStatusIsValidation(true);
        // CMS-F26: справа всегда одна карточка, и сообщение под полем видно,
        // только если открыта именно провинившаяся категория. Открываем её
        // сами — иначе единственный способ найти помеченное поле был перебрать
        // дерево кликами.
        focusFirstErroredCategory(fields.map((f) => f.path));
      } else {
        setStatus(ru.saveError(err instanceof Error ? err.message : String(err)));
        setStatusKind('error');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handlePublish() {
    if (!pending || dirty || idProblemKeys.size > 0 || busy) return;
    setBusy(true);
    setStatusIsValidation(false);
    setStatus(t('publishing'));
    setStatusKind(null);
    try {
      const result = await publishCollection('categories');
      setPending(false);
      setFieldErrors({});
      // Publish не меняет контент (переносит уже сохранённый черновик) —
      // savedValue выравнивается защитно, как в handlePublish Editor'а.
      setSavedValue(valueRef.current);
      // Правило use-history: publish — новый baseline; undo за него лишь
      // заново пачкал бы уже опубликованное состояние.
      historyRef.current.reset(valueRef.current);
      if (result.redeployError) {
        setStatus(ru.publishedNoRedeploy(result.redeployError));
        setStatusKind('warning');
      } else {
        setStatus(t('catalogPublished'));
        setStatusKind('success');
        // Пересборка запущена сервером — прогресс показывает page-level
        // баннер слоя (pollBuildStatus), он переживает уход со вкладки.
        onPublishedRef.current?.();
      }
    } catch (err) {
      const fields = (err as ApiError)?.fields;
      if (fields && fields.length > 0) {
        setFieldErrors(Object.fromEntries(fields.map((f) => [f.path, f.message])));
        setStatus(ru.fieldsToFix(fields.length));
        setStatusKind('error');
        setStatusIsValidation(true);
        // CMS-F26: справа всегда одна карточка, и сообщение под полем видно,
        // только если открыта именно провинившаяся категория. Открываем её
        // сами — иначе единственный способ найти помеченное поле был перебрать
        // дерево кликами.
        focusFirstErroredCategory(fields.map((f) => f.path));
      } else {
        setStatus(ru.publishError(err instanceof Error ? err.message : String(err)));
        setStatusKind('error');
      }
    } finally {
      setBusy(false);
    }
  }

  // Живой счётчик ошибок вместо текста момента отказа — displayedStatus
  // Editor'а в миниатюре (одна коллекция — без разреза по имени).
  const errorCount = Object.keys(fieldErrors).length;
  const displayedStatus = statusIsValidation
    ? errorCount > 0
      ? // CMS-F26: называем категории по именам — «Исправьте поля: 1» не
        // говорило, куда смотреть, а на экране всегда одна карточка.
        (describeCategoryErrors(arrayValue, Object.keys(fieldErrors)) ?? ru.fieldsToFix(errorCount))
      : null
    : status;

  // Найти узел выбранной категории — для предупреждений в confirm-тексте
  // удаления (подкатегории осиротеют, товары уйдут в «Без категории»).
  const selectedNode: CategoryTreeNode | undefined = useMemo(() => {
    if (selectedIdx === null) return undefined;
    for (const root of tree.roots) {
      if (root.index === selectedIdx) return root;
      for (const child of root.children) if (child.index === selectedIdx) return child;
    }
    return undefined;
  }, [tree, selectedIdx]);

  const renderTreeItem = (node: CategoryTreeNode, isChild: boolean) => (
    <button
      key={`${node.index}`}
      type="button"
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-foreground hover:bg-primary/10',
        isChild && 'pl-8',
        node.index === selectedIdx && 'bg-primary/10 font-semibold text-primary',
      )}
      onClick={() => {
        setSelectedIdx(node.index);
        // Другая карточка — своя история правок id (§5.3, onFieldEdit).
        idTouchedRef.current = false;
        setConfirmingDelete(false);
      }}
    >
      <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
        {node.name || t('catalogCategoryUnnamed')}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">{node.count}</span>
    </button>
  );

  if (loading) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background text-muted-foreground">
        <Loader2 className="size-8 animate-spin" />
        <span className="text-sm">{t('appLoading')}</span>
      </div>
    );
  }

  if (loadError || !itemSchema) {
    return (
      <div className={catalogSplitClassName}>
        <div className={catalogPaneListClassName}>
          {switcher}
          <p className="p-4 text-sm text-status-error">
            {t('catalogCategoriesLoadError')}
            {loadError ? `: ${loadError}` : ''}
          </p>
        </div>
        <div className={catalogPaneMainClassName} />
      </div>
    );
  }

  const isNew = selectedItemId === null || !savedIds.has(selectedItemId);
  const savedItem =
    !isNew && Array.isArray(savedValue)
      ? (savedValue as unknown[]).find((si) => (si as { id?: string }).id === selectedItemId)
      : undefined;
  // Все ЧУЖИЕ id коллекции — guard takenIds ветки id (см. SchemaForm).
  const takenIds = new Set(
    arrayValue
      .map((it) => (it as { id?: string }).id)
      .filter((id): id is string => typeof id === 'string' && id !== selectedItemId),
  );

  return (
    <div className={catalogSplitClassName}>
      <div
        className={cn(catalogPaneListClassName, selectedItem && catalogPaneHiddenOnMobileClassName)}
      >
        {switcher}
        <div className="flex items-center gap-3">
          <Button onClick={addCategory}>{t('catalogCategoryAdd')}</Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={history.undo}
            disabled={!history.canUndo}
            title={t('undoTitle')}
          >
            <Undo2 />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={history.redo}
            disabled={!history.canRedo}
            title={t('redoTitle')}
          >
            <Redo2 />
          </Button>
        </div>

        {tree.roots.length === 0 && (
          <p className="mt-3.5 text-xs leading-normal text-muted-foreground">
            {t('catalogCategoriesEmpty')}
          </p>
        )}
        <nav className="mt-2 space-y-0.5">
          {tree.roots.map((root) => (
            <div key={`${root.index}`}>
              {renderTreeItem(root, false)}
              {root.children.map((child) => renderTreeItem(child, true))}
            </div>
          ))}
          {tree.uncategorizedCount > 0 && (
            <div className="flex items-center gap-2 px-2.5 py-2 text-sm text-muted-foreground">
              <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                {t('catalogUncategorized')}
              </span>
              <span className="shrink-0 text-xs">{tree.uncategorizedCount}</span>
            </div>
          )}
        </nav>

        {displayedStatus && (
          <p
            className={cn(
              'mt-3 text-xs text-muted-foreground',
              statusKind === 'error' && 'text-status-error',
              statusKind === 'warning' && 'text-status-warning',
              statusKind === 'success' && 'text-status-success',
            )}
          >
            {displayedStatus}
          </p>
        )}
        <div className="mt-3 flex gap-2">
          <Button
            variant="outline"
            className="flex-1"
            onClick={() => void handleSave()}
            disabled={!dirty || idProblemKeys.size > 0 || busy}
          >
            {t('save')}
          </Button>
          <Button
            className="flex-1"
            onClick={() => void handlePublish()}
            disabled={!pending || dirty || idProblemKeys.size > 0 || busy}
            title={dirty ? t('saveFirst') : undefined}
          >
            {t('publish')}
          </Button>
        </div>
      </div>

      <div
        className={cn(
          catalogPaneMainClassName,
          !selectedItem && catalogPaneHiddenOnMobileClassName,
        )}
      >
        {selectedItem === undefined ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center">
            <p className="text-xs leading-normal text-muted-foreground">
              {t('catalogCategoryPickHint')}
            </p>
          </div>
        ) : (
          // Тот же ключ-приём, что в array-ветке Editor (I2/round-2):
          // `new-${idx}` пока запись не сохранена (живой ввод id не должен
          // ремоунтить поддерево на каждый символ), настоящий id — после;
          // одноразовый remount при первом успешном save ожидаем (idDraft).
          <div className="max-w-[560px]" key={itemKey(isNew, selectedIdx, selectedItemId)}>
            <div className="mb-3 flex items-center gap-2.5">
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setSelectedIdx(null);
                  setConfirmingDelete(false);
                }}
              >
                <ArrowLeft />
                {t('catalogBackToCategories')}
              </Button>
              {isNew && <Badge variant="outline">{t('newRecordBadge')}</Badge>}
            </div>
            {Object.entries(itemSchema.properties ?? {}).map(([field, def]) => (
              <FieldInput
                key={field}
                name={field}
                def={def}
                value={selectedItem[field]}
                savedValue={(savedItem as Record<string, unknown> | undefined)?.[field]}
                onChange={(fieldPath, v) => {
                  onFieldEdit(selectedItemId, fieldPath, v);
                }}
                parentPath={`/${selectedIdx}`}
                required={(itemSchema.required ?? []).includes(field)}
                fieldErrors={fieldErrors}
                onClearError={clearFieldError}
                uploadCache={uploadCacheRef.current}
                // B1: кандидаты в родители — только корни, без самого себя
                // (перенос optionsForItem Editor'а).
                categoryOptions={buildCategoryOptions(value, {
                  mode: 'parent',
                  excludeId: selectedItemId ?? undefined,
                })}
                isNewItem={isNew}
                takenIds={takenIds}
                onIdProblemChange={
                  isNew
                    ? (hasProblem) => reportIdProblem(newItemKey(selectedIdx), hasProblem)
                    : undefined
                }
              />
            ))}
            {!confirmingDelete ? (
              <Button
                variant="destructive"
                className="mt-6"
                onClick={() => setConfirmingDelete(true)}
              >
                {t('catalogCategoryDelete')}
              </Button>
            ) : (
              // Двухшаговое подтверждение (паттерн ProductForm; браузерным
              // confirm владеет только route-guard — инвариант A2).
              // Предупреждаем, но НЕ блокируем: сервер и сборка сайта
              // валидируют сами.
              <div className={catalogConfirmClassName}>
                <p className="mb-2.5 text-sm">
                  {ru.categoryDeleteConfirm(selectedNode?.name || t('catalogCategoryUnnamed'))}
                  {selectedNode && selectedNode.children.length > 0 && (
                    <> {ru.categoryDeleteChildrenWarning(selectedNode.children.length)}</>
                  )}
                  {selectedNode && selectedNode.count > 0 && (
                    <> {ru.categoryDeleteProductsWarning(selectedNode.count)}</>
                  )}
                </p>
                <div className="flex gap-2">
                  <Button onClick={removeSelected}>{t('catalogDelete')}</Button>
                  <Button variant="outline" onClick={() => setConfirmingDelete(false)}>
                    {t('catalogCancel')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
