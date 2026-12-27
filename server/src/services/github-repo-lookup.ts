import type { DbClient } from '@fd/db';
import { resolveGithubToken } from './repo-credentials.js';
import { canonicalGithubRepo } from './github-app-service.js';
import { backfillRepoIdentities, type RepoIdentity } from './repo-identity.js';
import { recordAudit, AUDIT_EVENTS } from './audit-service.js';

/**
 * «Как этот репозиторий зовут СЕЙЧАС» — один вопрос к GitHub по возможно
 * устаревшему адресу (§4.3).
 *
 * Весь смысл в том, что `GET /repos/{owner}/{repo}` следует за переносом и
 * переименованием САМ: спрашиваешь старым именем, в ответе приходит актуальное
 * `full_name` и числовой `id`. Это единственный способ выяснить личность
 * репозитория у проекта, который переехал раньше, чем панель научилась её
 * запоминать, — по списку установки его не найти, там он уже под новым именем.
 *
 * Отдельный модуль, а не функция в `repo-identity.ts`, чтобы не замкнуть
 * импорты: креды выдаёт `repo-credentials.ts`, который сам зовёт
 * `repo-identity.ts` ради засева. `repo-identity.ts` принимает эту функцию
 * параметром и о её существовании не знает.
 */

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'FrostDeploy/0.1';
const API_VERSION = '2022-11-28';

/**
 * Запрос идёт со старта панели, где никто не держит лизу и никто не ждёт
 * ответа, но и затягивать нечего: не ответил за пятнадцать секунд — выясним
 * личность в следующий раз.
 */
const LOOKUP_TIMEOUT_MS = 15_000;

export async function lookupGithubRepoIdentity(
  db: DbClient,
  repoUrl: string,
): Promise<RepoIdentity | null> {
  const canonical = canonicalGithubRepo(repoUrl);
  if (!canonical) return null;

  const token = await resolveGithubToken(db, repoUrl);
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': API_VERSION,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${GITHUB_API}/repos/${canonical}`, {
    headers,
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  // 404 — репозиторий удалён или недоступен нашим кредам; 403 — лимит. Ни то
  // ни другое не повод для исключения: вызывающий обязан пережить «не знаю».
  if (!res.ok) return null;

  const body = (await res.json()) as { id?: unknown; full_name?: unknown };
  if (typeof body.id !== 'number' || !Number.isInteger(body.id)) return null;
  if (typeof body.full_name !== 'string' || body.full_name === '') return null;

  return { repoId: body.id, fullName: body.full_name };
}

/**
 * Задержка перед разовым догоняющим засевом при старте панели.
 *
 * Полминуты — не осторожность, а очередь: старт и без того занят (миграции,
 * первые тики планировщиков, прогрев), а этот проход никому не срочен. Он
 * лечит конфигурацию, а не сайт, и разница между «через секунду» и «через
 * полминуты» видна только тому, кто в эти полминуты успел сделать пуш, —
 * такому пушу поможет лечение по id прямо в вебхуке.
 */
const BACKFILL_DELAY_MS = 30_000;

/**
 * Разовый проход «кто я теперь» по проектам с невыясненной личностью (§4.3).
 *
 * `unref` обязателен, как и у всех соседних планировщиков: иначе таймер
 * держал бы процесс и мешал остановке юнита. Провал глотается — старт панели
 * не имеет права зависеть от доступности GitHub.
 */
export function scheduleRepoIdentityBackfill(db: DbClient): void {
  const timer = setTimeout(() => {
    void backfillRepoIdentities(db, (repoUrl) => lookupGithubRepoIdentity(db, repoUrl))
      .then((report) => {
        for (const project of report.healed) {
          console.warn(
            `[repo-identity] repo moved: ${project.name} (${project.id}) ` +
              `${project.from} → ${project.to}`,
          );
          recordAudit(db, {
            event: AUDIT_EVENTS.projectRepoRenamed,
            userId: null,
            username: 'system',
            details: {
              projectId: project.id,
              project: project.name,
              from: project.from,
              to: project.to,
              via: 'startup-backfill',
            },
          });
        }
        // Молчим, когда выяснять было нечего: «спросил 0, узнал 0» — самая
        // частая строка после первого же запуска, и она ни о чём.
        if (report.learned > 0) {
          console.log(
            `[repo-identity] выяснено репозиториев: ${report.asked}, ` +
              `проектов с новым id: ${report.learned}, вылечено имён: ${report.healed.length}`,
          );
        }
      })
      .catch(() => {
        // Полностью best-effort: следующий запуск попробует снова.
      });
  }, BACKFILL_DELAY_MS);
  timer.unref();
}
