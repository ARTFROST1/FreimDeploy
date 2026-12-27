/**
 * Smoke-тест статической сборки: `node scripts/smoke.mjs` после `astro build`.
 *
 * Не поднимает сервер — сайт статический, достаточно прочитать `dist/`.
 * Проверяет у каждого ключевого маршрута: файл есть, в нём `<title>`,
 * ожидаемый `lang`, canonical, и НЕТ литерала `{\`` в теле `<script>` —
 * признак обёрнутого в `{`…`}` inline-скрипта (CLAUDE.md, «Запреты»:
 * так неделями молчала Метрика). Плюс — служебные роуты из ROUTES_NOINDEX
 * обязаны нести `noindex`.
 *
 * Выход 1 при любом провале. Список маршрутов — минимальный «скелет»
 * стартера; при переделке под проект правьте ROUTES.
 */
import { readFile, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DIST = resolve(process.cwd(), 'dist');

/** Маршрут → язык, который обязан стоять в `<html lang>`. Английская главная
 *  здесь не для полноты списка: `lang` на ней ломается ровно тогда, когда
 *  кто-то уберёт блок `i18n` из astro.config, и больше никак не проявляется. */
const ROUTES = [
  ['/', 'ru'],
  ['/en/', 'en'],
  ['/docs/', 'ru'],
  ['/en/docs/', 'en'],
  ['/en/docs/install/', 'en'],
  ['/en/docs/first-deploy/', 'en'],
  ['/en/docs/frostdeploy-json/', 'en'],
  ['/en/docs/operations/', 'en'],
];
// Юрдоки: noindex зависит от LEGAL.placeholder (src/config/legal.ts) — проверяем только сборку.
const ROUTES_LEGAL = ['/privacy-policy/', '/terms/'];
const ROUTES_NOINDEX = ['/ui-kit/'];
const FILES = ['/sitemap-index.xml', '/robots.txt', '/pagefind/pagefind-entry.json'];

const failures = [];
const fail = (route, msg) => failures.push(`${route}: ${msg}`);

async function readRoute(route) {
  const path = resolve(DIST, `.${route}index.html`);
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

function checkHtml(route, html, { noindex, lang = 'ru' }) {
  if (!/<title>[^<]+<\/title>/.test(html)) fail(route, 'нет <title>');
  if (!new RegExp(`<html[^>]*\\blang="${lang}"`).test(html)) fail(route, `нет lang="${lang}"`);
  if (/<script[^>]*>\s*\{`/.test(html)) fail(route, 'inline-скрипт обёрнут в {`…`} — мёртвая строка');
  if (noindex === undefined) return; // юрдоки: индексация — по флагу legal.ts
  const hasNoindex = /<meta name="robots" content="[^"]*noindex/.test(html);
  if (noindex && !hasNoindex) fail(route, 'служебная страница без noindex');
  if (!noindex) {
    if (hasNoindex) fail(route, 'публичная страница с noindex');
    if (!/<link rel="canonical"/.test(html)) fail(route, 'нет canonical');
  }
}

for (const [route, lang] of ROUTES) {
  const html = await readRoute(route);
  if (html === null) {
    fail(route, 'файл не собран');
    continue;
  }
  checkHtml(route, html, { noindex: false, lang });
  if ((route === '/docs/' || route === '/en/docs/') && !/<site-search\b/.test(html)) {
    fail(route, 'оглавление должно открываться в Starlight');
  }
}

for (const route of ROUTES_LEGAL) {
  const html = await readRoute(route);
  if (html === null) {
    fail(route, 'файл не собран');
    continue;
  }
  checkHtml(route, html, { noindex: undefined });
}

for (const route of ROUTES_NOINDEX) {
  const html = await readRoute(route);
  if (html === null) continue; // служебные роуты могут отсутствовать на проекте
  checkHtml(route, html, { noindex: true });
}

for (const file of FILES) {
  try {
    await access(resolve(DIST, `.${file}`));
  } catch {
    fail(file, 'файл не собран');
  }
}

/**
 * Счётчик Метрики: задана переменная — счётчик обязан быть в разметке.
 *
 * Замыкает петлю между «переменную завели в CI» и «аналитика правда стоит».
 * Обратная сторона тоже проверяется: без переменной в HTML не должно быть ни
 * одного обращения к Яндексу — сайт, который «выключил аналитику», но всё
 * равно ходит к чужому домену, врёт и посетителю, и политике.
 */
const metrikaId = String(process.env.PUBLIC_YANDEX_METRIKA_ID ?? '').trim();
const home = await readRoute('/');
if (home !== null) {
  const hasCounter = /mc\.yandex\.ru\/metrika\/tag\.js|ym\(\d/.test(home);
  if (metrikaId && !hasCounter) {
    fail('/', `PUBLIC_YANDEX_METRIKA_ID=${metrikaId} задан, а счётчика в разметке нет`);
  }
  if (!metrikaId && hasCounter) {
    fail('/', 'счётчик в разметке есть, хотя PUBLIC_YANDEX_METRIKA_ID не задан');
  }
}

/**
 * IndexNow: задан ключ — файл ключа обязан лежать в сборке.
 *
 * Протокол требует, чтобы по `keyLocation` реально отдавался файл; без него
 * поисковик отвечает отказом, и это тихо: пинг уходит из postbuild, а
 * «страницы не переобходятся» выглядит как обычная неспешность индексации.
 * Ключ живёт в переменной CI, файл — в репозитории; разъехаться им нечего
 * стоит (ротация ключа, переименование файла).
 */
const indexNowKey = String(
  process.env.INDEXNOW_KEY ?? process.env.PUBLIC_INDEXNOW_KEY ?? '',
).trim();
if (indexNowKey && !existsSync(join(DIST, `${indexNowKey}.txt`))) {
  fail(`/${indexNowKey}.txt`, 'ключ IndexNow задан, а файла ключа в сборке нет');
}

if (failures.length) {
  console.error(`smoke: ${failures.length} провал(ов)\n  ` + failures.join('\n  '));
  process.exit(1);
}
console.log(
  `smoke: ok — ${ROUTES.length + ROUTES_LEGAL.length} маршрутов, ${FILES.length} файлов, ` +
    `noindex проверен, аналитика ${metrikaId ? `подключена (${metrikaId})` : 'выключена'}` +
    `, IndexNow ${indexNowKey ? 'с ключом' : 'выключен'}`,
);
