import { z } from 'zod/v3';

/**
 * Single source of truth for values that end up in a filesystem path, a
 * generated systemd unit, or a Caddy `file_server` root.
 *
 * These lived duplicated across `project.ts`, `service.ts` and
 * `config/frostdeploy-config.ts`, and the copies had drifted: the SERVICE
 * schema hardened `outputDir` against traversal while the PROJECT schema left
 * it as a bare `z.string()`. Because `createProject` copies its value into the
 * `services` row, and `caddy-service.ts` interpolates that row into
 * `root: "<baseDir>/current/<rootDir>/<outputDir>"`, a project created with
 * `outputDir: "../../../../.."` made Caddy serve `/` for that host — arbitrary
 * file read as root over HTTP (`.env` → ENCRYPTION_KEY → every stored SSH key).
 * See AUDIT H-3.
 *
 * Import these instead of writing a new regex.
 */

/**
 * Корень репозитория выражается одиночной точкой — `.` или `./`.
 *
 * До живого прогона 2026-09-03 (DEP-F1) обе регулярки требовали, чтобы ПЕРВЫЙ
 * символ был буквой или цифрой, и через это отвергали `.`, хотя `..` в ней
 * нет и обходом каталогов она не является. Сказать «результат сборки лежит в
 * корне репозитория» было нечем — а для статики без шага сборки это самый
 * обычный случай; на нём стала недеплоимой собственная фикстура
 * `fd-test-static-html`.
 *
 * Защита от обхода не ослаблена: она вся живёт в опережающей проверке
 * `(?!.*\.\.)`, которая не знает про позицию и одинаково ловит `..`, `../etc`
 * и `a/../b`. Скрытые пути (`.git`, `.env`) по-прежнему не проходят — после
 * точки разрешён только конец строки либо слэш.
 */
/** Relative path inside a release dir: no traversal, no leading slash. */
export const SAFE_REL_PATH_RE = /^(?!.*\.\.)(?!\/)(?:\.\/?|(?:\.\/)?[a-zA-Z0-9][a-zA-Z0-9/_. -]*)$/;

/**
 * Same, but also rejects spaces — used where the value is interpolated into a
 * shell word or a systemd directive rather than only quoted.
 */
export const SAFE_OUTPUT_DIR_RE = /^(?!.*\.\.)(?:\.\/?|(?:\.\/)?[a-zA-Z0-9][a-zA-Z0-9/_.-]*)$/;

export const safeRelPathSchema = z
  .string()
  .max(255)
  .regex(
    SAFE_REL_PATH_RE,
    'Invalid path: relative to the repo, no ".." or leading "/"; use "." for the root',
  );

export const safeOutputDirSchema = z
  .string()
  .max(255)
  .regex(
    SAFE_OUTPUT_DIR_RE,
    'Invalid output dir: relative to the repo, no ".." and no spaces; use "." for the root',
  );

/**
 * Unix accounts a generated unit must never run as.
 *
 * `^[a-z_][a-z0-9_-]*$` happily matches `root`, so `POST /api/projects` with
 * `runUser: "root"` produced `User=root` in the unit — and `run.command` is
 * attacker-controlled repo content. The per-site isolation model depends on
 * this list (AUDIT MED-HIGH).
 */
export const FORBIDDEN_RUN_USERS = new Set([
  'root',
  'daemon',
  'bin',
  'sys',
  'sync',
  'games',
  'man',
  'lp',
  'mail',
  'news',
  'proxy',
  'www-data',
  'backup',
  'list',
  'irc',
  'nobody',
  'systemd-network',
  'sshd',
  'caddy',
]);

/**
 * Аккаунт самой панели (QA F-22). Стоит ОТДЕЛЬНО от `FORBIDDEN_RUN_USERS`, и
 * это не небрежность.
 *
 * Запрещать его надо на ВХОДЕ: `PUT /api/projects/:id` с
 * `runUser: "frostdeploy"` вернул бы сайт на аккаунт панели в обход всей
 * изоляции — а из-под него читаются `/opt/frostdeploy/.env` (ключ, которым
 * расшифровываются SSH-ключи серверов, GitHub-токены и пароли баз) и `data.db`
 * целиком. Легитимного применения у такого значения нет: рантайм-юзера
 * выбирает пайплайн, а не человек.
 *
 * Но `FORBIDDEN_RUN_USERS` читает ещё и `renderUnit`, а там `frostdeploy` —
 * законная ДЕГРАДАЦИЯ: если на хосте старый `harden-host.sh` и per-site юзера
 * завести не удалось, пайплайн намеренно поднимает юнит под аккаунтом панели с
 * громким предупреждением, чтобы уже живой сайт продолжал деплоиться
 * (`deploy-pipeline.ts`, та же политика, что у `setUpBuildIsolation`).
 * Положив имя в общий набор, деплой на таком хосте падает с «Refusing to
 * generate a unit» — так и случилось при интеграции волны 3, тест на
 * деградацию это поймал.
 */
export const PANEL_ACCOUNT = 'frostdeploy';

export const UNIX_USER_RE = /^[a-z_][a-z0-9_-]*$/;

export function isForbiddenRunUser(user: string): boolean {
  return FORBIDDEN_RUN_USERS.has(user.trim().toLowerCase());
}

/** Username for `User=` in a generated unit: syntactically valid AND not privileged. */
export const runUserSchema = z
  .string()
  .max(64)
  .regex(UNIX_USER_RE, 'Invalid Unix username')
  .regex(/^fd-[a-z0-9-]+$/, 'Project services must use their dedicated fd-<project> account')
  .refine((v) => !isForbiddenRunUser(v), {
    message:
      'Этот системный пользователь запрещён: сервис проекта не может работать от root или другой привилегированной учётной записи',
  })
  .refine((v) => v.trim().toLowerCase() !== PANEL_ACCOUNT, {
    message:
      'Этот системный пользователь запрещён: под учётной записью панели сайт получил бы доступ к её ключам шифрования и базе',
  });
