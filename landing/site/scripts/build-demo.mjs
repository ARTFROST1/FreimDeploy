/**
 * Сборка живого демо панели в `dist/demo/`.
 *
 * ПОЧЕМУ НЕ КОПИЯ КОДА. Демо — это ТА ЖЕ панель (`ui/`), собранная с флагом
 * `VITE_DEMO=1`. Флаг подменяет `window.fetch` и `window.EventSource` до
 * первого рендера (`ui/src/main.tsx` → `ui/src/demo/`), и приложение получает
 * правдоподобные ответы из фикстур, не зная, что сервера нет. Форк панели
 * «под витрину» означал бы, что демо начинает врать про продукт ровно с того
 * дня, когда кто-то поправит настоящую панель и забудет про копию, — а забыть
 * можно только про копию, про флаг забыть нельзя.
 *
 * ПОЧЕМУ НЕ ОТДЕЛЬНЫЙ СЕРВИС. Сети в демо нет вообще: ни одного запроса
 * наружу, нечего ломать и нечего утекать. Это статика, и она уезжает на те же
 * Pages, что и лендинг, — подпутём `/demo/`, потому что у репозитория один
 * домен, а два поддомена потребовали бы двух репозиториев.
 *
 * ЗАПУСКАТЬ ПОСЛЕ `astro build`: тот чистит `dist/` целиком и снёс бы демо.
 *
 * Требует установленных зависимостей монорепы (`pnpm install` в корне) —
 * `landing/site` живёт на npm и своей копии панели не имеет.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(SITE_ROOT, '..', '..');
const UI_DIST = resolve(REPO_ROOT, 'ui', 'dist');
const OUT = resolve(SITE_ROOT, 'dist', 'demo');

/** Базовый путь сайта берём из astro.config.mjs — второй копии этого литерала
 *  в репозитории быть не должно (тот же приём, что в site-url.test.ts). */
function siteBase() {
  const config = readFileSync(resolve(SITE_ROOT, 'astro.config.mjs'), 'utf-8');
  const m = config.match(/const SITE_BASE = '([^']+)'/);
  if (!m) throw new Error('SITE_BASE не найден в astro.config.mjs');
  return m[1];
}

/**
 * Маршруты витрины, которые раскладываются файлами.
 *
 * Список ЯВНЫЙ, а не выведенный из роутера: роутер живёт в React-исходниках
 * панели, а этот скрипт — обычный node в другом пакете. Расхождение с
 * фикстурами (переименовали проект, добавили сервис) ловит тест
 * `scripts/__tests__/demo-routes.test.ts` — он читает фикстуры и требует, чтобы
 * списки совпадали.
 *
 * Незнакомый адрес по-прежнему уедет на общий 404 лендинга: это честно (такого
 * экрана в витрине нет) и не молчаливо (страница объясняет, что происходит).
 */
const DEMO_STATIC_ROUTES = [
  'servers',
  'cms',
  'account',
  'settings',
  'settings/security',
  'settings/github',
  'settings/users',
  'settings/backups',
  'settings/about',
  'security',
  'backups',
  'projects/new',
  'login',
  'setup',
];

/** Вкладки проекта и вкладки сервиса — совпадают с `ui/src/router.tsx`. */
const PROJECT_TABS = ['', 'deploys', 'env', 'logs', 'domain', 'settings'];
const SERVICE_TABS = ['', 'logs', 'env', 'settings'];

/** Проекты и их сервисы витрины — держатся в синхроне с фикстурами тестом. */
const DEMO_PROJECTS = {
  landing: [],
  shop: [],
  'studio-site': [],
  docs: [],
  blog: [],
  atlas: ['app', 'bot', 'worker'],
};

/** Серверы витрины — `SRV_*` в фикстурах; замок в demo-routes.test.ts. */
const DEMO_SERVERS = ['srv-fra-1', 'srv-ams-1'];
const SERVER_TABS = ['', 'domains', 'settings'];

