/**
 * Снимает с GitHub цифры, которые печатает сайт: последний релиз, его дату,
 * число релизов за 30 дней и звёзды. Результат кладётся в
 * `src/data/github.json` и коммитится.
 *
 * ПОЧЕМУ НА СБОРКЕ, А НЕ В БРАУЗЕРЕ. Запрос из браузера стоил бы посетителю
 * лишнего round-trip к чужому домену, не пережил бы недоступность API и
 * остался бы невидимым для краулера — а «последний релиз такой-то, вчера» это
 * ровно то, что должно попасть в индекс. На сборке цифра запекается в HTML и
 * дальше стоит ноль.
 *
 * ПОЧЕМУ ФАЙЛ КОММИТИТСЯ. Он же фолбэк. Сборка не имеет права упасть из-за
 * того, что GitHub отвечает 403 (лимит анонимных запросов — 60 в час на IP,
 * и на общих раннерах его выбирают чужие джобы). Скрипт при любой ошибке
 * оставляет прежний файл и выходит с нулём; страница показывает цифры прошлой
 * сборки, а не пустоту. Свежесть держит ночной запуск в workflow.
 *
 * Токен не нужен: репозиторий публичный. Если `GITHUB_TOKEN` в окружении есть
 * (в Actions он есть всегда) — используем, лимит становится 5000/час.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(SITE_ROOT, 'src/data/github.json');
const REPO = 'ARTFROST1/FreimDeploy';
/** За сколько дней считаем темп релизов. */
const WINDOW_DAYS = 30;

const headers = {
  Accept: 'application/vnd.github+json',
  'User-Agent': 'freim-deploy-landing',
  ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
};

async function api(path) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, { headers });
  if (!res.ok) throw new Error(`GET ${path} → ${res.status} ${res.statusText}`);
  return res.json();
}

/** Релизы за окно. Их бывает больше сотни, поэтому листаем, пока не выйдем
 *  за границу окна, — а не тянем весь список ради счётчика. */
async function releasesInWindow(since) {
  let count = 0;
  for (let page = 1; page <= 5; page += 1) {
    const batch = await api(`/releases?per_page=100&page=${page}`);
    if (!batch.length) break;
    const inWindow = batch.filter((r) => r.published_at && new Date(r.published_at) >= since);
    count += inWindow.length;
    if (inWindow.length < batch.length) break; // страница вышла за окно
  }
  return count;
}

/** Прежние цифры, если файл на месте. Его отсутствие — не повод падать: он
 *  фолбэк, а не источник, и на чистом клоне его может не быть (так и вышло —
 *  `.gitignore` ловил `data/` на любой глубине, и файл не попал в репозиторий). */
function previousStats() {
  try {
    return JSON.parse(readFileSync(OUT, 'utf-8'));
  } catch {
    return null;
  }
}

async function main() {
  const previous = previousStats();
  try {
    const [repo, latest] = await Promise.all([api(''), api('/releases/latest')]);
    const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);

    const stats = {
      tag: latest.tag_name,
      version: String(latest.tag_name).replace(/^v/, ''),
      publishedAt: latest.published_at,
      stars: repo.stargazers_count,
      releasesInWindow: await releasesInWindow(since),
      windowDays: WINDOW_DAYS,
      fetchedAt: new Date().toISOString(),
    };

    writeFileSync(OUT, `${JSON.stringify(stats, null, 2)}\n`);
    console.log(
      `github: ${stats.tag} от ${stats.publishedAt}, ${stats.releasesInWindow} релизов за ${WINDOW_DAYS} дней, ★${stats.stars}`,
    );
  } catch (error) {
    if (!previous) {
      console.error(`::error::github: цифры не снялись (${error.message}) и фолбэка нет`);
      process.exitCode = 1;
      return;
    }
    console.warn(`github: не обновил цифры (${error.message}) — оставляю ${previous.tag}`);
  }
}

await main();
