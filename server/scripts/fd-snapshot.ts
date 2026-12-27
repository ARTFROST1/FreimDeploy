/**
 * fd-snapshot — take a consistent snapshot of the platform layer (data.db,
 * portal.db paired with portal.env, /opt/frostdeploy/.env, mTLS, portal
 * uploads) into a staging directory, with a manifest (the `frostdeploy
 * snapshot` CLI wraps this).
 *
 * Run from the install dir, panel stopped or running — this tool never opens
 * a handle to data.db itself (`sqlite: null` always), so it always takes the
 * VACUUM INTO path (spec §9.1). That is the whole point of it being a
 * separate bundle tool rather than an in-panel job: "the panel is down" must
 * never mean "there is no platform backup".
 *
 * Usage:
 *   node --import tsx server/scripts/fd-snapshot.ts --out <dir> \
 *     [--database-path P] [--portal-dir P] [--uploads-dir P] [--mtls-dir P]
 *     [--no-mtls]
 *
 * Prints exactly one line of JSON to stdout on success — `{ ok, files,
 * skew_seconds, manifest }`, meant to be parsed by the panel (stage 4).
 * Exit code 0 on success, 1 on any failure (message on stderr).
 *
 * NOT audited, deliberately (QA F-26, which added `audit_log` rows to
 * `reset-password` and `reencrypt`). Two reasons, either one sufficient:
 * this tool NEVER opens a handle to data.db — that `sqlite: null` above is the
 * invariant that lets it run while the panel is down, and an audit write would
 * be the one thing that broke it; and it fires on a nightly timer, so a row per
 * run would be 365 lines a year of «бэкап снялся, как и вчера», drowning the
 * events someone actually reads. Backup runs are already accounted for in
 * `backup_runs` and the health endpoint, which is where that question belongs.
 */
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMainModule } from '../src/lib/is-main-module.js';
import { panelDbPath } from '../src/lib/db-path.js';
import { snapshotPlatform, PortalPairError } from '../src/services/platform-snapshot.js';
import type { SnapshotManifest } from '../src/services/snapshot-manifest.js';

const DEFAULT_PORTAL_DIR = '/var/lib/frostdeploy-portal';
const DEFAULT_MTLS_DIR = '/etc/frostdeploy/mtls';
const DEFAULT_ENV_PATH = '/opt/frostdeploy/.env';

