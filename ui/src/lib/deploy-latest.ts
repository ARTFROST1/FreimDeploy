/**
 * «Задеплоить последний» — одна кнопка вместо двух (QA F-14).
 *
 * До этого шапка проекта несла «Пересобрать» и «Задеплоить последний», и выбор
 * между ними владелец делал ДО того, как узнавал, нужен ли выбор вообще:
 * понять, есть ли в репозитории свежий коммит, можно было только глазами по
 * списку коммитов ниже. Теперь кнопка одна и решает сама:
 *
 * - последний коммит ещё не задеплоен → деплоим молча, вопросов нет;
 * - последний коммит уже живой → спрашиваем, пересобирать ли его заново.
 *
 * Данные для решения уже на экране: `currentSha` приезжает с проектом
 * (`GET /api/projects/:id`), последний коммит — первый элемент
 * `GET /api/projects/:id/commits` (роут отдаёт их в порядке GitHub, свежий
 * первым). Оба ключа кэша (`['project', id]`, `['commits', id]`) панель уже
 * держит, поэтому нового круга к серверу здесь не появляется.
 */

/** Ниже этой длины префикс sha ничего не доказывает. */
const MIN_SHA_PREFIX = 7;

/**
 * Один ли это коммит. Сравнение нестрогое по двум причинам: регистр из
 * GitHub и из нашей базы может отличаться, а сокращённая форма (7–12 символов)
 * встречается везде, где sha показывается человеку.
 */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = a?.trim().toLowerCase() ?? '';
  const y = b?.trim().toLowerCase() ?? '';
  if (x.length < MIN_SHA_PREFIX || y.length < MIN_SHA_PREFIX) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/** `deploy` — обычный деплой последнего коммита; `rebuild` — спросить и пересобрать. */
export type DeployLatestAction = 'deploy' | 'rebuild';

/**
 * `latestSha` неизвестен (коммиты не загрузились, GitHub отдал 502, вкладка
 * без списка коммитов) → `deploy`. Диалог «последний коммит уже задеплоен»
 * без доказательства был бы враньём, а сам деплой в этом случае безобиден:
 * сервер сам резолвит последний коммит, и при совпадении sha пайплайн
 * пропускает сборку (`currentSha === sha && !force`).
 */
export function deployLatestAction(
  currentSha: string | null | undefined,
  latestSha: string | null | undefined,
): DeployLatestAction {
  return sameCommit(currentSha, latestSha) ? 'rebuild' : 'deploy';
}

/**
 * Ретраи для `['commits', id]`. Живёт здесь, а не в двух `.tsx`: ключ кэша
 * общий у шапки (`project-layout.tsx`) и обзора (`project-overview.tsx`), и
 * разные опции на одном ключе — заявка на расхождение поведения.
 *
 * Мёртвый PAT/App (или любой 4xx) ретраем не чинится — долбить эндпоинт
 * незачем, ошибка должна остаться видимой.
 */
export function shouldRetryCommits(failureCount: number, err: Error): boolean {
  // `Error` — то, чем типизирован TError у react-query и что бросает
  // `ui/src/api/client.ts`; `code`/`status` он вешает на тот же объект.
  const code = (err as Error & { code?: string }).code;
  const status = (err as Error & { status?: number }).status;
  if (code === 'GITHUB_AUTH') return false;
  if (status != null && status >= 400 && status < 500) return false;
  return failureCount < 1;
}

/**
 * Тексты ветки «уже задеплоен — пересобрать всё равно». Это опции
 * `useRebuildDeploy` (`ui/src/hooks/use-rebuild-deploy.ts`) — имена ключей
 * совпадают с его `UseRebuildDeployOptions` намеренно, чтобы объект
 * передавался целиком и шапка с карточкой «Продакшн» спрашивали одинаково.
 *
 * Семантика ветки — та же полная пересборка, что была у кнопки «Пересобрать»:
 * `force: true` + собственный `currentSha`, то есть сборка без пропуска, и
 * изменённые переменные окружения наконец вступают в силу.
 */
export const REBUILD_SAME_COMMIT_CONFIRM = {
  confirmTitle: 'Последний коммит уже задеплоен',
  confirmDescription:
    'Свежих коммитов в репозитории нет. Собрать этот же коммит заново — полная сборка без пропуска, поэтому изменённые переменные окружения вступят в силу.',
  confirmLabel: 'Пересобрать всё равно',
  successMessage: 'Пересборка запущена',
} as const;
