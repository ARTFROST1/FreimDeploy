/**
 * Toolbar above the live-site iframe. Left: an «Редактирование | Предпросмотр»
 * segment that flips the overlay mode (postMode into the iframe), followed by
 * undo/redo arrows for the currently open collection's history (see
 * use-history.ts / Editor.tsx). Centre: a page picker (built from the
 * overlay's 'pages' reports, see Editor.tsx) plus the path the iframe is
 * currently showing (from 'url' messages). Right: a link that opens the real
 * site in a new tab.
 *
 * Подписи сворачиваются в одни иконки, когда тесно САМОМУ ТУЛБАРУ, — через
 * контейнерный запрос (`@container` на корне, варианты `@max-[780px]:`).
 *
 * CMS-F29: раньше порог висел на ширине ОКНА (`max-[900px]:hidden`), а тулбару
 * достаётся окно МИНУС фиксированные 420px сайдбара редактора. В полосе
 * 900–1180px подписи были ещё полными, места уже не было, и «Открыть сайт»
 * уезжала за правый край вместе с горизонтальной прокруткой всей страницы:
 * при 1000px ссылка оказывалась на координатах 1063–1173. Ниже 900px сайдбар
 * складывается в колонку, тулбар получает всю ширину — и подписи, наоборот,
 * прятались зря. Контейнерный запрос отвечает на настоящий вопрос («сколько
 * места у ЭТОЙ полосы»), поэтому лечит оба конца сразу. 780px — замер: с
 * подписями содержимое занимает ~753px.
 *
 * Мост из iframe (каталог-UX B, спека D6): когда Editor по 'url'-сообщению
 * определил, что в iframe открыта страница товара entries-коллекции
 * (matchEntryPath в lib/entry-url), он передаёт сюда `onEditEntry`, и рядом с
 * пикером страниц появляется кнопка «Редактировать эту запись» — переход на
 * `#/catalog/<collection>/<slug>` делает сам Editor через formatRoute.
 * Без матча (или на сайте без entries) проп null и кнопки нет.
 */
import { ExternalLink, Pencil, Redo2, Undo2, Eye as EyeIcon } from 'lucide-react';
import { Button, Tabs, TabsList, TabsTrigger } from '@fd/uikit';
import { t } from './i18n';

export type EditMode = 'edit' | 'preview';

export function Toolbar({
  mode,
  onModeChange,
  currentPath,
  pages,
  onNavigate,
  onEditEntry,
  siteUrl,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
}: {
  mode: EditMode;
  onModeChange: (mode: EditMode) => void;
  currentPath: string;
  pages: string[];
  onNavigate: (path: string) => void;
  /** null — текущая страница iframe не похожа на страницу товара */
  onEditEntry: (() => void) | null;
  siteUrl: string;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}) {
  return (
    <div className="@container flex h-12 shrink-0 items-center gap-3 border-b border-border bg-card px-3">
      <Tabs value={mode} onValueChange={(v) => onModeChange(v as EditMode)}>
        <TabsList aria-label={t('editorTabsLabel')}>
          <TabsTrigger value="edit" title={t('editTab')} aria-label={t('editTab')}>
            <Pencil className="size-4" />
            <span className="@max-[780px]:hidden">{t('editTab')}</span>
          </TabsTrigger>
          <TabsTrigger value="preview" title={t('previewTab')} aria-label={t('previewTab')}>
            <EyeIcon className="size-4" />
            <span className="@max-[780px]:hidden">{t('previewTab')}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onUndo}
          disabled={!canUndo}
          title={t('undoTitle')}
          aria-label={t('undoTitle')}
        >
          <Undo2 className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onRedo}
          disabled={!canRedo}
          title={t('redoTitle')}
          aria-label={t('redoTitle')}
        >
          <Redo2 className="size-4" />
        </Button>
      </div>

      {/* `min-w-0` — минорный долг финального ревью редизайна (2026-09-03), и
          это продолжение той же CMS-F29. Ниже 780px пикер становится
          `flex-1`, но у flex-элемента `min-width` по умолчанию `auto`, а
          min-content-ширина <select> — это ширина САМОЙ ДЛИННОЙ опции.
          Пути страниц приходят от сайта клиента и длину имеют любую, поэтому
          без `min-w-0` пикер отказывался сжиматься и выталкивал «Открыть
          сайт» за правый край — ровно тот симптом, который CMS-F29 лечила
          контейнерным запросом. Порог остаётся замеренным, а сжатие —
          гарантированным при любой длине пути.

          Высота — `--fd-control-sm-h` (волна «Скорость и палец»,
          packages/ui/src/styles/tokens.css): нативный `<select>`, Radix
          сюда не встаёт (см. fieldControlClassName в SchemaForm.tsx — тот
          же вывод), поэтому высоту нельзя унаследовать от компонента, но
          можно от общего токена — под `pointer: coarse` пикер, как и
          остальные контролы, растёт до 44px. `h-12` контейнера (строка
          63) не тесна: под тач токен даёт максимум 44px. */}
      <select
        className="h-[var(--fd-control-sm-h)] min-w-0 max-w-[220px] shrink-0 rounded-md border border-input bg-transparent px-2 text-sm text-foreground shadow-sm @max-[780px]:max-w-none @max-[780px]:flex-1"
        aria-label={t('pagesSelectLabel')}
        value={pages.includes(currentPath) ? currentPath : ''}
        onChange={(e) => onNavigate(e.target.value)}
      >
        {/* The select IS the current-page indicator (its value tracks the
            iframe's URL) — no separate breadcrumb, which only duplicated it. */}
        {!pages.includes(currentPath) && (
          <option value="" disabled>
            {currentPath}
          </option>
        )}
        {pages.map((path) => (
          <option key={path} value={path}>
            {path}
          </option>
        ))}
      </select>

      {onEditEntry && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onEditEntry}
          title={t('editThisEntry')}
          aria-label={t('editThisEntry')}
          className="shrink-0"
        >
          <Pencil className="size-4" />
          <span className="@max-[780px]:hidden">{t('editThisEntry')}</span>
        </Button>
      )}

      <a
        href={siteUrl}
        target="_blank"
        rel="noopener noreferrer"
        title={t('openSite')}
        aria-label={t('openSite')}
        className="flex shrink-0 items-center gap-1 whitespace-nowrap text-sm font-semibold text-primary hover:underline"
      >
        <span className="@max-[780px]:hidden">{t('openSite')}</span>
        <ExternalLink className="size-3.5" />
      </a>
    </div>
  );
}