function optionalArg(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  const value = idx !== -1 ? argv[idx + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

/**
 * Значение переменной из env-файла — строчным разбором, БЕЗ `source`.
 *
 * ─── Где лежит база панели, когда никто не сказал (BKP-F11) ────────────────
 *
 * `frostdeploy snapshot` перед запуском делает `. /opt/frostdeploy/.env`, и
 * DATABASE_PATH приезжает оттуда. Бэкап-агент так не делает и не должен:
 * `source` чужого файла в процесс с CAP_DAC_READ_SEARCH — это исполнение
 * чужого кода, а весь смысл агента в том, что он ничего не исполняет. Он
 * просто зовёт `node tools/fd-snapshot.js --out …`, и без DATABASE_PATH
 * инструмент искал `./data.db` относительно cwd (у systemd это `/`), падал с
 * «unable to open database file» — то есть снимок панели с ночного таймера
 * не снимался вообще.
 *
 * Поэтому путь ищется здесь, в единственном инструменте, который и так знает
 * про /opt/frostdeploy/.env (он его бэкапит). Разбор строчный, не shell: имя
 * файла базы не повод исполнять чей-то env.
 *
 * Порядок остаётся честным: явный --database-path → DATABASE_PATH в
 * окружении (так работает CLI) → .env панели → dev-умолчание panelDbPath().
 *
 * ─── Тот же вопрос про ПОРТАЛ (§6.17) ──────────────────────────────────────
 *
 * `FD_PORTAL_DATA_DIR` и `PORTAL_UPLOADS_DIR` настраиваемы ровно так же, а
 * снимок брал оба места литералами: хост, у которого портал или его загрузки
 * вынесены на отдельный том, ТИХО терял портал из бэкапа — снимок при этом
 * зелёный, потому что «нет каталога» для портала — законное состояние (хост
 * без CMS). То есть отсутствие данных и отсутствие настройки выглядели
 * одинаково. Разбор один и тот же, поэтому и функция одна.
 */
export function envValueFromFile(envPath: string, name: string): string | null {
  if (!existsSync(envPath)) return null;
  let text: string;
  try {
    text = readFileSync(envPath, 'utf8');
  } catch {
    return null; // нет доступа — не повод падать, у вызывающих есть умолчание
  }
  let found: string | null = null;
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`);
  for (const line of text.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    // Последнее присвоение выигрывает — так же ведёт себя `source`.
    const raw = m[1]!.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (raw.length > 0) found = raw;
  }
  return found;
}

/**
 * An optional source resolves to itself when present on this host, or `null`
 * when it is not — `snapshotPlatform` already treats `null` as "not present,
 * skip it, not an error" (a host with no portal or no mTLS configured is a
 * normal state, not a snapshot failure). Resolving here, once, keeps that
 * decision in one place instead of scattering `existsSync` checks through
 * the argument parsing below.
 */
function existingOrNull(path: string): string | null {
  return existsSync(path) ? path : null;
}

/**
 * Parse argv, run the snapshot, print the result. Exported (rather than only
 * reachable via the process entry point below) so it can be exercised by
 * vitest without spawning a child process — the tests build an argv array,
 * call this, and assert on the staging directory plus the returned exit code
 * (stdout is captured via a console.log spy).
 */
export async function runSnapshotCli(argv: string[]): Promise<number> {
  const out = optionalArg(argv, 'out');
  if (!out) {
    console.error('fd-snapshot: --out <dir> is required');
    return 1;
  }

  // --env-path в одном ряду с --portal-dir/--mtls-dir: тот же вопрос «где на
  // этом хосте лежит источник». Файл и бэкапится, и (ниже) отвечает, где база.
  const envPath = existingOrNull(optionalArg(argv, 'env-path') ?? DEFAULT_ENV_PATH);
  const dbPath =
    optionalArg(argv, 'database-path') ??
    process.env.DATABASE_PATH ??
    (envPath !== null ? envValueFromFile(envPath, 'DATABASE_PATH') : null) ??
    panelDbPath();
  // §6.17: тот же порядок, что у пути базы — явный флаг → окружение → .env
  // панели (её же читает cms-service.ts) → платформенное умолчание.
  const portalDir = existingOrNull(
    optionalArg(argv, 'portal-dir') ??
      process.env.FD_PORTAL_DATA_DIR ??
      (envPath !== null ? envValueFromFile(envPath, 'FD_PORTAL_DATA_DIR') : null) ??
      DEFAULT_PORTAL_DIR,
  );
  // Загрузки портала настраиваются в ЕГО env-файле (`portal.env` — это
  // `EnvironmentFile` юнита `fd-portal`), поэтому спрашиваем именно его, а не
  // .env панели. `undefined` = «не сказали», и snapshotPlatform считает
  // `<portalDir>/uploads`, как раньше.
  const uploadsDir =
    optionalArg(argv, 'uploads-dir') ??
    process.env.PORTAL_UPLOADS_DIR ??
    (portalDir !== null
      ? (envValueFromFile(join(portalDir, 'portal.env'), 'PORTAL_UPLOADS_DIR') ?? undefined)
      : undefined);
  // --no-mtls wins outright, even over an explicit --mtls-dir — it is the
  // "I know there's something there, skip it anyway" escape hatch, so it
  // must not be shadowed by a more specific flag also present on the line.
  const mtlsDir = hasFlag(argv, 'no-mtls')
    ? null
    : existingOrNull(optionalArg(argv, 'mtls-dir') ?? DEFAULT_MTLS_DIR);

  try {
    const result = await snapshotPlatform(
      { dbPath, envPath, portalDir, uploadsDir, mtlsDir, sqlite: null },
      out,
    );

    // consistency.skew_seconds is not part of SnapshotResult — read it back
    // from the manifest snapshotPlatform just wrote, rather than teaching the
    // library to return a value only this CLI's stdout contract needs.
    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as SnapshotManifest;

    console.log(
      JSON.stringify({
        ok: true,
        // A COUNT, not the file list — the full per-file paths/hashes already
        // live in manifest.json (see `manifest` below). Stage 4's panel-side
        // parser is meant to read this as a number; if this ever needs to
        // carry the list instead, that is a contract change, not a "grow it
        // a little" edit.
        files: result.files.length,
        skew_seconds: manifest.consistency.skew_seconds,
        manifest: result.manifestPath,
      }),
    );
    return 0;
  } catch (err) {
    if (err instanceof PortalPairError) {
      console.error(`fd-snapshot: ${err.message}`);
    } else {
      console.error(
        `fd-snapshot: snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return 1;
  }
}

// Only run as a CLI when invoked directly (node tools/fd-snapshot.js ...),
// never when imported — importing this module for its tests must not also
// execute it against the real filesystem and call process.exit.
//
// isMainModule() compares REAL paths. A string comparison here was BKP-F9:
// invoked through the release symlink (/opt/frostdeploy/current/tools/...)
// it never matched, so this tool exited 0 having done nothing, and the backup
// agent recorded a green platform snapshot containing no data at all.
if (isMainModule(import.meta.url)) {
  runSnapshotCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
