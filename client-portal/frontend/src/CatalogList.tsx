import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { badgeVariants, Button, Input, cn } from '@fd/uikit';
import { readEntry, type EntrySummary } from './api';
import { fieldControlClassName, type UploadCache } from './SchemaForm';
import { resolvePreview } from './image-preview';
import { filterAndGroupEntries } from './lib/filter-entries';
import type { CategoryOption } from './lib/category-options';
import { buildEntryUrl, isForkCategory } from './lib/entry-url';
import type { Route } from './lib/route';
import { prefetch, entryKey, PREFETCH_DWELL_MS } from './lib/prefetch';
import { t, ru } from './i18n';

/**
 * Левая панель каталога (каталог-UX A3, спека D2): тулбар (поиск,
 * фильтр-дропдаун по дереву категорий, чипы «Черновики/Хиты/Новинки»,
 * «+ Добавить товар») и группы строк. ЧИСТО презентационный компонент —
 * данные листинга живут в CatalogLayout.tsx; вся фильтрация и группировка
 * идут ТОЛЬКО через lib/filter-entries.filterAndGroupEntries (drift-guard:
 * __tests__/catalog-split.test.ts), никакой локальной копии groupEntries.
 *
 * Состояние поиска/фильтров живёт здесь: компонент смонтирован всё время
 * жизни каталога (при открытой форме список не размонтируется — на <900px
 * его прячет CSS по data-pane), так что фильтры переживают открытие/закрытие
 * товара. Свёрнутость групп — в layout (переживала бы и ремоунт списка).
 *
 * Дерево категорий сюда подаётся НЕфильтрованным (`groupCategoryOptions`,
 * без mode — см. CatalogLayout) — инвариант D2: группы обязаны знать и
 * fork-категории, и legacy-ссылки на них; leaf-версия дерева — только у
 * формы товара. Живой прогон 2026-09-06: для ПЛОСКОЙ коллекции (нет
 * категорий вовсе — блог) CatalogLayout подаёт сюда `[]`, а не дерево
 * категорий САЙТА — этот компонент сам не знает, плоская коллекция или нет,
 * он лишь честно рисует то, что получил (фильтр-дропдаун скрыт при пустых
 * options, группировка — см. filterAndGroupEntries).
 */
