import type { Executor } from '../lib/executor/index.js';

/**
 * Root-owned validating helper installed by scripts/harden-host.sh.
 *
 * Replaces direct `sudo useradd`/`chgrp`/`chmod`/`userdel`. Those were granted
 * through sudoers globs that (a) had drifted out of sync with what this file
 * actually ran — the whitelist said `fd-app-*` while the code creates `fd-<name>`,
 * so per-site user creation silently failed and NO fd-* users existed on the live
 * host, and (b) were unsound anyway: sudo matches argument specs with fnmatch()
 * over the joined argv WITHOUT FNM_PATHNAME, so `*` spans `/` and a trailing `*`
 * swallows extra arguments (`fd-app-x -o -u 0` would have created a second uid-0
 * account). The helper validates in code instead. See AUDIT C-3.
 */
function userHelper(): string {
  // Overridable only for the e2e stubs; sudoers pins the real path (see above).
  return process.env.FD_USER_HELPER || '/usr/local/lib/frostdeploy/fd-create-user';
}

/**
 * Per-site unix user management for OWNER servers (doc/V2-PLAN.md §13.4).
 *
 * Each kind=node site runs under its own system user `fd-<name>` (nologin) so
 * a compromised running site can't read or touch its neighbours — the
 * foundation of the multitenant mode. The panel's SSH user OWNS the project
 * tree; the runtime user gets access via the project's group (read on code,
 * read-write on shared). This avoids an ownership deadlock (the next deploy
 * must still be able to write the tree).
 *
 * Build-time isolation — running install/build as the same unprivileged
 * `fd-<name>` account — landed later and lives in `build-user.ts`; the two
 * halves deliberately share ONE account per project (docs/build-isolation.md
 * §1), so everything below is equally the build user's provisioning path.
 */

const UNIX_USER_RE = /^[a-z_][a-z0-9_-]*$/;
const MAX_LEN = 32; // Linux useradd limit

/**
 * «Это машина разработчика?» — единственный вопрос, который имеет право
 * отключать персонального unix-юзера у сайта.
 *
 * ПОЧЕМУ НЕ `servers.is_local` (QA F-22, 2026-08-29). Раньше провижининг
 * выключался по `!server.isLocal` с комментарием «local dev doesn't provision
 * users». Но `is_local` значит «control plane на ЭТОМ ЖЕ хосте» (V2-PLAN §135) —
 * то есть ровно дефолтную установку продукта: один VDS, на нём панель и сайты
 * владельца. На стенде 148.253.209.181 это дало `unix_user = NULL` у всех
 * проектов и юниты с `User=frostdeploy`, то есть сайты работали от учётной
 * записи ПАНЕЛИ и могли прочитать `/opt/frostdeploy/.env` (ключ шифрования
 * SSH-ключей, GitHub-токенов, паролей баз) и `data.db` целиком. Сборка при этом
 * была изолирована честно — не изолирован был только рантайм.
 *
 * ФОРМА ОТВЕТА — как у остальных dev-переключателей платформы
 * (`csrf.ts`, `client-portal/src/lib/session-cookie.ts`): явный opt-in,
 * который к тому же ИГНОРИРУЕТСЯ при `NODE_ENV=production`. Новой ручки не
 * заводим: `FD_DEV_CORS=1` уже означает «панель открыта из Vite на
 * http://localhost:5173, никогда не ставь это в продакшне» — то есть уже
 * отвечает на вопрос «это машина разработчика?», и другого честного ответа в
 * платформе нет. `scripts/dist/install.sh` пишет в `/opt/frostdeploy/.env`
 * `NODE_ENV=production`, поэтому настоящая установка не может быть принята за
 * dev даже с выставленным флагом.
 *
 * НАПРАВЛЕНИЕ ОТКАЗА. Признак читается как «выключить закалку», а не как
 * «включить»: не распознали dev-машину — юзер заводится (безопасная сторона).
 * Одного `NODE_ENV !== 'production'` мало ровно по причине, записанной в
 * `csrf.ts`: он fail-open (установка со старым `.env`, запуск руками) и молча
 * снял бы изоляцию со всех сайтов.
 */
