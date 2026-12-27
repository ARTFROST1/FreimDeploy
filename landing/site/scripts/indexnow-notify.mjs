/**
 * IndexNow ping — runs automatically after `astro build` (postbuild).
 * Reads the generated sitemap, extracts URLs, and notifies Yandex + Bing so
 * they recrawl changed pages fast.
 *
 * No-ops (exit 0) when INDEXNOW_KEY is unset, so it never breaks the build.
 * Enable it: generate a random key, save it as public/<key>.txt, and set
 * INDEXNOW_KEY in .env.
 *
 * PUBLIC_INDEXNOW_KEY — фолбэк для панелей деплоя, которые прокидывают в
 * сборку сервиса только переменные с префиксом PUBLIC_*. Ключ и так публичен
 * по протоколу IndexNow (лежит открытым файлом на /<key>.txt), так что
 * префикс ничего не палит. INDEXNOW_KEY в приоритете, если заданы оба.
 *
 * САЙТ НА ПОДПУТИ. `keyLocation` считается из АДРЕСОВ САМОГО САЙТА, а не из
 * корня хоста: на GitHub Pages проектного репозитория сайт живёт под
 * `/<repo>/`, и файл ключа физически не может лежать в корне — там чужой
 * хост. Протокол это разрешает прямо: ключ в подкаталоге авторизует адреса
 * ЭТОГО подкаталога, чего нам и достаточно. Пока строка бралась из корня
 * хоста, оба поисковика отвечали отказом на несуществующий файл — и отказ
 * был не виден, потому что печатался только код ответа.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const KEY = process.env.INDEXNOW_KEY || process.env.PUBLIC_INDEXNOW_KEY;
const DIST = 'dist';

function findSitemaps() {
  if (!existsSync(DIST)) return [];
  return readdirSync(DIST).filter((f) => f.startsWith('sitemap') && f.endsWith('.xml'));
}

function extractUrls() {
  const urls = new Set();
  for (const file of findSitemaps()) {
    const xml = readFileSync(join(DIST, file), 'utf-8');
    for (const m of xml.matchAll(/<loc>(.*?)<\/loc>/g)) {
      if (!m[1].endsWith('.xml')) urls.add(m[1]);
    }
  }
  return [...urls];
}

async function ping(host, urlList, siteHost, keyLocation) {
  const body = { host: siteHost, key: KEY, keyLocation, urlList };
  try {
    const res = await fetch(`https://${host}/indexnow`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    });
    // Тело печатаем на любом не-2xx: поисковик объясняет отказ словами
    // («key not found», «unauthorized»), и без этого текста отладка
    // превращается в гадание по трёхзначному числу.
    if (res.ok) {
      console.log(`[indexnow] ${host} → ${res.status}`);
    } else {
      const text = (await res.text().catch(() => '')).trim().slice(0, 300);
      console.log(`[indexnow] ${host} → ${res.status} ${res.statusText}${text ? ` — ${text}` : ''}`);
    }
  } catch (e) {
    console.log(`[indexnow] ${host} failed: ${e.message}`);
  }
}

/**
 * Корень сайта — общий префикс всех его адресов. Считаем по фактическому
 * списку из карты сайта, а не по константе из конфига: пингер запускается
 * из postbuild рядом со сборкой, и правда о том, где сайт лежит, — именно в
 * ней. Один адрес → берём его каталог; несколько → общий каталог.
 */
function siteRoot(urls) {
  const paths = urls.map((u) => new URL(u).pathname.split('/'));
  const first = paths[0];
  let shared = [];
  for (let i = 0; i < first.length - 1; i += 1) {
    if (paths.every((p) => p[i] === first[i])) shared.push(first[i]);
    else break;
  }
  const origin = new URL(urls[0]).origin;
  const prefix = shared.join('/');
  return `${origin}${prefix}/`.replace(/\/+$/, '/');
}

export { siteRoot };

async function main() {
  if (!KEY) {
    console.log('[indexnow] INDEXNOW_KEY not set — skipping.');
    return;
  }
  const urls = extractUrls();
  if (urls.length === 0) {
    console.log('[indexnow] no URLs found in sitemap — skipping.');
    return;
  }

  const siteHost = new URL(urls[0]).host;
  const keyLocation = new URL(`${KEY}.txt`, siteRoot(urls)).href;
  console.log(`[indexnow] submitting ${urls.length} URLs for ${siteHost}`);
  console.log(`[indexnow] keyLocation: ${keyLocation}`);
  await ping('yandex.com', urls, siteHost, keyLocation);
  await ping('www.bing.com', urls, siteHost, keyLocation);
}

/* Запускаемся только как скрипт: тест импортирует отсюда чистую функцию, и
   импорт не должен никого пинговать (тот же приём, что в build-demo.mjs). */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
