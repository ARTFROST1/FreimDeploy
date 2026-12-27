import { Fragment, useCallback, useEffect, useState } from 'react';
import { Loader2, LogOut, Moon, Sun, Monitor, type LucideIcon } from 'lucide-react';
import {
  Button,
  useTheme,
  type Theme,
  Breadcrumb,
  BreadcrumbList,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@fd/uikit';
import {
  checkAuth,
  logout,
  fetchSchema,
  listEntries,
  fetchCollection,
  type EntriesContract,
} from './api';
import { LoginPage } from './LoginPage';
import { ChangePasswordPage } from './ChangePasswordPage';
import { SecurityPage } from './SecurityPage';
import { CatalogLayout } from './CatalogLayout';
import { Editor } from './Editor';
import { useRoute } from './use-route';
import { formatRoute, type Route } from './lib/route';
import { hasCategoriesRef } from './lib/collection-caps';
import { prefetch, clearPrefetch, catalogListKey, collectionKey } from './lib/prefetch';
import { t, ru } from './i18n';

// Тот же цикл dark → light → system, что у переключателя темы панели
// (ui/src/components/sidebar.tsx) — одна кнопка-иконка вместо выпадающего
// списка, потому что хедер портала и так тесный (крошки + кнопки коллекций).
const THEME_ORDER: Theme[] = ['dark', 'light', 'system'];
const THEME_ICON: Record<Theme, LucideIcon> = { dark: Moon, light: Sun, system: Monitor };
const THEME_LABEL: Record<Theme, string> = {
  dark: t('themeDark'),
  light: t('themeLight'),
  system: t('themeSystem'),
};

/** Сегмент хлебной крошки: `to` — куда ведёт клик; активный (последний)
 *  сегмент кликабельным не бывает и `to` не несёт. */
interface Crumb {
  label: string;
  to?: Route;
}

export function App() {
  // A2 (каталог-UX): экраны выбираются hash-роутом (см. use-route.ts /
  // lib/route.ts), а не булевыми show*-флагами — deep-links и кнопка
  // «назад» браузера работают из коробки, dirty-guard один на все переходы.
  const { route, navigate, replace, dirtyRef } = useRoute();

  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  // Mirrors `portal_clients.must_change_password`. While true the editor is not
  // rendered at all — not as a UX nicety but because the server answers 403
  // PASSWORD_CHANGE_REQUIRED to every /api/content/* call until it is cleared
  // (src/middleware/password-gate.ts), so an editor shown here could only fail.
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [totpEnabled, setTotpEnabled] = useState(false);
  // Nav-button labels for `schema.entries`, keyed by collection name. Fetched
  // here — independently of Editor's own `fetchSchema()` call — because
  // Editor doesn't mount at all on the catalog/security routes, and the
  // header (which needs to know whether to show a "Каталог" button at
  // all, what to label it, and what the breadcrumb's collection segment
  // says) is rendered by App regardless of which screen is showing. This is
  // a second `GET /api/me/schema` request rather than a lift of Editor's
  // state — the response is small and the browser can cache it; duplicating
  // one cheap GET is simpler than threading schema state through a prop
  // Editor was never designed to accept.
  //
  // Пересмотрено 2026-09-03 (§5.3, «схема запрашивается трижды»): третий
  // независимый источник — CatalogLayout.tsx. Решение оставлено прежним, и
  // вот почему. Расхождения трёх копий на экране быть не может: схема сайта
  // МЕНЯЕТСЯ ТОЛЬКО ПЕРЕСБОРКОЙ САЙТА, портал её не пишет никогда
  // (см. инвариант 10 карты docs/map/portal.md), а серверный кэш (60 с,
  // single-flight) делает три попадания одним запросом к GitHub. Общий
  // контекст на React стоил бы дороже, чем лечит: он не тестируется по
  // конвенции фронт-тестов (чистые хелперы в lib/, .tsx не импортируем), а
  // владеть им пришлось бы App — единственному экрану, который обязан
  // пережить падение схемы (у него это `.catch(() => setEntries({}))`, у
  // CatalogLayout — экран ошибки; общий провайдер сплавил бы две разные
  // политики отказа в одну). Менять это стоит вместе с появлением ВТОРОГО
  // общего состояния на трёх экранах, а не ради одного дешёвого GET.
  const [entries, setEntries] = useState<Record<string, EntriesContract> | null>(null);

  const { theme, setTheme } = useTheme();
  const ThemeIcon = THEME_ICON[theme];
  function cycleTheme() {
    const idx = THEME_ORDER.indexOf(theme);
    setTheme(THEME_ORDER[(idx + 1) % THEME_ORDER.length]!);
  }

  useEffect(() => {
    checkAuth()
      .then((r) => {
        setAuthenticated(r.authenticated);
        setMustChangePassword(r.mustChangePassword);
        setTotpEnabled(r.totpEnabled);
      })
      .catch(() => setAuthenticated(false));
  }, []);

  // Only once the client can actually reach content routes (past the
  // password gate) — matches the guard Editor.tsx's own schema fetch is
  // implicitly subject to (mounting only happens after that point). Best
  // effort: a failure here just means no "Каталог" button, not a broken app.
  useEffect(() => {
    if (!authenticated || mustChangePassword) return;
    fetchSchema()
      .then((doc) => setEntries(doc.entries ?? {}))
      .catch(() => setEntries({}));
  }, [authenticated, mustChangePassword]);

  // Экраны с несохранёнными правками (Editor, CatalogLayout) репортят сюда;
  // guard в use-route.ts читает ref при каждой hash-навигации. Ref, не
  // useState — репорт не должен вызывать перерендер App.
  const reportDirty = useCallback(
    (hasUnsaved: boolean) => {
      dirtyRef.current = hasUnsaved;
    },
    [dirtyRef],
  );

  if (authenticated === null) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background text-muted-foreground">
        <Loader2 className="size-8 animate-spin" />
        <span className="text-sm">{t('appLoading')}</span>
      </div>
    );
  }
  if (!authenticated) {
    return (
      <LoginPage
        onLoggedIn={({ mustChangePassword: forced }) => {
          setMustChangePassword(forced);
          setAuthenticated(true);
        }}
      />
    );
  }
  if (mustChangePassword) {
    return <ChangePasswordPage forced onChanged={() => setMustChangePassword(false)} />;
  }

  const collectionLabel = (name: string) => entries?.[name]?.label || name;

  /**
   * Ускорение портала, пакет 3 (2026-08-19): наведение на кнопку каталога
   * начинает РОВНО те запросы, которые сделает CatalogLayout при открытии
   * (см. его загрузочный эффект) — к моменту клика ответ обычно уже здесь.
   * Прогрев best-effort: не сработал — экран просто грузится как раньше.
   */
  const prefetchCatalog = (name: string) => {
    prefetch(catalogListKey(name), () => listEntries(name));
    prefetch(collectionKey('categories'), () => fetchCollection('categories'));
  };

  // Хлебная крошка: путь к текущему экрану; последний сегмент — активный,
  // не кликабелен. Клики — обычные <a href="#/..."> (см. рендер ниже), т.е.
  // проходят через тот же hashchange-guard, что и любая навигация.
  const crumbs: Crumb[] = [
    {
      label: t('crumbEditor'),
      ...(route.kind === 'editor' ? {} : { to: { kind: 'editor' } as Route }),
    },
  ];
  if (
    route.kind === 'catalog-list' ||
    route.kind === 'catalog-new' ||
    route.kind === 'catalog-entry' ||
    route.kind === 'catalog-categories'
  ) {
    crumbs.push({
      label: collectionLabel(route.collection),
      ...(route.kind === 'catalog-list'
        ? {}
        : { to: { kind: 'catalog-list', collection: route.collection } as Route }),
    });
    if (route.kind === 'catalog-new') crumbs.push({ label: t('crumbNewEntry') });
    if (route.kind === 'catalog-entry') crumbs.push({ label: route.slug });
    // Ревью Task 6 (blog entries), фикс-раунд: у плоской коллекции (блог)
    // вкладки категорий нет — CatalogLayout при прямом URL
    // `#/catalog/blog/categories` рендерит список, а не CategoriesTab (см.
    // wantsCategoriesTab там же). Крошка должна отражать то же самое, а не
    // маршрут как есть — иначе она честно показывает раздел, которого на
    // экране просто нет.
    if (
      route.kind === 'catalog-categories' &&
      hasCategoriesRef(entries?.[route.collection]?.itemSchema)
    ) {
      crumbs.push({ label: t('crumbCategories') });
    }
  }
  if (route.kind === 'security') crumbs.push({ label: t('securityOpen') });

  function renderScreen() {
    switch (route.kind) {
      case 'security':
        // Checked after the password gate on purpose: a client who still owes
        // a password change must deal with that first, and the server would
        // 403 the content routes behind this screen anyway.
        return <SecurityPage totpEnabled={totpEnabled} onTotpChange={setTotpEnabled} />;
      case 'catalog-list':
      case 'catalog-new':
      case 'catalog-entry':
      case 'catalog-categories':
        // key: смена коллекции в hash — это другой каталог целиком, чистый
        // remount вместо доверия внутренним сбросам по prop-изменению.
        // catalog-categories (A5, спека D5) — вкладка ВНУТРИ CatalogLayout
        // (CategoriesTab.tsx) под тем же key: переключение «Товары ↔
        // Категории» не размонтирует слой, его листинг товаров остаётся
        // кэшем для счётчиков дерева категорий.
        return (
          <CatalogLayout
            key={`catalog-${route.collection}`}
            route={route}
            navigate={navigate}
            replace={replace}
            onDirtyChange={reportDirty}
          />
        );
      case 'editor':
        return <Editor key="editor" onDirtyChange={reportDirty} />;
    }
  }

  return (
    <div>
      {/* Переполнение шапки — минорный долг финального ревью редизайна
          (2026-09-03). Правая группа была `shrink-0` целиком, а несёт она
          кнопки коллекций, чьи подписи и количество приходят из
          `content.schema.json` САЙТА КЛИЕНТА: длина не ограничена ничем, а
          коллекций может быть не одна. Поэтому «переполняется на ~700px» —
          это наблюдение на одном стенде, а не инвариант: при подписи подлиннее
          шапка вылезала бы и на широком экране, и наоборот. Чинится
          content-independent — ничто справа не «нерушимо шире окна»:
          подпись коллекции усыхает многоточием (полная — в `title`), брендовая
          строка и подпись «Выйти» уходят на узком вьюпорте, крошка и так
          сжимается до нуля (`min-w-0 flex-1`).

          Порог — обычная media-query (`max-[640px]:`), а не контейнерный
          запрос, как в Toolbar.tsx (CMS-F29): тулбару достаётся окно минус
          сайдбар редактора, и его вопрос — «сколько места у ЭТОЙ полосы»;
          шапка же лежит на всю ширину документа, ей окно и есть контейнер. */}
      <header className="flex h-[52px] shrink-0 items-center gap-3 border-b border-border bg-card px-4">
        <span className="shrink-0 text-[15px] font-bold max-[640px]:hidden">
          {t('siteEditorBrand')}
        </span>
        <Breadcrumb aria-label={t('crumbsNavLabel')} className="min-w-0 flex-1">
          <BreadcrumbList className="flex-nowrap overflow-hidden">
            {crumbs.map((crumb, i) => (
              <Fragment key={i}>
                {i > 0 && <BreadcrumbSeparator />}
                <BreadcrumbItem className="min-w-0">
                  {crumb.to ? (
                    <BreadcrumbLink href={formatRoute(crumb.to)} className="truncate">
                      {crumb.label}
                    </BreadcrumbLink>
                  ) : (
                    <BreadcrumbPage className="truncate">{crumb.label}</BreadcrumbPage>
                  )}
                </BreadcrumbItem>
              </Fragment>
            ))}
          </BreadcrumbList>
        </Breadcrumb>
        <div className="ml-auto flex min-w-0 items-center gap-2">
          {Object.entries(entries ?? {}).map(([name, contract]) => (
            <Button
              key={name}
              type="button"
              variant="outline"
              size="sm"
              className="min-w-0"
              // Подпись клиентская и любой длины — полная остаётся в подсказке,
              // видимая усыхает многоточием, а не выталкивает «Выйти» за край.
              title={contract.label || name}
              onPointerEnter={() => prefetchCatalog(name)}
              onFocus={() => prefetchCatalog(name)}
              onClick={() => navigate({ kind: 'catalog-list', collection: name })}
            >
              <span className="truncate">{contract.label || name}</span>
            </Button>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => navigate({ kind: 'security' })}
          >
            {t('securityOpen')}
          </Button>
          <button
            type="button"
            onClick={cycleTheme}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            aria-label={ru.themeToggleLabel(THEME_LABEL[theme])}
            title={ru.themeToggleLabel(THEME_LABEL[theme])}
          >
            <ThemeIcon className="size-4" />
          </button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            // Ниже 640px остаётся одна иконка — тем же приёмом, что подписи
            // Toolbar.tsx; имя действия при этом не теряется ни для
            // скринридера, ни для подсказки.
            aria-label={t('logout')}
            title={t('logout')}
            onClick={() => {
              // Logout — единственный уход с экрана, который НЕ является
              // hash-навигацией (hashchange-guard его не видит), поэтому
              // подтверждение здесь своё, но по тому же dirtyRef и с тем же
              // текстом, что у route-guard'а.
              if (dirtyRef.current && !window.confirm(t('routeDiscardConfirm'))) return;
              dirtyRef.current = false;
              // Прогретые ответы — данные ЭТОГО клиента: вкладка может пойти
              // на второй логин, и чужому они не принадлежат (TTL 30 с окно
              // маленькое, но закрываем его явно).
              clearPrefetch();
              void logout().then(() => {
                // Спека D1: после выхода hash сбрасывается на '#/' — иначе
                // следующий вход воскресит чужой deep-link. replace, не
                // navigate: guard уже пройден, запись в историю не нужна.
                replace({ kind: 'editor' });
                setAuthenticated(false);
              });
            }}
          >
            <LogOut className="size-4" />
            <span className="max-[640px]:hidden">{t('logout')}</span>
          </Button>
        </div>
      </header>
      {renderScreen()}
    </div>
  );
}
