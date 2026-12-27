import { lazy, Suspense, type ReactNode } from 'react';
import { createBrowserRouter, Navigate } from 'react-router';

import AppLayout from './components/app-layout';
import { FirstRunGate } from './components/first-run-gate';
import ProjectLayout from './components/project-layout';
import ServerLayout from './components/server-layout';
import SettingsLayout from './components/settings-layout';
import { RedirectWithSearch } from './components/redirect-with-search';
import LoginPage from './pages/login';
import NotFoundPage from './pages/not-found';
import { t } from '@/i18n';

/**
 * `/login` и `/not-found` — единственные две страницы панели, оставленные
 * статическим импортом (замер задачи 8а волны «Скорость и палец»,
 * 2026-09-07). Причина не единообразие, а измеренная стоимость: холодный
 * заход всегда идёт `/` → AuthGuard → редирект на `/login`, и с ленивым
 * импортом это ДОБАВЛЯЛО отдельный round trip за чанком логина ПОСЛЕ
 * редиректа — аудит Lighthouse `redirects` стоил 3010 мс из 3.5 с LCP,
 * хотя дробление бандла должно было эту стоимость убрать. Чанк логина весит
 * 2203 байта gzip — дешевле, чем round trip за ним на самом холодном и
 * самом частом пути панели. `not-found` (597 байт gzip) едет тем же
 * маршрутом `*`, который резолвится сразу после того же редиректа при любой
 * неизвестной ссылке, и настолько мал, что отдельный чанк для него не
 * оправдан вовсе.
 *
 * `/setup` (3500 байт) и `/welcome/github` (2517 байт) статике НЕ подлежат —
 * это редкие экраны первого запуска и онбординга, а не путь каждого
 * холодного захода; тащить их каждому — обратная ошибка. НЕ приводи эти
 * четыре страницы к единому стилю без нового замера: `bundle-split.test.ts`
 * держит именно этот список, не больше и не меньше.
 */
const SetupPage = lazy(() => import('./pages/setup'));
const WelcomeGithubPage = lazy(() => import('./pages/welcome-github'));
const DashboardPage = lazy(() => import('./pages/dashboard'));
const NewProjectPage = lazy(() => import('./pages/new-project'));
const ProjectOverviewPage = lazy(() => import('./pages/project-overview'));
const ProjectDeploysPage = lazy(() => import('./pages/project-deploys'));
const DeployConsolePage = lazy(() => import('./pages/deploy-console'));
const ProjectEnvPage = lazy(() => import('./pages/project-env'));
const ProjectLogsPage = lazy(() => import('./pages/project-logs'));
const ProjectSettingsPage = lazy(() => import('./pages/project-settings'));
const ProjectDomainPage = lazy(() => import('./pages/project-domain'));
const ServiceDetailPage = lazy(() => import('./pages/service-detail'));
const ServiceStatusTab = lazy(() =>
  import('./pages/service-detail').then((m) => ({ default: m.ServiceStatusTab })),
);
const ServiceLogsTab = lazy(() =>
  import('./pages/service-detail').then((m) => ({ default: m.ServiceLogsTab })),
);
const ServiceEnvTab = lazy(() =>
  import('./pages/service-detail').then((m) => ({ default: m.ServiceEnvTab })),
);
const ServiceSettingsTab = lazy(() =>
  import('./pages/service-detail').then((m) => ({ default: m.ServiceSettingsTab })),
);
const PlatformSettingsPage = lazy(() => import('./pages/platform-settings'));
const AccountPage = lazy(() => import('./pages/account'));
const SecurityPage = lazy(() => import('./pages/security'));
const ServersPage = lazy(() => import('./pages/servers'));
const ServerOverviewPage = lazy(() => import('./pages/server-overview'));
const ServerDomainsPage = lazy(() => import('./pages/server-domains'));
const ServerSettingsPage = lazy(() => import('./pages/server-settings'));
const CmsPage = lazy(() => import('./pages/cms'));
const BackupsPage = lazy(() => import('./pages/backups'));
const AboutPage = lazy(() => import('./pages/about'));

/**
 * `basename` берётся из базы сборки (`vite.config.ts`, переменная `VITE_BASE`).
 * На сервере это `/` и роутер работает как раньше; в витринной сборке
 * лендинга — `/FreimDeploy/demo/`, и без basename роутер разбирал бы этот
 * префикс как часть маршрута и показывал 404 на собственной главной.
 */
const basename = import.meta.env.BASE_URL;

/**
 * Фолбэк ленивых маршрутов. Намеренно совпадает с разметкой спиннера
 * `AuthGuard` в состоянии `loading` — той же обёрткой (`flex-col gap-3`) и
 * подписью `t('commonLoading')`, не только кругом спиннера: на холодном
 * заходе `AuthGuard` разрешается первым и ленивый чанк маршрута подвисает
 * СРАЗУ следом, так что разная картинка читалась бы как «что-то моргнуло»
 * (финальное ревью, 08.09.2026: до этой правки подпись у AuthGuard была, а
 * здесь — нет, комментарий обещал совпадение, которого в разметке не было).
 */
function RouteFallback() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-3">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-muted-foreground border-t-foreground" />
        <p className="text-sm text-muted-foreground">{t('commonLoading')}</p>
      </div>
    </div>
  );
}