export function CatalogList({
  entries,
  groupCategoryOptions,
  categoriesValue,
  siteUrl,
  hasPreviewContext,
  routeBase,
  uploadCache,
  collectionName,
  navigate,
  activeSlug,
  openEditError,
  collapsedGroups,
  onToggleGroup,
  hasHitChip,
  hasNewChip,
  hasBrands,
}: {
  entries: EntrySummary[];
  groupCategoryOptions: CategoryOption[];
  categoriesValue: unknown;
  siteUrl: string;
  /** `me && listContract` из CatalogLayout — без них строке не из чего
   *  строить ссылку «Открыть страницу» (тот же гейт, что был в CatalogPage). */
  hasPreviewContext: boolean;
  routeBase: string;
  uploadCache: UploadCache;
  collectionName: string;
  navigate: (route: Route) => void;
  /** slug открытого в форме товара — его строка подсвечена; null — формы нет. */
  activeSlug: string | null;
  openEditError: string | null;
  collapsedGroups: ReadonlySet<string>;
  onToggleGroup: (key: string) => void;
  /** Task 9 (blog entries): `hasProperty(itemSchema, 'isHit' | 'isNew')` из
   *  CatalogLayout — товарные чипы «Хит»/«Новинка» рендерятся только у
   *  коллекций, где эти поля вообще есть (иначе фильтр по отсутствующему
   *  полю прятал бы весь список). «Черновики» — безусловно, `draft` есть
   *  у всех entries. */
  hasHitChip: boolean;
  hasNewChip: boolean;
  /** Живой прогон 2026-09-06: `hasProperty(itemSchema, 'brands')` из
   *  CatalogLayout — плейсхолдер поиска ниже упоминает «бренд» только у
   *  коллекций, где такое поле вообще есть в itemSchema (иначе у блога
   *  плейсхолдер обещал бы несуществующее поле). */
  hasBrands: boolean;
}) {
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [onlyDraft, setOnlyDraft] = useState(false);
  const [onlyHit, setOnlyHit] = useState(false);
  const [onlyNew, setOnlyNew] = useState(false);

  const groups = useMemo(
    () =>
      filterAndGroupEntries(entries, groupCategoryOptions, search, {
        categoryId: categoryFilter || null,
        onlyDraft,
        onlyHit,
        onlyNew,
      }),
    [entries, groupCategoryOptions, search, categoryFilter, onlyDraft, onlyHit, onlyNew],
  );

  const chips: Array<{
    label: string;
    active: boolean;
    toggle: () => void;
  }> = [
    {
      label: t('catalogChipDrafts'),
      active: onlyDraft,
      toggle: () => setOnlyDraft((v) => !v),
    },
    hasHitChip && {
      label: t('catalogChipHits'),
      active: onlyHit,
      toggle: () => setOnlyHit((v) => !v),
    },
    hasNewChip && {
      label: t('catalogChipNew'),
      active: onlyNew,
      toggle: () => setOnlyNew((v) => !v),
    },
  ].filter((c): c is { label: string; active: boolean; toggle: () => void } => Boolean(c));

  return (
    <div>
      {/* M5 (deep-hunt): openEdit's own read failure — scoped here (not
          `loadError`) so the rest of the list stays fully usable: search,
          "Добавить товар" and every other row. */}
      {openEditError && (
        <p className="mb-3 text-sm text-status-error" role="alert">
          {openEditError}
        </p>
      )}
      <div className="flex items-center gap-3">
        <Input
          className="flex-1"
          placeholder={
            hasBrands ? t('catalogSearchPlaceholder') : t('catalogSearchPlaceholderNoBrand')
          }
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button onClick={() => navigate({ kind: 'catalog-new', collection: collectionName })}>
          {t('catalogAdd')}
        </Button>
      </div>
      <div className="mt-2 mb-1 flex flex-wrap items-center gap-2">
        {/* Живой прогон 2026-09-06: у плоской коллекции (блог) CatalogLayout
            подаёт сюда пустой `groupCategoryOptions` (см. его doc comment) —
            без этого условия комбобокс всё равно рендерился бы, просто с
            одним неубираемым «Все категории» и без единого реального пункта,
            что на экране без категорий бессмысленно и сбивает с толку не
            меньше, чем чужие категории сайта. */}
        {groupCategoryOptions.length > 0 && (
          <select
            className={cn(fieldControlClassName, 'flex-1 min-w-[140px]')}
            aria-label={t('catalogCategoryFilterLabel')}
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
          >
            <option value="">{t('catalogAllCategories')}</option>
            {groupCategoryOptions.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.depth === 1 ? `— ${opt.name}` : opt.name}
              </option>
            ))}
          </select>
        )}
        {chips.map((chip) => (
          <Button
            key={chip.label}
            type="button"
            variant={chip.active ? 'default' : 'outline'}
            size="sm"
            aria-pressed={chip.active}
            onClick={chip.toggle}
          >
            {chip.label}
          </Button>
        ))}
      </div>
      {entries.length === 0 && (
        <p className="mt-3.5 text-xs leading-normal text-muted-foreground">{t('catalogEmpty')}</p>
      )}
      {entries.length > 0 && groups.length === 0 && (
        <p className="mt-3.5 text-xs leading-normal text-muted-foreground">
          {t('catalogNoMatches')}
        </p>
      )}

      {groups.map((group) => {
        const key = group.id ?? '__none__';
        const collapsed = collapsedGroups.has(key);
        const rows = group.items.map((entry) => (
          <CatalogRow
            key={entry.slug}
            entry={entry}
            uploadCache={uploadCache}
            active={entry.slug === activeSlug}
            onPrefetch={() =>
              prefetch(entryKey(collectionName, entry.slug), () =>
                readEntry(collectionName, entry.slug),
              )
            }
            onClick={() =>
              navigate({
                kind: 'catalog-entry',
                collection: collectionName,
                slug: entry.slug,
              })
            }
            // I4 (final review): the row's own "open page" link — only
            // for a published entry (draft !== true), same source
            // (`buildEntryUrl`, lib/entry-url) openEdit/submit use for
            // the form's link. Round-2: never for a fork-category
            // product (see `isForkCategory`).
            publishedUrl={
              entry.frontmatter['draft'] !== true &&
              hasPreviewContext &&
              !isForkCategory(categoriesValue, entry.frontmatter['category'])
                ? buildEntryUrl(
                    siteUrl,
                    routeBase,
                    categoriesValue,
                    entry.frontmatter['category'],
                    entry.slug,
                  )
                : null
            }
          />
        ));
        // Task 9 (blog entries): плоская коллекция без категорий даёт ровно
        // одну группу с пустым именем (`filterAndGroupEntries`) — заголовок
        // «Без категории» тут бессмысленный (категорий не существует вовсе),
        // поэтому шапку группы вообще не рендерим; сама секция и её
        // сворачивание не нужны без заголовка — список показывается плоско.
        if (group.name === '') {
          return (
            <div key={key} className="mt-5 space-y-1.5">
              {rows}
            </div>
          );
        }
        return (
          <section key={key} className="mt-5">
            <button
              type="button"
              className="flex w-full items-center gap-1.5 text-left text-xs font-semibold uppercase tracking-wide text-foreground/60 hover:text-foreground"
              aria-expanded={!collapsed}
              onClick={() => onToggleGroup(key)}
            >
              {collapsed ? (
                <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                {group.name}
              </span>
              <span className="shrink-0 font-normal normal-case tracking-normal">
                {ru.catalogGroupCounter(group.visibleCount, group.totalCount)}
              </span>
            </button>
            {!collapsed && <div className="mt-2 space-y-1.5">{rows}</div>}
          </section>
        );
      })}
    </div>
  );
}