export function isDeveloperMachine(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.FD_DEV_CORS === '1';
}

/**
 * Положен ли проекту ПЕРСОНАЛЬНЫЙ рантайм-пользователь.
 *
 * Одна функция на два места, которые обязаны отвечать одинаково: запись
 * `projects.unix_user` при создании (`project-service.ts`) и разрешение
 * `User=` в юните на деплое (`deploy-pipeline.ts`). Разойдутся — проект будет
 * создан без юзера и никогда его не получит, либо наоборот.
 *
 * - `hasProcessRuntime`: у статики процесса нет вовсе, изолировать нечего
 *   (её отдаёт Caddy). Для сборки статики персональный юзер всё равно
 *   заводится — это решает `build-user.ts`, отдельный вопрос.
 * - `serverProfile === 'owner'`: на guest-серверах мы не выполняем НИКАКИХ
 *   системных операций (V2-PLAN §13.2), в том числе не заводим учёток.
 */
export function perSiteUserEligible(input: {
  hasProcessRuntime: boolean;
  serverProfile: string | null;
}): boolean {
  return input.hasProcessRuntime && input.serverProfile === 'owner' && !isDeveloperMachine();
}

/**
 * Derive a valid `fd-<name>` system username from a project name.
 *
 * rename-frozen: the `fd-` prefix here, and the `FD_*` environment prefix used
 * across the platform, are the single central statement of both. They read as
 * Freim Deploy either way, so there is nothing to rename — and renaming would
 * cost far more than a name: the sudoers allowlist already installed on client
 * servers grants the validating `fd-systemctl` helper and nothing else, so a
 * differently-prefixed user gets units that no one is allowed to
 * start. `FD_*` names likewise sit in `/opt/frostdeploy/.env` on live hosts.
 */
export function deriveUnixUser(projectName: string): string {
  const slug = projectName.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return `fd-${slug}`.slice(0, MAX_LEN).replace(/-+$/, '');
}

export function validateUnixUser(user: string): void {
  if (!UNIX_USER_RE.test(user) || user.length > MAX_LEN) {
    throw new Error(`Invalid unix username: "${user}"`);
  }
}

/**
 * Create the per-site system user if it doesn't exist (idempotent). nologin,
 * no home directory — it only owns a running process, never logs in.
 */
export async function ensureProjectUser(executor: Executor, user: string): Promise<void> {
  validateUnixUser(user);
  // The helper is idempotent (it checks getent itself), so no `id -u ||` guard.
  await executor.exec('sudo', [userHelper(), user]);
}

/**
 * Grant the runtime user access to the project tree via its group: read+exec on
 * all code, read-write on the shared dir (env, data). The tree stays OWNED by
 * the SSH build user, so future builds keep working without sudo -u.
 */
export async function applyProjectOwnership(
  executor: Executor,
  user: string,
  baseDir: string,
  sharedDir: string,
): Promise<void> {
  validateUnixUser(user);
  // One helper call replaces the chgrp+chmod+chmod chain. The helper canonicalises
  // both paths and refuses anything outside an allowed project root, which the
  // old sudoers glob could not: `chown -R fd-app-* /srv/frostdeploy/*` matched
  // `/srv/frostdeploy/../../etc` because sudo's fnmatch has no FNM_PATHNAME.
  await executor.exec('sudo', [userHelper(), '--grant', user, baseDir, sharedDir]);
}

/** Remove the per-site user on project deletion (best-effort). */
export async function removeProjectUser(executor: Executor, user: string): Promise<void> {
  validateUnixUser(user);
  await executor.exec('sudo', [userHelper(), '--remove', user], { allowNonZero: true });
}