function demoRoutes() {
  const routes = [...DEMO_STATIC_ROUTES];
  for (const [project, services] of Object.entries(DEMO_PROJECTS)) {
    for (const tab of PROJECT_TABS) {
      routes.push(tab ? `projects/${project}/${tab}` : `projects/${project}`);
    }
    for (const service of services) {
      for (const tab of SERVICE_TABS) {
        const base = `projects/${project}/services/${service}`;
        routes.push(tab ? `${base}/${tab}` : base);
      }
    }
  }
  for (const server of DEMO_SERVERS) {
    for (const tab of SERVER_TABS) {
      routes.push(tab ? `servers/${server}/${tab}` : `servers/${server}`);
    }
  }
  return routes;
}

export {
  DEMO_STATIC_ROUTES,
  DEMO_PROJECTS,
  PROJECT_TABS,
  SERVICE_TABS,
  DEMO_SERVERS,
  SERVER_TABS,
  demoRoutes,
};

/**
 * Номер последнего релиза — витрина показывает его там же, где настоящая
 * панель: в подвале сайдбара и на «О программе».
 *
 * Берётся из тега репозитория, а не пишется числом в фикстуры: захардкоженный
 * номер протухает молча и начинает врать посетителю с первого же релиза.
 * Тега может не быть — на Pages `actions/checkout` по умолчанию делает
 * shallow-клон без тегов, — и это не ошибка сборки: витрина тогда честно
 * скажет `dev`, ровно как панель, запущенная из исходников.
 */
function latestReleaseTag() {
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return tag.replace(/^v/, '');
  } catch {
    return '';
  }
}

function main() {
  if (!existsSync(resolve(SITE_ROOT, 'dist'))) {
    throw new Error('нет dist/ — сначала `npm run build`, демо кладётся рядом с сайтом');
  }

  const base = siteBase();
  const demoBase = `${base === '/' ? '' : base}/demo/`;

  const version = latestReleaseTag();
  console.log(
    `demo: собираю панель с base=${demoBase}, версия=${version || 'dev (тегов в клоне нет)'}`,
  );
  execFileSync('pnpm', ['--filter', '@fd/ui', 'build'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...process.env, VITE_DEMO: '1', VITE_BASE: demoBase, VITE_DEMO_VERSION: version },
  });

  rmSync(OUT, { recursive: true, force: true });
  cpSync(UI_DIST, OUT, { recursive: true });

  // GitHub Pages не умеет history-fallback, и — важнее — 404-страница у него
  // ОДНА на весь сайт, в корне. Вложенный `demo/404.html` не отдаётся никогда:
  // глубокий адрес витрины уезжает на общий `404.html` лендинга, и посетитель
  // видит «страница не найдена» вместо панели. Проверить это локально можно
  // только эмулятором, который ведёт себя как Pages, а не «как удобно», —
  // первый эмулятор искал ближайший 404 вверх по дереву и врал в нашу пользу.
  //
  // Поэтому маршруты витрины РАСКЛАДЫВАЮТСЯ ФАЙЛАМИ: каждый получает свою
  // копию `index.html`, то есть честный 200 и работающую ссылку, которой можно
  // поделиться. Копия, а не редирект: редирект стёр бы адрес из строки браузера.
  const index = resolve(OUT, 'index.html');
  const html = readFileSync(index);
  let written = 0;
  for (const route of demoRoutes()) {
    const dir = resolve(OUT, route);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, 'index.html'), html);
    written += 1;
  }
  // Локальный `demo/404.html` Pages не отдаст, но отдаст любой обычный
  // статический сервер (и он же — страховка на случай переезда на хостинг,
  // который умеет вложенные 404).
  copyFileSync(index, resolve(OUT, '404.html'));

  if (!html.toString('utf-8').includes(`${demoBase}assets/`)) {
    throw new Error(`ассеты в demo/index.html не под ${demoBase} — base не доехал до сборки`);
  }

  console.log(`demo: готово → dist/demo/ (${written} маршрутов + 404.html), база ${demoBase}`);
}

/* Запускаемся только как скрипт. Тест `scripts/__tests__/demo-routes.test.ts`
   импортирует отсюда список маршрутов — импорт не должен пересобирать панель. */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