/**
 * One list row: thumbnail + title + price + badges, plus (I4, final review)
 * an "open page ↗" link for a published entry. The clickable body is a
 * `<button>` (not a `<div onClick>`) so it's keyboard-focusable/activatable
 * like every other control in this portal — but a `<button>` may not
 * validly CONTAIN an `<a>` (both are interactive), so the link is a SIBLING
 * of the button inside a wrapping `<div>`, not nested inside it, even though
 * visually they still read as one row. A3: `active` подсвечивает строку
 * открытого в форме товара (двухпанельный режим).
 */
function CatalogRow({
  entry,
  uploadCache,
  active,
  onClick,
  onPrefetch,
  publishedUrl,
}: {
  entry: EntrySummary;
  uploadCache: UploadCache;
  active: boolean;
  onClick: () => void;
  /** Прогрев записи «на наведении» (ускорение портала, пакет 3): запускается
   *  не сразу, а после DWELL_MS удержания — иначе проход мышью по списку
   *  выстрелил бы запросом на каждую строку. */
  onPrefetch: () => void;
  /** `buildEntryUrl(...)` for a published entry (`frontmatter.draft !==
   *  true`), else `null` — the caller decides publish status, this only
   *  renders what it's given. */
  publishedUrl: string | null;
}) {
  // Прогрев запускается только если мышь задержалась на строке: скольжение
  // по списку из сотни товаров не должно выстреливать сотню запросов.
  const dwellRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelDwell = () => {
    if (dwellRef.current !== null) {
      clearTimeout(dwellRef.current);
      dwellRef.current = null;
    }
  };
  const startDwell = () => {
    cancelDwell();
    dwellRef.current = setTimeout(onPrefetch, PREFETCH_DWELL_MS);
  };
  // Размонтирование (смена фильтра, уход с экрана) не должно оставить
  // висящий таймер, который дёрнет прогрев уже мёртвой строки.
  useEffect(() => cancelDwell, []);

  const fm = entry.frontmatter;
  const titleText =
    typeof fm['title'] === 'string' && fm['title'] ? (fm['title'] as string) : entry.slug;
  const priceText = typeof fm['price'] === 'string' ? (fm['price'] as string) : '';
  const previewSrc = resolvePreview(fm['image'], uploadCache);
  return (
    <div className="flex items-stretch gap-1.5">
      <button
        className={cn(
          'flex min-w-0 flex-1 items-center gap-3 rounded-lg border border-border bg-card p-2 text-left text-foreground hover:border-ring/45 hover:shadow-sm',
          active && 'border-ring bg-primary/10',
        )}
        onClick={onClick}
        onPointerEnter={startDwell}
        onPointerLeave={cancelDwell}
        onFocus={onPrefetch}
        aria-current={active || undefined}
      >
        {previewSrc ? (
          // CMS-F4: lazy — каталог на сотни товаров не выстреливает всеми
          // миниатюрами разом в rate-limit-бюджет.
          <img
            className="size-11 shrink-0 rounded-md border border-border bg-secondary object-cover"
            src={previewSrc}
            alt=""
            loading="lazy"
            decoding="async"
          />
        ) : (
          <div
            className="size-11 shrink-0 rounded-md border border-dashed border-border bg-secondary"
            aria-hidden="true"
          />
        )}
        <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[13.5px] font-semibold">
          {titleText}
        </span>
        {priceText && (
          <span className="shrink-0 text-[13px] text-muted-foreground">{priceText}</span>
        )}
        {/* Минорный долг финального ревью редизайна (2026-09-03): здесь были
            три `<Badge>`, а `Badge` из @fd/uikit рендерит `<div>` — внутри
            `<button>` это невалидная разметка (контент-модель кнопки —
            phrasing content, `<div>` в неё не входит). Браузер такое чинит
            по-своему: `<div>` вытесняется ИЗ кнопки, и HTML-дерево
            расходится с тем, что написано в JSX. Здесь нужен ровно вид
            бэйджа, а не его тег, поэтому берём `badgeVariants` (те же
            классы) на `<span>`. Правка @fd/uikit не требуется. */}
        <span className="flex shrink-0 gap-1">
          {fm['isHit'] === true && (
            <span className={cn(badgeVariants({ variant: 'outline' }), 'font-normal')}>
              {t('catalogBadgeHit')}
            </span>
          )}
          {fm['isNew'] === true && (
            <span className={cn(badgeVariants({ variant: 'outline' }), 'font-normal')}>
              {t('catalogBadgeNew')}
            </span>
          )}
          {fm['draft'] === true && (
            <span className={cn(badgeVariants({ variant: 'outline' }), 'font-normal')}>
              {t('catalogBadgeDraft')}
            </span>
          )}
        </span>
      </button>
      {publishedUrl && (
        <a
          className="flex w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground hover:border-ring/45 hover:bg-primary/10"
          href={publishedUrl}
          target="_blank"
          rel="noreferrer"
          aria-label={t('catalogOpenPage')}
          title={t('catalogOpenPage')}
        >
          <ExternalLink className="size-4" />
        </a>
      )}
    </div>
  );
}
