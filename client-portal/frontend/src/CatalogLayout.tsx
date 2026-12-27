import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button, Tabs, TabsList, TabsTrigger, cn } from '@fd/uikit';
import {
  fetchMe,
  fetchSchema,
  fetchCollection,
  listEntries,
  readEntry,
  saveEntry,
  deleteEntry,
  fetchDeployStatus,
  type MeInfo,
  type SchemaDoc,
  type EntriesListContract,
  type EntrySummary,
  type EntryDetail,
  type EntryWriteResult,
  type ApiError,
} from './api';
import { blankItem, type UploadCache } from './SchemaForm';
import { buildCategoryOptions } from './lib/category-options';
import { hasCategoriesRef, hasProperty } from './lib/collection-caps';
import { entryFormActions, missingRequiredFields } from './lib/entry-form-actions';
import { buildEntryUrl, isForkCategory } from './lib/entry-url';
import {
  catalogPaneHiddenOnMobileClassName,
  catalogPaneListClassName,
  catalogPaneMainClassName,
  catalogSplitClassName,
} from './lib/catalog-split-classes';
import { POLL_DELAYS_MS } from './lib/poll-backoff';
import type { Route } from './lib/route';
import { CatalogList } from './CatalogList';
import { CategoriesTab } from './CategoriesTab';
import { ProductForm, type StatusKind } from './ProductForm';
import { prefetchedOr, catalogListKey, collectionKey, entryKey } from './lib/prefetch';
import { t, ru } from './i18n';

type Screen = 'list' | 'form';

/** Каталожные роуты, которые обслуживает этот экран (A2, каталог-UX). С A5
 *  сюда входит и `catalog-categories` — вкладка «Категории»
 *  (CategoriesTab.tsx) вместо прежнего временного моста через Editor. */
export type CatalogRoute = Extract<
  Route,
  { kind: 'catalog-list' | 'catalog-new' | 'catalog-entry' | 'catalog-categories' }
>;

/**
 * Двухпанельная оболочка каталога (каталог-UX A3, спека D2) — наследник
 * CatalogPage.tsx, разобранного на CatalogLayout (этот файл: данные и вся
 * хрупкая машина состояний) + CatalogList.tsx (тулбар и группы, слева) +
 * ProductForm.tsx (форма товара, справа). Список НЕ размонтируется при
 * открытой форме; < 900px — одна колонка (Tailwind-брейкпоинт
 * `max-[900px]:` из lib/catalog-split-classes.ts, поставка 3 таск 3 —
 * заменил прежний `data-pane`-атрибут из styles.css, который таск 4
 * удалил). Оба дочерних компонента презентационные: ни одна точка сброса
 * и ни одно recovery-состояние из них не управляется.
 *
 * The catalog is a distinct namespace from Editor.tsx's `collections`
 * sidebar, since `entries` (one Markdown file per item, addressed by slug)
 * needs a list + item-editor UI that a JSON-array collection's flat item
 * stack doesn't fit: grouping by category, a search box, and slug-based CRUD
 * instead of array-index CRUD.
 *
 * A2 (каталог-UX): какой под-экран открыт, диктует hash-роут — `route` проп
 * плюс route-эффект ниже (см. его комментарий): 'catalog-new' → openCreate,
 * 'catalog-entry' → openEdit(slug), 'catalog-list' → backToList. Внутреннее
 * состояние `screen` ('list' | 'form') осталось как БЫЛО — оно по-прежнему
 * владеет хрупкими сбросами (poll-generation, uploadCache,
 * recovery-состояния); роут лишь говорит, куда переходить. Все внутренние
 * кнопки переходов зовут `navigate` (через hashchange-guard в use-route.ts —
 * единственную точку confirm'а), а сами openCreate/openEdit/backToList
 * вызываются только из route-эффекта. `replace` — для служебных
 * переписываний URL без истории и без guard'а: new→slug после первого
 * сохранения, откат на список при битом deep-link / после делит-recovery.
 */