function lazyRoute(element: ReactNode) {
  return <Suspense fallback={<RouteFallback />}>{element}</Suspense>;
}

const routes = [
  {
    path: '/login',
    // Статический импорт (см. комментарий у импорта выше) — Suspense тут не
    // нужен, компонент уже во входном чанке.
    element: <LoginPage />,
  },
  {
    path: '/setup',
    element: lazyRoute(<SetupPage />),
  },
  {
    // Верхнеуровневый сосед `/login` и `/setup` (задача 6 волны онбординга
    // GitHub, спека 2026-09-06): полноэкранная карточка без сайдбара —
    // `AppLayout` его всегда рисует. Сессионного гейта здесь нет, как и у
    // `/setup` — данные экран получает через собственные `useQuery`, а 401
    // от `api/client.ts` уводит на `/login` тем же путём, что и везде.
    path: '/welcome/github',
    element: lazyRoute(<WelcomeGithubPage />),
  },
  {
    path: '/',
    element: <AppLayout />,
    children: [
      {
        index: true,
        element: lazyRoute(
          <FirstRunGate>
            <DashboardPage />
          </FirstRunGate>,
        ),
      },
      {
        path: 'projects/new',
        element: lazyRoute(
          <FirstRunGate>
            <NewProjectPage />
          </FirstRunGate>,
        ),
      },
      {
        path: 'projects/:id',
        element: <ProjectLayout />,
        children: [
          {
            index: true,
            element: lazyRoute(<ProjectOverviewPage />),
          },
          {
            path: 'deploys',
            element: lazyRoute(<ProjectDeploysPage />),
          },
          {
            path: 'deploys/:deployId',
            element: lazyRoute(<DeployConsolePage />),
          },
          {
            path: 'env',
            element: lazyRoute(<ProjectEnvPage />),
          },
          {
            path: 'logs',
            element: lazyRoute(<ProjectLogsPage />),
          },
          {
            path: 'domain',
            element: lazyRoute(<ProjectDomainPage />),
          },
          {
            path: 'settings',
            element: lazyRoute(<ProjectSettingsPage />),
          },
        ],
      },
      {
        // Sibling of `projects/:id` (not nested in ProjectLayout, D-P3-3):
        // a service isn't the project's Обзор/Деплои/Env/... context, it's
        // its own thing — own header + tab shell, with a back-link to the
        // project instead of the project's own tab bar.
        path: 'projects/:id/services/:name',
        element: lazyRoute(<ServiceDetailPage />),
        children: [
          {
            index: true,
            element: lazyRoute(<ServiceStatusTab />),
          },
          {
            path: 'logs',
            element: lazyRoute(<ServiceLogsTab />),
          },
          {
            path: 'env',
            element: lazyRoute(<ServiceEnvTab />),
          },
          {
            path: 'settings',
            element: lazyRoute(<ServiceSettingsTab />),
          },
        ],
      },
      {
        path: 'servers',
        element: lazyRoute(<ServersPage />),
      },
      {
        // Детальная страница сервера — сосед списка, как проект у Обзора.
        path: 'servers/:id',
        element: <ServerLayout />,
        children: [
          { index: true, element: lazyRoute(<ServerOverviewPage />) },
          { path: 'domains', element: lazyRoute(<ServerDomainsPage />) },
          { path: 'settings', element: lazyRoute(<ServerSettingsPage />) },
        ],
      },
      {
        path: 'cms',
        element: lazyRoute(<CmsPage />),
      },
      {
        path: 'account',
        element: lazyRoute(<AccountPage />),
      },
      {
        path: 'settings',
        element: <SettingsLayout />,
        children: [
          { index: true, element: lazyRoute(<PlatformSettingsPage />) },
          { path: 'security', element: lazyRoute(<SecurityPage />) },
          { path: 'backups', element: lazyRoute(<BackupsPage />) },
          // Задача П4. Гейт — серверный (`manage_users`, только владелец):
          // маршрут не прячется от прямого перехода, но страница получит 403 на
          // каждом запросе, а в навигации её не видно (sidebar.tsx). Прятать
          // МАРШРУТ было бы фикцией безопасности — API решает, не роутер.
          { path: 'users', element: <Navigate to="/account" replace /> },
          { path: 'about', element: lazyRoute(<AboutPage />) },
          // Задача 2.4 (ИА панели): GitHub App слился в карточку GitHub на
          // /settings. Маршрут остаётся редиректом с сохранением query — сервер
          // возвращает сюда браузер после колбэков GitHub App
          // (`?installed=1`/`?error=…`; `postGithubRedirectBase` в
          // server/src/routes/github-app.ts: во время онбординга первого
          // запуска цель `/welcome/github`, после него — сюда) — не удалять.
          { path: 'github', element: <RedirectWithSearch to="/settings" /> },
        ],
      },
      // Старые пути — закладки владельца не ломаются (§2.2 дизайн-спеки).
      {
        path: 'backups',
        element: <Navigate to="/settings/backups" replace />,
      },
      {
        path: 'security',
        element: <Navigate to="/settings/security" replace />,
      },
      {
        path: '*',
        // Статический импорт (см. комментарий у импорта выше).
        element: <NotFoundPage />,
      },
    ],
  },
];

export const router = createBrowserRouter(routes, { basename });