export function CatalogLayout({
  route,
  navigate,
  replace,
  onDirtyChange,
}: {
  route: CatalogRoute;
  navigate: (route: Route) => void;
  replace: (route: Route) => void;
  /** Репорт «есть несохранённое» в App → dirtyRef роутера (use-route.ts) —
   *  тот же контракт, что у Editor.tsx. Optional по той же причине. */
  onDirtyChange?: (hasUnsaved: boolean) => void;
}) {
  const collectionName = route.collection;
  const [me, setMe] = useState<MeInfo | null>(null);
  const [schema, setSchema] = useState<SchemaDoc | null>(null);
  const [categoriesValue, setCategoriesValue] = useState<unknown>(undefined);
  const [entries, setEntries] = useState<EntrySummary[] | null>(null);
  const [listContract, setListContract] = useState<EntriesListContract | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [screen, setScreen] = useState<Screen>('list');
  const [formLoading, setFormLoading] = useState(false);
  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  // `null` covers TWO distinct "no usable sha" cases: create mode (nothing
  // to conflict with yet — `editingSlug === null` is what actually gates
  // whether it's sent, see `submit`) and, since the split-try fix below,
  // "we just committed successfully but the confirmation re-read failed, so
  // whatever sha we had before is now stale and must not be reused" (see
  // `staleAfterSave`).
  const [entrySha, setEntrySha] = useState<string | null>(null);
  const [formFrontmatter, setFormFrontmatter] = useState<Record<string, unknown>>({});
  const [savedFormFrontmatter, setSavedFormFrontmatter] = useState<Record<string, unknown>>({});
  const [formBody, setFormBody] = useState('');
  // H1 (deep-hunt): the body's own last-known-saved snapshot — needed
  // alongside `savedFormFrontmatter` so `isDirty` below can tell "the body
  // textarea has unsaved edits" apart from "nothing changed", the same way
  // `savedFormFrontmatter` already does for every other field. Set at every
  // point `savedFormFrontmatter` is (openCreate/openEdit/backToList/
  // reloadEntryIntoForm/loadFreshVersion) — kept in lockstep on purpose,
  // since both together are what "saved" means for this form.
  const [savedFormBody, setSavedFormBody] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formPending, setFormPending] = useState(false);
  const [formStatus, setFormStatus] = useState<string | null>(null);
  const [formStatusKind, setFormStatusKind] = useState<StatusKind | null>(null);
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // True right after a save whose commit landed but whose confirmation
  // re-read (see `reloadEntryIntoForm`) failed — the form's `entrySha` was
  // cleared to `null` in that case, so a further Save/Publish would either
  // 400 SHA_REQUIRED or (worse, if `editingSlug` were somehow still null)
  // fire a second CREATE. Blocks Save/Publish until "Обновить" successfully
  // re-reads the entry; Delete is deliberately NOT blocked by this — it
  // addresses the entry by slug, and the sha it now sends (§5.3) is only an
  // "I saw this version" assertion: `null` simply omits it and deletes by slug
  // exactly as before, so this state can't corrupt a delete either.
  const [staleAfterSave, setStaleAfterSave] = useState(false);
  // I3 (final review): a 409 CONFLICT must NOT silently overwrite whatever
  // the client has typed — unlike `staleAfterSave` (a save that already
  // landed), this is a save that was REJECTED, so the client's in-progress
  // edits are the only copy that exists of them. `true` blocks Save/Publish
  // (resubmitting the same stale sha would just 409 again) until the client
  // explicitly clicks "Загрузить свежую версию" (`loadFreshVersion`), which
  // is the only thing allowed to overwrite the form.
  const [conflictPending, setConflictPending] = useState(false);
  // Round-2 (post-review): the record is gone entirely — `loadFreshVersion`
  // hit a 404, so there is no "fresh version" to load and the client's
  // pending edits are unrecoverable. Distinct from `conflictPending` (still
  // has SOMETHING to reconcile with) — only "К списку" is offered here, not
  // a retry. `submit`/`loadFreshVersion` never set this alongside
  // `conflictPending` or `staleAfterSave` (see ProductForm's render, which
  // relies on at most one of the three ever being true at once).
  const [deletedElsewhere, setDeletedElsewhere] = useState(false);
  // Deep-hunt M4: a DELETE that 409s (the record changed under the client
  // between opening the form and clicking Delete) — distinct from
  // `conflictPending` (a rejected SAVE, where the client's typed edits are
  // worth keeping) since a delete carries no edits to preserve; the only
  // useful recovery is refreshing the list and going back to it.
  const [deleteConflictPending, setDeleteConflictPending] = useState(false);
  // Deep-hunt M5: `openEdit`'s own read failure, scoped to the LIST pane
  // instead of the page-wide `loadError` — the old behaviour set `loadError`
  // there, which the render below treats as "the whole screen failed to
  // load" and hides BOTH the list and the form, leaving no way back (no
  // retry, no navigation) even though `screen` never actually left 'list' in
  // the first place (`setScreen('form')` only runs on a SUCCESSFUL read).
  // `loadError` stays reserved for the initial mount's own load failure.
  const [openEditError, setOpenEditError] = useState<string | null>(null);
  // A3 (каталог-UX): свёрнутые группы списка — по ключу группы (id категории
  // либо '__none__' для «Без категории»). Живёт здесь, а не в CatalogList,
  // чтобы состояние сворачивания переживало любые перерисовки панелей;
  // сознательно НЕ персистится (спека D2: state в памяти).
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());
  const toggleGroup = useCallback((key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  // Deep-hunt H1: whether the form has edits that aren't on GitHub yet —
  // compared against the "last known saved" snapshots (`savedFormFrontmatter`/
  // `savedFormBody`), which openCreate/openEdit/backToList/reloadEntryIntoForm/
  // loadFreshVersion all keep in sync with whatever's actually persisted.
  // Recomputed every render (cheap: two small objects/strings) rather than
  // memoized — same "no memo needed" reasoning as `currentCategoryId` below.
  const isDirty =
    JSON.stringify(formFrontmatter) !== JSON.stringify(savedFormFrontmatter) ||
    formBody !== savedFormBody;
  // A5 (каталог-UX): несохранённые правки вкладки «Категории» — репортит
  // CategoriesTab через свой onDirtyChange (false при размонтировании), слой
  // лишь объединяет их с dirty формы товара в общий репорт ниже.
  const [categoriesDirty, setCategoriesDirty] = useState(false);
  // A2 (каталог-UX): питает единый dirty-guard роутера — см. одноимённый
  // эффект Editor.tsx и контракт dirtyRef в use-route.ts. Собственных
  // confirm/beforeunload у каталога больше нет (drift-guard:
  // __tests__/route-wiring.test.ts).
  useEffect(() => {
    onDirtyChange?.(isDirty || categoriesDirty);
  }, [isDirty, categoriesDirty, onDirtyChange]);
  // Page-level (not form-scoped) build-visibility banner — B1 final review:
  // "reports success while the build actually failed" is closed by polling
  // the SAME `fetchDeployStatus` Editor.tsx's `pollDeployStatus` already
  // uses, and rendering its outcome regardless of which pane (list or
  // form) is showing — a delete navigates back to the list right after
  // triggering its redeploy, so this can't be cleared UNCONDITIONALLY
  // by every screen transition the way `formStatus` is. It IS cleared by
  // `openCreate`/`openEdit`/`backToList` now (round-2 cheap fix — a banner
  // about a DIFFERENT record shouldn't linger onto a new one), but that's
  // safe specifically because `pollBuildStatus` always sleeps before its
  // first update (~3s), so a reset that merely coincides with kicking off a
  // fresh poll (see `performDelete`) never actually erases that poll's own
  // output — only ever a STALE banner from something earlier.
  const [buildStatus, setBuildStatus] = useState<string | null>(null);
  const [buildStatusKind, setBuildStatusKind] = useState<StatusKind | null>(null);
  // Round-2 (post-review) fix: `pollBuildStatus` generation token. Every
  // call to `pollBuildStatus` increments this BEFORE its first `await`,
  // then compares it against the current value after every subsequent
  // `await` — a mismatch means either a NEWER poll superseded this one (two
  // overlapping polls: only the latest survives) or the component unmounted
  // (see the cleanup effect below), and the stale poll returns immediately
  // without touching `buildStatus` or firing another network request. A
  // plain `useRef` (not state) — bumping it must never itself trigger a
  // re-render, it only ever gates what an in-flight poll is allowed to do.
  const pollGenerationRef = useRef(0);
  useEffect(() => {
    return () => {
      // Unmount (navigating away from the whole Catalog screen, or a
      // session-ending redirect — see `fetchDeployStatusWithTimeout`'s
      // 401 note) invalidates any poll still in flight, the same way a
      // newer poll superseding an older one does.
      pollGenerationRef.current += 1;
    };
  }, []);

  // Session-lifetime cache of picked-but-unpublished image files for this
  // form's image/gallery fields — same shape and lifecycle as Editor's own
  // `uploadCacheRef` (see its doc comment): a plain ref so populating it
  // never forces a re-render, and its identity must stay stable across
  // renders so FieldInput doesn't see a "new" Map every time.
  //
  // `releaseUploadCache` is called on unmount (below) AND at the start of
  // `openCreate`/`openEdit`/`backToList` — leaving a form (by switching to a
  // different item, adding a new one, or returning to the list) without
  // saving must not leak the blob URLs a picked-but-unpublished image was
  // holding, the same leak Editor.tsx's `removeItem` closes at the
  // single-item grain; here it's the whole form's cache since the layout
  // only ever has one entry open at a time.
  const uploadCacheRef = useRef<UploadCache>(new Map());
  // A2 (каталог-UX): свежий route + факт размонтирования для async-хвостов
  // (openEdit-catch, submit, performDelete, refreshListThenBackToList) — их
  // замыкания держат route времени вызова, а решение «переписывать ли URL
  // через replace» обязано приниматься по актуальному состоянию: клиент мог
  // уйти с этого роута (или с каталога целиком), пока запрос летел, и тогда
  // replace выдернул бы его с уже открытого экрана.
  const routeRef = useRef(route);
  routeRef.current = route;
  const unmountedRef = useRef(false);
  useEffect(() => {
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  function releaseUploadCache() {
    for (const entry of uploadCacheRef.current.values()) URL.revokeObjectURL(entry.url);
    uploadCacheRef.current.clear();
  }
  useEffect(() => {
    return () => releaseUploadCache();
  }, []);

  // A2 (каталог-UX): H1-guard (confirm при явном уходе с грязной формы) и
  // beforeunload переехали ЦЕЛИКОМ в use-route.ts: каждый переход ниже — это
  // navigate(...), т.е. hash-навигация, и подтверждение спрашивает ТОЛЬКО
  // route-guard (иначе был бы двойной confirm).

  /**
   * ПОЛНАЯ перезагрузка листинга — с A3 это ТОЛЬКО recovery-путь (долг
   * ROADMAP «refreshList перечитывает ВЕСЬ каталог» закрыт): 3+M
   * GitHub-вызовов на вызов, поэтому успешный save/delete патчит список
   * ЛОКАЛЬНО (`patchEntryInList`/`removeEntryFromList`), а сюда попадают
   * только состояния, где локальный патч невозможен или недостоверен —
   * stale-after-save (detail не получен, патчить нечем) и делит-конфликт
   * («Обновить список» — списку нужны СВЕЖИЕ sha всех строк). Серверный
   * listingCache инвалидируется записью как раньше — эта перезагрузка
   * честная, не из кэша устаревшего листинга.
   */
  async function refreshList() {
    const result = await listEntries(collectionName);
    setEntries(result.entries);
    setListContract(result.contract);
  }

  /**
   * Локальный патч листинга из свежего `EntryDetail` (закрытие долга
   * ROADMAP, спека D2): после успешного save строка обновляется из detail,
   * который `reloadEntryIntoForm` и так только что прочитал — включая
   * НАСТОЯЩИЙ новый sha (readEntry и dir-листинг GitHub отдают один и тот же
   * blob-sha, см. entries-service.ts), так что последующий Delete по этой
   * строке не словит ложный 409. Create — вставка новой строки по алфавиту
   * slug: источник refreshList — dir-листинг GitHub Contents API, он отдаёт
   * файлы по имени, локальная вставка обязана класть строку туда же, куда её
   * положила бы полная перезагрузка. sha ДРУГИХ строк не трогается
   * (инвариант D2 — их листинговые sha остаются источником правды для их
   * собственных delete).
   */
  function patchEntryInList(detail: EntryDetail) {
    const summary: EntrySummary = {
      slug: detail.slug,
      frontmatter: detail.frontmatter,
      hasBody: detail.hasBody,
      sha: detail.sha,
    };
    setEntries((prev) => {
      if (!prev) return prev;
      const idx = prev.findIndex((e) => e.slug === detail.slug);
      const next = prev.slice();
      if (idx !== -1) {
        next[idx] = summary;
        return next;
      }
      const at = next.findIndex((e) => e.slug > detail.slug);
      next.splice(at === -1 ? next.length : at, 0, summary);
      return next;
    });
  }

  /** Локальное удаление строки после успешного DELETE — см. patchEntryInList. */
  function removeEntryFromList(slug: string) {
    setEntries((prev) => (prev ? prev.filter((e) => e.slug !== slug) : prev));
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    (async () => {
      // `categories` is fetched alongside the rest but its OWN failure must
      // not fail the whole screen (cheap fix, final review): a site whose
      // `categories` collection is missing/broken (predates the catalog
      // wave, or a transient GitHub read error) still has products the
      // client needs to see/edit. `.catch(() => null)` keeps it out of the
      // `Promise.all` rejection path entirely — everything else here IS
      // load-bearing (no schema/list means there's genuinely nothing to
      // show) and still fails the screen via the outer `.catch` below.
      // Живой прогон 2026-09-06: у ПЛОСКОЙ коллекции (блог) этот запрос за
      // `categories` не нужен вовсе — но `flatCollection` выводится из
      // `schemaDoc`, которую этот же `Promise.all` только ещё запрашивает
      // (курица/яйцо). Сериализовать (дождаться schema, потом решать) значило
      // бы для КАЖДОЙ коллекции — включая обычные товарные, основной случай —
      // добавить лишний последовательный round-trip там, где сегодня три
      // запроса идут параллельно; цена лишнего запроса `categories` для блога
      // дешевле (страница и так ждёт `listEntries`/`fetchSchema`, а сам
      // `categories`-запрос сайт почти наверняка уже прогрел на другой
      // вкладке). Оставлено как есть.
      const [meInfo, schemaDoc, listResult, categoriesData] = await Promise.all([
        fetchMe(),
        fetchSchema(),
        // Пакет 3: если наведение на кнопку каталога уже прогрело эти два
        // запроса — берём их промисы, иначе идём в сеть как раньше.
        prefetchedOr(catalogListKey(collectionName), () => listEntries(collectionName)),
        prefetchedOr(collectionKey('categories'), () => fetchCollection('categories')).catch(
          () => null,
        ),
      ]);
      if (cancelled) return;
      setMe(meInfo);
      setSchema(schemaDoc);
      setEntries(listResult.entries);
      setListContract(listResult.contract);
      // A missing/failed categories collection degrades to an empty tree —
      // `filterAndGroupEntries` puts every product in "Без категории" and
      // the `ref:categories` select shows just its placeholder, rather than
      // crashing or blanking the page.
      setCategoriesValue(categoriesData?.value ?? []);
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
  }, [collectionName]);

  // B1 (final review): a product's own `category` picker must only ever
  // offer categories the astro-starter build can actually route to — a
  // category that itself has children (`mode: 'leaf'`) would leave the
  // product's page with no defined URL. `filterAndGroupEntries` (CatalogList)
  // is a DIFFERENT consumer with a different need: it must know about EVERY
  // category (parent and leaf alike) to group and label rows correctly,
  // including legacy data that references a parent category from before this
  // fix — so it gets the unfiltered tree, not the leaf-only picker list.
  const productCategoryOptions = useMemo(
    () => buildCategoryOptions(categoriesValue, { mode: 'leaf' }),
    [categoriesValue],
  );
  const groupCategoryOptions = useMemo(
    () => buildCategoryOptions(categoriesValue),
    [categoriesValue],
  );

  // Round-2 (post-review) fix: a LEGACY product's `category` may name a
  // fork (a category that itself has children) — assigned before the
  // `mode: 'leaf'` picker above existed, or before a formerly-leaf category
  // grew a child under it. Left alone, the select would silently show
  // NOTHING selected (the current value simply isn't one of its options)
  // instead of the true state. `currentCategoryId` reads the FORM's live
  // value (not just the loaded one) so this also catches the client
  // reassigning INTO a still-invalid state some other way.
  const currentCategoryId =
    typeof formFrontmatter['category'] === 'string' ? (formFrontmatter['category'] as string) : '';
  const categoryIsForkOrMissing =
    currentCategoryId !== '' && !productCategoryOptions.some((o) => o.id === currentCategoryId);
  const categoryOptionsForForm = useMemo(() => {
    if (!categoryIsForkOrMissing) return productCategoryOptions;
    const cats = Array.isArray(categoriesValue)
      ? (categoriesValue as Array<Record<string, unknown>>)
      : [];
    const cat = cats.find((c) => c['id'] === currentCategoryId);
    const label = typeof cat?.['name'] === 'string' ? (cat['name'] as string) : currentCategoryId;
    // NOT disabled — a disabled `<option>` renders unselectable/greyed in a
    // way that can obscure it actually being the SELECTED one; the point
    // here is to show the true state plainly, with the label doing the
    // "you can't leave it here" work instead of a disabled attribute.
    return [
      ...productCategoryOptions,
      {
        id: currentCategoryId,
        name: `${label} (недопустимо — есть подкатегории)`,
        depth: 0 as const,
      },
    ];
  }, [productCategoryOptions, categoryIsForkOrMissing, currentCategoryId, categoriesValue]);

  // M7 (deep-hunt): a site with no categories yet (or none that qualify as
  // a leaf — see `productCategoryOptions`' own doc comment) leaves the
  // required `category` picker with literally nothing to offer — a dead
  // end for a client trying to add their first product. `categoryOptionsForForm`
  // still renders (as an empty `<select>` with only its placeholder), but
  // the hint below tells the client what to actually go do about it, and
  // the "Изменить категории" link (ProductForm/placeholder pane) gets them
  // there directly.
  const categoryPickerEmpty = productCategoryOptions.length === 0;

  // A synthetic, DISPLAY-ONLY overlay on top of the real `fieldErrors`
  // state — merged here rather than written into `fieldErrors` itself so
  // `clearFieldError`/`onClearError` (which operate on the real state) are
  // never confused by a warning that isn't actually a server validation
  // error. A genuine server error on `/category` (if any) always wins.
  const displayFieldErrors = useMemo(() => {
    if (fieldErrors['/category']) return fieldErrors;
    if (categoryPickerEmpty) {
      return { ...fieldErrors, '/category': t('catalogNoCategoriesHint') };
    }
    if (!categoryIsForkOrMissing) return fieldErrors;
    return { ...fieldErrors, '/category': t('catalogCategoryForkWarning') };
  }, [fieldErrors, categoryIsForkOrMissing, categoryPickerEmpty]);
  const entryContract = schema?.entries?.[collectionName];
  const itemSchema = entryContract?.itemSchema;
  // Task 6 (blog entries): у плоской коллекции (нет ref:categories в
  // itemSchema — блог) переключать нечего: категорий не существует, вкладка
  // «Товары | Категории» была бы бессмысленной парой.
  const flatCollection = !hasCategoriesRef(itemSchema);
  // Когда кнопкам формы есть что делать (находка владельца 06.09.2026 —
  // подробный разбор в `lib/entry-form-actions.ts`). Здесь, а не в
  // ProductForm, потому что здесь живут оба снимка состояния: `isDirty`
  // считается по ним же выше по файлу.
  //
  // На СОЗДАНИИ `isDirty` бесполезен как признак наполненности — `openCreate`
  // намеренно сажает `savedFormFrontmatter = {}`, чтобы новая форма сразу
  // считалась грязной ради confirm при уходе. Поэтому там смотрим на
  // обязательные поля.
  const missingRequired = missingRequiredFields(itemSchema, formFrontmatter);
  const formActions = entryFormActions({
    isCreate: editingSlug === null,
    isDirty,
    missingRequiredCount: missingRequired.length,
    savedAsDraft: savedFormFrontmatter['draft'] === true,
  });
  // Task 9 (blog entries): чипы «Хит»/«Новинка» — товарные признаки, у блога
  // (и любой другой плоской коллекции без этих полей в itemSchema) их
  // фильтр по ОТСУТСТВУЮЩЕМУ полю прятал бы весь список; рендерим условно.
  const hasHitChip = hasProperty(itemSchema, 'isHit');
  const hasNewChip = hasProperty(itemSchema, 'isNew');
  // Живой прогон 2026-09-06: поисковый плейсхолдер списка упоминал «бренд» —
  // товарное поле, которого нет в itemSchema плоской коллекции (блог); тот же
  // hasProperty, что у чипов выше.
  const hasBrands = hasProperty(itemSchema, 'brands');

  function openCreate() {
    if (!itemSchema) return;
    // A2: H1-confirm больше не здесь — сюда попадают только из route-эффекта,
    // т.е. уже ПОСЛЕ того, как hashchange-guard спросил и получил согласие.
    // Leaving whatever form was open before (there wasn't one, in practice —
    // "Добавить товар" only renders on the list pane — but releasing
    // unconditionally here matches openEdit/backToList and costs nothing).
    releaseUploadCache();
    setScreen('form');
    setEditingSlug(null);
    setEntrySha(null);
    setStaleAfterSave(false);
    const blank = blankItem(itemSchema, '');
    setFormFrontmatter(blank);
    // A brand-new item has no saved counterpart — every field starts
    // "dirty", same convention Editor's addItem/blankItem flow uses.
    setSavedFormFrontmatter({});
    setFormBody('');
    setSavedFormBody('');
    setFieldErrors({});
    setFormStatus(null);
    setFormStatusKind(null);
    setPublishedUrl(null);
    setConfirmingDelete(false);
    setConflictPending(false);
    setDeletedElsewhere(false);
    setDeleteConflictPending(false);
    // Mi2 (re-review): a prior openEdit read-failure banner (M5) must not
    // linger atop a freshly-opened create form — openEdit clears it only at
    // its own start, so clear it here too (and in backToList).
    setOpenEditError(null);
    // Round-2 (cheap fix): a build-status banner from a PREVIOUS entry's
    // publish/delete must not linger while a totally different form opens —
    // it's page-level (see its own doc comment) precisely so it survives
    // backToList, but a fresh openCreate/openEdit is a clean slate.
    setBuildStatus(null);
    setBuildStatusKind(null);
    // F-4 (deep-hunt): clearing `buildStatus` above only hides the banner —
    // an IN-FLIGHT poll from the PREVIOUS record kept running regardless and
    // would flicker its own next update straight back onto this new record's
    // screen. Bumping the generation here invalidates that poll the same
    // way a brand-new one would (see `pollGenerationRef`'s doc comment).
    pollGenerationRef.current += 1;
  }

  function openEdit(slug: string) {
    // A2: H1-confirm — в route-guard'е (см. openCreate выше).
    // Same reasoning as openCreate: whatever the PREVIOUS form held (if any)
    // is being abandoned unsaved, so its picked-image blob URLs must go
    // before this one starts populating fresh ones under the same ref.
    releaseUploadCache();
    setFormLoading(true);
    setFormStatus(null);
    setFormStatusKind(null);
    setStaleAfterSave(false);
    setConflictPending(false);
    setDeletedElsewhere(false);
    setDeleteConflictPending(false);
    setBuildStatus(null);
    setBuildStatusKind(null);
    // F-4 (deep-hunt): see openCreate's identical comment above.
    pollGenerationRef.current += 1;
    // M5 (deep-hunt): clear any error a PREVIOUS failed openEdit attempt
    // left behind — this attempt gets its own fresh verdict.
    setOpenEditError(null);
    // Пакет 3: строка списка могла прогреть эту запись на наведении.
    prefetchedOr(entryKey(collectionName, slug), () => readEntry(collectionName, slug))
      .then((detail) => {
        setScreen('form');
        setEditingSlug(slug);
        setEntrySha(detail.sha);
        setFormFrontmatter(detail.frontmatter);
        setSavedFormFrontmatter(detail.frontmatter);
        setFormBody(detail.body);
        setSavedFormBody(detail.body);
        setFieldErrors({});
        // I4 (final review): a published item's preview link should be
        // visible the moment its form opens, not only after the client
        // saves/publishes again this session — computed straight from the
        // frontmatter this read just returned, same `buildEntryUrl` the
        // list row's own link (CatalogList) and `submit`'s post-write link
        // use. Round-2: never for a fork-category product (see
        // `isForkCategory`) — its page has no real URL to link to.
        setPublishedUrl(
          detail.frontmatter['draft'] !== true &&
            me &&
            listContract &&
            !isForkCategory(categoriesValue, detail.frontmatter['category'])
            ? buildEntryUrl(
                me.siteUrl,
                listContract.routeBase,
                categoriesValue,
                detail.frontmatter['category'],
                slug,
              )
            : null,
        );
        setConfirmingDelete(false);
      })
      .catch((err) => {
        // M5 (deep-hunt): must NOT be `setLoadError` — that state hides BOTH
        // the list and the form panes in the render below (see its own
        // guard clauses), and `screen` never actually left 'list' here
        // (`setScreen('form')` above only runs on a SUCCESSFUL read), so the
        // client would be left staring at a bare error with no way back:
        // search, "Добавить товар" and every other row all vanish along with
        // it. Scoped to the list pane instead (rendered by CatalogList,
        // right at the top of the list body) — everything else there stays
        // usable, including retrying by clicking the row again.
        setOpenEditError(err instanceof Error ? err.message : String(err));
        // A2: deep-link на несуществующий/нечитаемый slug — остаёмся на
        // списке (screen не менялся), и URL откатывается туда же: replace,
        // не navigate — битой записи нечего делать в истории. Route-эффект
        // увидит catalog-list при screen==='list' и НЕ вызовет backToList,
        // так что openEditError, выставленный строкой выше, не сотрётся.
        // Guard по routeRef: пока read летел, клиент мог уйти на другой
        // роут — тогда URL не трогаем (см. routeRef doc comment).
        if (
          !unmountedRef.current &&
          routeRef.current.kind === 'catalog-entry' &&
          routeRef.current.slug === slug
        ) {
          replace({ kind: 'catalog-list', collection: collectionName });
        }
      })
      .finally(() => setFormLoading(false));
  }

  function backToList() {
    releaseUploadCache();
    setScreen('list');
    setEditingSlug(null);
    setEntrySha(null);
    setStaleAfterSave(false);
    setFormFrontmatter({});
    setSavedFormFrontmatter({});
    setFormBody('');
    setSavedFormBody('');
    setFieldErrors({});
    setFormStatus(null);
    setFormStatusKind(null);
    setPublishedUrl(null);
    setConfirmingDelete(false);
    setConflictPending(false);
    setDeletedElsewhere(false);
    setDeleteConflictPending(false);
    // Mi2 (re-review): clear a stale openEdit read-failure banner (M5) on the
    // way back to the list — see openCreate's identical clear.
    setOpenEditError(null);
    // Round-2 (cheap fix): same reasoning as openCreate/openEdit — a report
    // about the PREVIOUS form's action shouldn't linger once the client has
    // navigated away from it.
    setBuildStatus(null);
    setBuildStatusKind(null);
    // F-4 (deep-hunt): invalidates any poll still in flight, same as
    // openCreate/openEdit — see their identical comment. `performDelete`
    // calls `backToList()` BEFORE starting its own fresh poll specifically
    // so THIS bump can never invalidate that poll's own generation (see
    // `performDelete`'s ordering note).
    pollGenerationRef.current += 1;
  }

  // A2 (каталог-UX): роут → под-экран. ЕДИНСТВЕННОЕ место, откуда зовутся
  // openCreate/openEdit/backToList (их внутренний порядок сбросов — poll
  // generation bump, releaseUploadCache, recovery-состояния — не тронут).
  // Skip-условия держат эффект идемпотентным и защищают два хрупких потока:
  //  - new→slug после первого сохранения: submit сам ставит editingSlug и
  //    делает replace на catalog-entry — к моменту эффекта screen==='form' и
  //    editingSlug совпадает, повторный openEdit (лишний read + сброс формы)
  //    не случается;
  //  - performDelete: backToList() зовётся синхронно ДО pollBuildStatus()
  //    (см. его ordering note), replace на список приходит сюда уже при
  //    screen==='list' — повторного backToList (и рокового bump'а поверх
  //    только что стартовавшего poll'а) нет; то же спасает openEditError:
  //    откат route на список при живом screen==='list' его не стирает.
  useEffect(() => {
    if (loading || !itemSchema) return;
    if (route.kind === 'catalog-new') {
      if (!(screen === 'form' && editingSlug === null)) openCreate();
    } else if (route.kind === 'catalog-entry') {
      if (!(screen === 'form' && editingSlug === route.slug)) openEdit(route.slug);
    } else if (screen === 'form') {
      backToList();
    }
    // openCreate/openEdit/backToList — обычные функции компонента, в deps не
    // включены сознательно: их идентичность меняется каждый рендер, а
    // перезапуск эффекта нужен только на смену роута/готовности/под-экрана.
  }, [route, loading, itemSchema, screen, editingSlug]);

  // "Загрузить свежую версию" in the conflict status row (I3): the ONLY
  // action allowed to discard the client's in-progress edits after a 409 —
  // `submit`'s CONFLICT branch below deliberately does NOT do this
  // automatically, since the rejected write means the client's edits are
  // the only copy of them that exists anywhere.
  //
  // Round-2 (post-review) fix: deliberately does NOT call
  // `reloadEntryIntoForm` — that helper's failure mode is "the write
  // succeeded but the confirmation read didn't", which always means
  // `staleAfterSave` (still recoverable — the record is still there, only
  // this SESSION's picture of it is stale). Here the read is the FIRST
  // thing that happens after a REJECTED write, so a failure means something
  // different depending on why: the record was deleted entirely (404 — no
  // "fresh version" exists to load, and the client's edits can't be
  // reconciled with nothing) versus a transient network hiccup (worth
  // retrying, `conflictPending` untouched). Conflating the two under
  // `staleAfterSave` would either wrongly imply the write went through (it
  // didn't — it 409'd) or offer a "Обновить" retry for a record that no
  // longer exists.
  async function loadFreshVersion() {
    if (!editingSlug || formPending) return;
    setFormPending(true);
    try {
      const detail = await readEntry(collectionName, editingSlug);
      setEntrySha(detail.sha);
      setFormFrontmatter(detail.frontmatter);
      setSavedFormFrontmatter(detail.frontmatter);
      setFormBody(detail.body);
      setSavedFormBody(detail.body);
      setConflictPending(false);
      setFormStatus(null);
      setFormStatusKind(null);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.code === 'NOT_FOUND') {
        // Nothing left to reconcile with — say so plainly rather than
        // leaving the client stuck on a conflict banner forever, and route
        // them back to the list (the only place left to go) instead of
        // offering a retry that can never succeed.
        setConflictPending(false);
        setDeletedElsewhere(true);
        setFormStatus(t('catalogDeletedElsewhere'));
        setFormStatusKind('error');
      } else {
        // Transient/network — stay in the conflict state (the client's
        // edits are still exactly as unsaved/unsalvageable as before this
        // attempt) and let them retry the same button.
        setFormStatus(t('catalogLoadFreshFailed'));
        setFormStatusKind('error');
      }
    } finally {
      setFormPending(false);
    }
  }

  // Round-2 (post-review) fix: `fetchDeployStatus()` itself takes no
  // options (api.ts is deliberately untouched — every OTHER call site of
  // it, e.g. Editor.tsx's `pollDeployStatus`, must keep working exactly as
  // before), so a hung request can't be truly aborted from here. This races
  // it against a 10s timer instead: the underlying request may still finish
  // in the background, but the POLL LOOP itself is never blocked past 10s
  // on any single attempt, keeping its 3s-per-attempt cadence meaningful
  // even against a stalled connection. `AbortController` is used as the
  // timer carrier (not as a true fetch-abort) so the 10s bound is visible
  // in one place rather than a bare `setTimeout`+reject pair.
  async function fetchDeployStatusWithTimeout() {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10_000);
    try {
      return await Promise.race([
        fetchDeployStatus(),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('fetchDeployStatus timed out after 10s')),
          );
        }),
      ]);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // B1 (final review): visibility into whether the redeploy a write/delete
  // just triggered actually SUCCEEDED, not just that it started — mirrors
  // Editor.tsx's `pollDeployStatus` (same `fetchDeployStatus` endpoint, same
  // 3s/40-attempt shape) but writes to the page-level `buildStatus` state
  // (see its own doc comment) instead of Editor's single `status`.
  //
  // Round-2 (post-review) fix: generation-token guarded (see
  // `pollGenerationRef`'s doc comment) — closes both "two polls started in
  // quick succession race each other's output" (a second publish/delete
  // before the first poll finished) and "the component unmounted but the
  // loop kept firing timers/requests" (including the specific 401-redirect
  // case: `request()` in api.ts does `window.location.assign('/')` on a
  // dead session, which eventually unmounts this component and bumps the
  // token — every tick after that becomes a silent no-op instead of firing
  // another request into a page that's mid-navigation-away).
  async function pollBuildStatus() {
    const myGeneration = ++pollGenerationRef.current;
    // CMS-F4: бэкофф вместо 40 × 3 с — тот же горизонт, в 4 раза меньше
    // запросов из сессионного rate-limit-бюджета.
    for (const delayMs of POLL_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (pollGenerationRef.current !== myGeneration) return;
      try {
        const result = await fetchDeployStatusWithTimeout();
        if (pollGenerationRef.current !== myGeneration) return;
        const s = result?.status;
        if (s === 'success') {
          setBuildStatus(t('catalogBuildDone'));
          setBuildStatusKind('success');
          return;
        }
        if (s === 'failed' || s === 'cancelled') {
          setBuildStatus(ru.catalogBuildFailed(s));
          setBuildStatusKind('error');
          return;
        }
        setBuildStatus(ru.publishingBuild(s ?? t('publishingQueueFallback')));
        setBuildStatusKind(null);
      } catch {
        // transient polling error (including our own 10s timeout above) —
        // keep trying, same as Editor's own poll
      }
    }
    if (pollGenerationRef.current !== myGeneration) return;
    setBuildStatus(t('stillBuilding'));
    setBuildStatusKind(null);
  }

  function clearFieldError(path: string) {
    setFieldErrors((fe) => {
      if (!(path in fe)) return fe;
      const next = { ...fe };
      delete next[path];
      return next;
    });
  }

  /**
   * Re-reads `slug` after a successful write and syncs `entrySha`/
   * `formFrontmatter`/`formBody` to whatever's now actually on GitHub — the
   * write's own response never carries the file's new `sha` (create returns
   * just `{slug}`, update returns the same), so without this a second save
   * in the same form session (draft → publish, or another edit) would send
   * the now-stale pre-write sha and immediately 409 against itself.
   *
   * Deliberately does NOT throw. Called only after `saveEntry` has already
   * committed — a failure here means "the write succeeded but the form
   * couldn't confirm it", never "the write failed", so it must be handled
   * as its own (recoverable, `staleAfterSave`) state rather than folded into
   * `submit`'s save-error branch, which would misreport an already-landed
   * commit as a failed one.
   */
  async function reloadEntryIntoForm(slug: string): Promise<EntryDetail | null> {
    try {
      const detail = await readEntry(collectionName, slug);
      setEntrySha(detail.sha);
      setFormFrontmatter(detail.frontmatter);
      setSavedFormFrontmatter(detail.frontmatter);
      setFormBody(detail.body);
      setSavedFormBody(detail.body);
      setStaleAfterSave(false);
      return detail;
    } catch {
      setEntrySha(null);
      setStaleAfterSave(true);
      return null;
    }
  }

  // "Обновить" in the stale-after-save status row: an explicit, discoverable
  // retry rather than a silent auto-retry hidden behind the next unrelated
  // click — the client needs to actually SEE that the form recovered (fresh
  // sha, current fields) before trusting Save/Publish again.
  function retryRefresh() {
    if (!editingSlug || formPending) return;
    setFormPending(true);
    reloadEntryIntoForm(editingSlug)
      .then((detail) => {
        if (detail) {
          setFormStatus(null);
          setFormStatusKind(null);
          // A3: успешный retry подтвердил свежий detail — строка листинга
          // патчится им же (та же точка правды, что у обычного save).
          patchEntryInList(detail);
        }
      })
      .finally(() => setFormPending(false));
  }

  async function submit(draft: boolean) {
    if (!itemSchema || staleAfterSave || conflictPending || deletedElsewhere) return;
    setFormPending(true);
    setFormStatus(null);
    setFormStatusKind(null);
    setPublishedUrl(null);
    setBuildStatus(null);
    setBuildStatusKind(null);
    const frontmatter: Record<string, unknown> = { ...formFrontmatter, draft };
    // QA-10 (deep-hunt cheap fix): an image-array field's "+" (SchemaForm's
    // `addImage`) appends an empty '' slot pending a file pick — a client
    // who clicks "+" and then never actually picks a file would otherwise
    // commit that blank string as if it were a real image path, which the
    // live site would try to render as a broken image. Strips empty slots
    // from every array-of-image field (`gallery` today; generic over the
    // schema rather than hardcoding the name, so a future one gets the same
    // treatment for free) right before the write.
    for (const [field, def] of Object.entries(itemSchema.properties ?? {})) {
      if (
        def.type === 'array' &&
        def.items?.format === 'image' &&
        Array.isArray(frontmatter[field])
      ) {
        frontmatter[field] = (frontmatter[field] as unknown[]).filter(
          (v) => typeof v === 'string' && v !== '',
        );
      }
    }

    // Split from the post-save reload on purpose (review finding): only a
    // failure IN THIS try is a genuine "the save failed" — VALIDATION,
    // CONFLICT, or anything else `saveEntry` itself throws. Once this
    // resolves the commit has already landed on GitHub; nothing past this
    // point may report "error" for what's actually a confirmation-read
    // problem.
    let result: EntryWriteResult;
    try {
      result = await saveEntry(
        collectionName,
        editingSlug,
        frontmatter,
        formBody,
        editingSlug === null ? undefined : (entrySha ?? undefined),
      );
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.code === 'VALIDATION' && apiErr.fields) {
        setFieldErrors(Object.fromEntries(apiErr.fields.map((f) => [f.path, f.message])));
        setFormStatus(ru.fieldsToFix(apiErr.fields.length));
        setFormStatusKind('error');
      } else if (apiErr.code === 'NOT_FOUND') {
        // M3 (deep-hunt): the record was deleted elsewhere (another tab/
        // session) between opening this form and clicking Save/Publish —
        // `writeEntry`'s update path 404s when the file it expected to
        // update is gone. Previously this fell through to the generic
        // `else` branch below: a raw error string with Save/Publish still
        // enabled, inviting a retry that can only ever 404 again. Same
        // "nothing left to reconcile with" verdict `loadFreshVersion`
        // already gives a 404 hit while resolving a conflict — reuse its
        // `deletedElsewhere` state and message.
        setConflictPending(false);
        setDeletedElsewhere(true);
        setFormStatus(t('catalogDeletedElsewhere'));
        setFormStatusKind('error');
      } else if (apiErr.code === 'CONFLICT') {
        // I3 (final review): the OLD behaviour auto-reloaded the record
        // here, silently discarding whatever the client had just typed —
        // this write was REJECTED, so those edits are the only copy of them
        // that exists anywhere. Show the conflict and let the client choose
        // (`loadFreshVersion`, wired to `conflictPending` in ProductForm)
        // rather than erasing their work for them.
        setFormStatus(t('catalogConflictKeepEdits'));
        setFormStatusKind('error');
        setConflictPending(true);
      } else {
        setFormStatus(err instanceof Error ? err.message : String(err));
        setFormStatusKind('error');
      }
      setFormPending(false);
      return;
    }

    // The commit landed. Fix `editingSlug` to the server's slug IMMEDIATELY
    // — synchronously, before the async reload below can fail — so that if
    // the reload DOES fail, a retry (via "Обновить" then Save again) is
    // always an UPDATE against this real slug, never a second CREATE. This
    // is the actual fix for the duplicate-product bug: the old code only
    // set `editingSlug` after `readEntry` had already succeeded, so a
    // create whose confirmation read failed left `editingSlug` at `null` —
    // the client's next Save attempt would `PUT /:collection` (create)
    // again instead of `PUT /:collection/:slug` (update).
    setFieldErrors({});
    const savedSlug = result.slug;
    setEditingSlug(savedSlug);
    // A2 (каталог-UX): в ТОЙ ЖЕ синхронной точке, что и setEditingSlug (см.
    // комментарий выше — фикс дублирования), URL create-формы переписывается
    // с /new на настоящий slug. Именно replace, НЕ navigate: «назад» не
    // должен вести на мёртвый /new. Route-эффект после коммита увидит
    // screen==='form' с уже совпадающим editingSlug и форму не тронет.
    // Guard по routeRef: если клиент ушёл с /new, пока save летел (route-guard
    // он уже прошёл), URL не трогаем — replace выдернул бы его обратно, а
    // route-эффект следом сделал бы непрошеный openEdit.
    if (editingSlug === null && !unmountedRef.current && routeRef.current.kind === 'catalog-new') {
      replace({ kind: 'catalog-entry', collection: collectionName, slug: savedSlug });
    }

    // QA-8 (deep-hunt cheap fix): saving draft:true OVER a record that was
    // PREVIOUSLY published (not a brand-new item's very first draft save —
    // `editingSlug === null` before this write started, so `savedFormFrontmatter`
    // held nothing yet) means "take this down", not "still working on it" —
    // deserves its own copy. Read BEFORE anything below overwrites
    // `savedFormFrontmatter` with the fresh post-save snapshot.
    const wasPublished = editingSlug !== null && savedFormFrontmatter['draft'] !== true;

    // B2 (final review) side effect: an UPDATE with draft:true (unpublish)
    // now ALSO attempts a redeploy (see entries.ts), so `redeployError` can
    // be set on a draft save too, not only a publish — the message must
    // reflect that instead of silently only ever mentioning "Опубликовано".
    const outcomeStatus = result.redeployError
      ? draft
        ? ru.catalogDraftSavedNoRedeploy(result.redeployError)
        : ru.publishedNoRedeploy(result.redeployError)
      : draft
        ? wasPublished
          ? t('catalogUnpublished')
          : t('catalogDraftSaved')
        : t('catalogPublished');
    const outcomeKind: StatusKind = result.redeployError ? 'warning' : 'success';
    // B1 (final review): whenever this write actually attempted a redeploy
    // (present — as an object on success, or `null` alongside
    // `redeployError` on failure to trigger — see `withRedeploy` in
    // entries.ts; absent entirely for a draft CREATE, which never calls it),
    // poll for the build's real outcome instead of letting `outcomeStatus`
    // above be the last word — that status only knows the commit landed and
    // a redeploy was (or wasn't) successfully TRIGGERED, never whether the
    // resulting build actually succeeded.
    if ('redeploy' in result) void pollBuildStatus();
    // The write succeeded regardless of what happens next, so the preview
    // link (publish only) is built from what was just SENT, not from the
    // reload below — it must still appear even if the reload fails. Round-2:
    // never for a fork-category product (see `isForkCategory`) — its page
    // has no real URL to link to, even though the write itself succeeded.
    const outcomeUrl =
      !draft && me && listContract && !isForkCategory(categoriesValue, frontmatter['category'])
        ? buildEntryUrl(
            me.siteUrl,
            listContract.routeBase,
            categoriesValue,
            frontmatter['category'],
            savedSlug,
          )
        : null;

    const fresh = await reloadEntryIntoForm(savedSlug);

    if (fresh) {
      // A3 (закрытие долга ROADMAP «refreshList перечитывает ВЕСЬ каталог»):
      // строка листинга обновляется/вставляется ЛОКАЛЬНО из detail, который
      // reloadEntryIntoForm только что прочитал (включая настоящий новый
      // sha) — полной перезагрузки (3+M GitHub-вызовов) на happy-path больше
      // нет; см. patchEntryInList.
      patchEntryInList(fresh);
      setFormStatus(outcomeStatus);
      setFormStatusKind(outcomeKind);
      setPublishedUrl(outcomeUrl);
    } else {
      // Recovery-путь (staleAfterSave): detail не получен — локальный патч
      // невозможен, а строка листинга уже врёт свежему коммиту. Только здесь
      // остаётся полная перезагрузка; best-effort — её собственный провал не
      // меняет того, что запись уже сохранена, и не должен перекрыть
      // stale-статус ниже.
      void refreshList().catch(() => {});
      // `reloadEntryIntoForm` already set `entrySha(null)` +
      // `staleAfterSave(true)` — this message intentionally does NOT say
      // "error": the save succeeded, only the form's own refresh didn't.
      setFormStatus(t('catalogSavedButStale'));
      setFormStatusKind('warning');
      setPublishedUrl(outcomeUrl);
    }
    setFormPending(false);
  }

  async function performDelete() {
    if (!editingSlug) return;
    setFormPending(true);
    setFormStatus(null);
    setFormStatusKind(null);
    setBuildStatus(null);
    setBuildStatusKind(null);
    try {
      // §5.3: удаляем ИМЕННО ту версию, которую показали. `entrySha` может
      // быть null (recovery-путь staleAfterSave — подтверждающее чтение после
      // сохранения не прошло); тогда уходит запрос без sha, ровно как раньше,
      // и удаление остаётся возможным — оно и не блокировалось этим
      // состоянием (см. `staleAfterSave`).
      await deleteEntry(collectionName, editingSlug, entrySha ?? undefined);
      // A3 (долг ROADMAP): удалённая строка выпиливается из листинга
      // ЛОКАЛЬНО — refreshList здесь больше нет (он остался только в
      // recovery-путях, см. его doc comment). Синхронно и ДО backToList —
      // на том же месте, где раньше стоял полный await-refreshList.
      removeEntryFromList(editingSlug);
      // F-4 (deep-hunt) ordering note: `backToList` runs FIRST and bumps
      // `pollGenerationRef` as part of its own reset (see its doc comment) —
      // calling `pollBuildStatus()` AFTER means the fresh poll's own
      // generation capture happens strictly after that bump, so it's
      // guaranteed to be the latest one and never accidentally invalidates
      // itself. `buildStatus` is page-level (see its doc comment) precisely
      // so the banner this poll produces stays visible even though
      // `backToList` just switched the screen away from the form.
      //
      // B1 (final review): DELETE always triggers a redeploy attempt (see
      // entries.ts — unconditional, unlike PUT's draft-gated rule), so this
      // unconditionally polls too, no `'redeploy' in result` gate needed.
      backToList();
      // A2: URL уходит на список тем же синхронным ходом (replace — уже
      // удалённой записи нечего делать в истории). Строго МЕЖДУ backToList
      // (его bump) и pollBuildStatus (его захват generation): route-эффект
      // после коммита увидит screen==='list' и повторный backToList — с
      // роковым bump'ом поверх стартовавшего poll'а — не вызовет.
      if (!unmountedRef.current) {
        replace({ kind: 'catalog-list', collection: collectionName });
      }
      void pollBuildStatus();
    } catch (err) {
      setConfirmingDelete(false);
      const apiErr = err as ApiError;
      if (apiErr.code === 'CONFLICT') {
        // M4 (deep-hunt): the entry's sha changed under the client between
        // opening the form and confirming Delete (`deleteEntry` addresses
        // the file by the sha from the last list read — see its own doc
        // comment) — DELETE carries no edits worth preserving, so the only
        // useful recovery is a fresh list (which will carry the entry's
        // current sha) rather than a "reload this form" flow like the save
        // path's `conflictPending`/`loadFreshVersion`.
        //
        // Mi1 (re-review): a PRIOR save 409 may have left `conflictPending`
        // (and possibly `staleAfterSave`) set; clear them as we enter the
        // delete-conflict branch so the status row shows only THIS recovery
        // affordance ("Обновить список"), never it plus the stale save-path
        // "Загрузить свежую версию" — the "at most ONE renders" invariant.
        setConflictPending(false);
        setStaleAfterSave(false);
        setDeleteConflictPending(true);
        setFormStatus(t('catalogDeleteConflict'));
        setFormStatusKind('error');
      } else {
        setFormStatus(err instanceof Error ? err.message : String(err));
        setFormStatusKind('error');
      }
    } finally {
      setFormPending(false);
    }
  }

  // "Обновить список" in the delete-conflict status row (M4): re-lists (so
  // the entry's current sha, if it still exists, is fresh) and returns to
  // the list — deleting carries no in-progress edits worth trying to
  // preserve, unlike the save path's conflict recovery. Полная refreshList
  // здесь ОСТАЁТСЯ (recovery-путь): смысл кнопки — получить свежие sha всех
  // строк, локальному патчу их взять неоткуда.
  function refreshListThenBackToList() {
    setDeleteConflictPending(false);
    refreshList()
      .catch(() => {
        // Best-effort — even if the re-list itself fails, there is nothing
        // further to do FROM this form: the delete attempt already failed,
        // and staying on a delete-conflict screen the client can't act on
        // further is worse than landing back on a (possibly still slightly
        // stale) list.
      })
      .finally(() => {
        backToList();
        // A2: см. performDelete — recovery-выход на список синхронизирует
        // URL мимо guard'а (клиент уже явно выбрал «Обновить список»).
        if (!unmountedRef.current) {
          replace({ kind: 'catalog-list', collection: collectionName });
        }
      });
  }

  // A5 (спека D5): переключатель «Товары | Категории» — шапка левой панели,
  // ЕДИНАЯ на оба режима каталога (список товаров и вкладка категорий), чтобы
  // навигация между ними была вкладочной, а не ссылкой-в-один-конец.
  // Переходы — через navigate, то есть сквозь общий hashchange-guard.
  const paneTabs = (
    <Tabs
      className="mb-3"
      value={route.kind === 'catalog-categories' ? 'categories' : 'products'}
      onValueChange={(v) => {
        if (v === 'categories') {
          if (route.kind !== 'catalog-categories') {
            navigate({ kind: 'catalog-categories', collection: collectionName });
          }
        } else if (route.kind !== 'catalog-list') {
          navigate({ kind: 'catalog-list', collection: collectionName });
        }
      }}
    >
      <TabsList aria-label={t('catalogTabsLabel')}>
        {/* I9 (финальное ревью поставки 3): при открытой форме товара
            (`catalog-new`/`catalog-entry`) вкладка «Товары» уже активна по
            `value`, поэтому Radix не зовёт `onValueChange` на повторный клик
            (useControllableState вызывает его только при смене value) —
            вернуться к списку было нечем. Явный `onClick` на триггере Radix
            вызывает независимо от смены value. */}
        <TabsTrigger
          value="products"
          onClick={() => {
            if (route.kind !== 'catalog-list') {
              navigate({ kind: 'catalog-list', collection: collectionName });
            }
          }}
        >
          {t('catalogTabProducts')}
        </TabsTrigger>
        <TabsTrigger value="categories">{t('catalogTabCategories')}</TabsTrigger>
      </TabsList>
    </Tabs>
  );

  // Task 6 (blog entries), Шаг 2 (защита прямого URL): у плоской коллекции
  // вкладки категорий нет вовсе — руками набранный
  // `#/catalog/<flat>/categories` должен сразу открыть список, а не
  // CategoriesTab (белый экран без переключателя над собой). Вынесено в
  // переменную, а не инлайн ниже: сам `!loading && !loadError && itemSchema`
  // остаётся в JSX-условиях — там он ещё и сужает тип itemSchema до
  // `JsonSchemaDef` для ProductForm дальше по дереву.
  const wantsCategoriesTab = route.kind === 'catalog-categories' && !flatCollection;

  return (
    <div className="min-h-screen bg-background">
      {/* A2 (каталог-UX): собственного хедера больше нет — бренд, хлебная
          крошка (включая label коллекции) и кнопка «назад к редактору»
          живут в едином хедере App.tsx. */}
      {/* B1 (final review): page-level build-visibility banner — see
          `buildStatus`'s doc comment. Rendered above the loading/split
          guards below so it survives a delete's list-pane navigation. */}
      {buildStatus && (
        <p
          className={cn(
            'm-0 border-b border-border bg-card px-4 py-2 text-xs text-muted-foreground',
            buildStatusKind === 'error' && 'text-status-error',
            buildStatusKind === 'warning' && 'text-status-warning',
            buildStatusKind === 'success' && 'text-status-success',
          )}
          // Round-2 (cheap fix): the banner updates itself out-of-band from
          // any click (a background poll), so a screen reader wouldn't
          // otherwise notice it changed at all — "polite" announces each
          // update without interrupting whatever the client is doing.
          aria-live="polite"
        >
          {buildStatus}
        </p>
      )}

      {loading && (
        <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background text-muted-foreground">
          <Loader2 className="size-8 animate-spin" />
          <span className="text-sm">{t('appLoading')}</span>
        </div>
      )}

      {!loading && loadError && <p className="p-4 text-sm text-status-error">{loadError}</p>}

      {!loading && !loadError && !itemSchema && (
        <p className="p-4 text-sm text-status-error">{t('catalogUnknownCollection')}</p>
      )}

      {!loading && !loadError && itemSchema && wantsCategoriesTab && (
        // A5 (спека D5): вкладка «Категории» — рендерит СВОЮ двухпанельную
        // сетку (дерево слева, карточка справа) и сама владеет данными
        // категорий (единственный fetchCollection('categories')); слой даёт
        // ей только кэшированный листинг товаров (счётчики дерева), шапку с
        // переключателем и точки обратной связи: dirty (общий guard),
        // свежую value (пикеры/группировка) и pollBuildStatus (page-level
        // баннер сборки выше — он переживает уход со вкладки).
        <CategoriesTab
          entries={entries ?? []}
          switcher={paneTabs}
          onDirtyChange={setCategoriesDirty}
          onCategoriesValue={setCategoriesValue}
          onPublished={() => void pollBuildStatus()}
        />
      )}

      {!loading && !loadError && itemSchema && !wantsCategoriesTab && (
        // A3 (спека D2): двухпанельная сетка. Список слева ВСЕГДА смонтирован
        // (его состояние поиска/фильтров живёт в CatalogList и переживает
        // открытие формы); справа — форма или плейсхолдер. Одна колонка на
        // мобильном (<900px, catalogSplitClassName) переключается по
        // `screen`, не по route — deep-link, пока openEdit читает запись,
        // показывает список, как и раньше.
        <div className={catalogSplitClassName}>
          <div
            className={cn(
              catalogPaneListClassName,
              screen === 'form' && catalogPaneHiddenOnMobileClassName,
            )}
          >
            {flatCollection ? null : paneTabs}
            <CatalogList
              entries={entries ?? []}
              // Живой прогон 2026-09-06: `groupCategoryOptions` ниже — дерево
              // категорий САЙТА (buildCategoryOptions(categoriesValue)), а не
              // признак самой этой коллекции — сайт вполне может держать
              // категории у ДРУГОЙ (товарной) entries-коллекции, пока эта
              // (блог) плоская. Без этого условия список блога получал чужой
              // фильтр-дропдаун и записи без `category` схлопывались в ложную
              // группу «Без категории N из N» — `filterAndGroupEntries`
              // считает коллекцию безкатегорийной только по ПУСТЫМ options
              // (см. её doc comment), а не по признаку самой коллекции.
              groupCategoryOptions={flatCollection ? [] : groupCategoryOptions}
              categoriesValue={categoriesValue}
              siteUrl={me?.siteUrl ?? ''}
              hasPreviewContext={Boolean(me && listContract)}
              routeBase={listContract?.routeBase ?? ''}
              uploadCache={uploadCacheRef.current}
              collectionName={collectionName}
              navigate={navigate}
              activeSlug={screen === 'form' ? editingSlug : null}
              openEditError={openEditError}
              collapsedGroups={collapsedGroups}
              onToggleGroup={toggleGroup}
              hasHitChip={hasHitChip}
              hasNewChip={hasNewChip}
              hasBrands={hasBrands}
            />
          </div>
          <div
            className={cn(
              catalogPaneMainClassName,
              screen !== 'form' && catalogPaneHiddenOnMobileClassName,
            )}
          >
            {screen === 'form' ? (
              <ProductForm
                collectionName={collectionName}
                navigate={navigate}
                itemSchema={itemSchema}
                entryContract={entryContract}
                listContract={listContract}
                uploadCache={uploadCacheRef.current}
                categoryOptions={categoryOptionsForForm}
                formLoading={formLoading}
                editingSlug={editingSlug}
                formFrontmatter={formFrontmatter}
                savedFormFrontmatter={savedFormFrontmatter}
                formBody={formBody}
                onBodyChange={setFormBody}
                onFieldChange={(fieldPath, v) =>
                  setFormFrontmatter((prev) => setByDotPath(prev, fieldPath, v))
                }
                onClearFieldError={clearFieldError}
                displayFieldErrors={displayFieldErrors}
                formPending={formPending}
                formStatus={formStatus}
                formStatusKind={formStatusKind}
                staleAfterSave={staleAfterSave}
                conflictPending={conflictPending}
                deletedElsewhere={deletedElsewhere}
                categoryBlocksPublish={categoryIsForkOrMissing}
                formActions={formActions}
                missingRequired={missingRequired}
                deleteConflictPending={deleteConflictPending}
                publishedUrl={publishedUrl}
                confirmingDelete={confirmingDelete}
                onConfirmingDeleteChange={setConfirmingDelete}
                onSubmit={(draft) => void submit(draft)}
                onDelete={() => void performDelete()}
                onRetryRefresh={retryRefresh}
                onLoadFreshVersion={() => void loadFreshVersion()}
                onRefreshListThenBack={refreshListThenBackToList}
                onDeletedElsewhereBack={() => {
                  // A2: recovery-выход (записи больше нет) — как в
                  // performDelete: сброс + replace мимо guard'а, ведь
                  // подтверждать «потерю» правок удалённой записи не с чем.
                  backToList();
                  replace({ kind: 'catalog-list', collection: collectionName });
                }}
              />
            ) : (
              // Пустое состояние правой панели (route list, ≥900px): подсказка
              // + ссылка на категории (спека D2/D3 — «Изменить категории» из
              // пустого состояния формы).
              <div className="rounded-lg border border-dashed border-border p-8 text-center">
                <p className="text-xs leading-normal text-muted-foreground">
                  {t('catalogPickHint')}
                </p>
                {/* Ревью Task 6 (blog entries), фикс-раунд: у плоской
                    коллекции (блог) категорий не существует — ссылка на
                    несуществующий экран здесь так же не к месту, как в
                    ProductForm.tsx (тот же flatCollection, уже вычисленный
                    выше по этому же itemSchema). */}
                {!flatCollection && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="mb-2.5 mt-1"
                    onClick={() =>
                      navigate({ kind: 'catalog-categories', collection: collectionName })
                    }
                  >
                    {t('catalogEditCategories')}
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Sets a (possibly nested, dot-separated) path on a shallow-cloned copy of
 *  `obj` — mirrors FieldInput's `dotPath` convention (see SchemaForm.tsx)
 *  for the object-branch's nested fields. No `productSchema`/`categorySchema`
 *  field is `type: 'object'` today, so in practice every path here is a
 *  single segment; the recursive case exists so a future nested field
 *  wouldn't silently misbehave. */
function setByDotPath(
  obj: Record<string, unknown>,
  dotPath: string,
  value: unknown,
): Record<string, unknown> {
  const dot = dotPath.indexOf('.');
  if (dot === -1) {
    // Task 8 (blog): `undefined` is SchemaForm's date branch clearing an
    // optional date (`format: 'date'`) back to empty — write it as an
    // ABSENT key, not a `value: undefined` property. `''` would round-trip
    // to a real string on save and fail the server's pattern check on
    // publish (content-service.test.ts «отсутствующая optional-дата…»); a
    // present `key: undefined` is no better — `JSON.stringify` drops it
    // silently, so it would still serialize wrong the moment this
    // frontmatter is actually saved, just later and less visibly. Deleting
    // the key here is the one shape that's correct at every step: dirty-diff
    // (`JSON.stringify` comparison in SchemaForm.tsx), the live-patch
    // preview, and the eventual gray-matter write in entries-service.ts all
    // see "field never set", matching the server's own
    // `dropBlankFieldsForDraft` convention for what "not filled in" means.
    if (value === undefined) {
      const next = { ...obj };
      delete next[dotPath];
      return next;
    }
    return { ...obj, [dotPath]: value };
  }
  const head = dotPath.slice(0, dot);
  const rest = dotPath.slice(dot + 1);
  const child = (obj[head] ?? {}) as Record<string, unknown>;
  return { ...obj, [head]: setByDotPath(child, rest, value) };
}
