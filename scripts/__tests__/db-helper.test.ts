// fd-db — the SIXTH validating root helper (task П6, «БД как сервис»), run by
// a real shell against real stubs.
//
// Two of its sudoers grants make this file load-bearing rather than nice to
// have (docs/map/security.md invariant 1):
//
//   * the panel gets the helper with NO argument specification, so every
//     constraint that keeps `sudo fd-db` from being a "create any role, drop
//     any database" primitive lives in the script;
//   * у бэкап-агента sudo-гранта на fd-db больше НЕТ (§6.23): он был
//     недостижим из его юнита по устройству и три недели молча ронял дампы
//     (BKP-F24). Правило «ровно один глагол, ровно один слаг» осталось
//     несущим для панельного гранта — он без спецификации аргументов
//     вообще, и всё, что мешает `sudo fd-db` быть примитивом «создай любую
//     роль, удали любую базу», живёт в самом скрипте.
//
// Postgres itself is NOT installed for these tests, and must not need to be.
// FD_DB_SANDBOX (same convention as FD_RESTORE_SANDBOX) makes the helper
// refuse to run as root, skip apt/systemctl, and call psql/pg_dump/pg_isready
// directly instead of through `runuser -u postgres`. Those three are PATH
// stubs that record their argv AND their stdin, which is exactly what the
// interesting assertions are about: the password must appear in the SQL
// script as a psql variable and never in a command line.
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HELPER = resolve(import.meta.dirname, '..', 'fd-db');

let sandbox: string;
let bin: string;
let log: string;

/** Records `ARGV <name> <args…>` and, after `STDIN`, everything piped in. */
function stubBody(name: string, out = ''): string {
  return `#!/bin/sh
echo "ARGV ${name} $*" >> "$FD_DB_TEST_LOG"
echo "STDIN ${name}" >> "$FD_DB_TEST_LOG"
cat >> "$FD_DB_TEST_LOG"
echo "ENDSTDIN ${name}" >> "$FD_DB_TEST_LOG"
if [ -n "\${FD_DB_FAIL_${name.toUpperCase().replace(/-/g, '_')}:-}" ]; then exit 1; fi
${out}
exit 0
`;
}

function writeStub(name: string, body: string): void {
  const p = join(bin, name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'fd-db-'));
  bin = join(sandbox, 'bin');
  mkdirSync(bin, { recursive: true });
  log = join(sandbox, 'calls.log');
  writeFileSync(log, '');
  // `psql` answers "1" so --status sees the database as existing; the other
  // verbs ignore its stdout entirely.
  writeStub('psql', stubBody('psql', 'echo 1'));
  writeStub('pg_dump', stubBody('pg_dump', 'printf "PGDMP-fake-custom-format"'));
  writeStub('pg_isready', stubBody('pg_isready'));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function run(
  args: string[],
  opts: { input?: string; env?: NodeJS.ProcessEnv } = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('bash', [HELPER, ...args], {
    encoding: 'utf8',
    input: opts.input,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FD_DB_SANDBOX: sandbox,
      FD_DB_TEST_LOG: log,
      ...opts.env,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const calls = (): string => readFileSync(log, 'utf8');
const argvLines = (): string[] =>
  calls()
    .split('\n')
    .filter((l) => l.startsWith('ARGV '));

const parseJson = (stdout: string): Record<string, unknown> =>
  JSON.parse(stdout.trim()) as Record<string, unknown>;

const PW = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4';

describe('fd-db — argument validation happens before anything else', () => {
  it.each([
    [[], /usage/],
    [['--nope'], /unknown verb/],
    [['--create'], /exactly one slug/],
    [['--status'], /exactly one slug/],
    [['--ensure', 'extra'], /takes no arguments/],
  ])('refuses %j', (args, message) => {
    const r = run(args as string[], { input: `${PW}\n` });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(argvLines()).toEqual([]);
  });

  /**
   * The whole reason the argument rule exists. The backup agent's sudoers line
   * is `fd-db --dump *`, and sudo matches it with fnmatch() over the argv
   * joined into one string — so `*` happily spans the space in
   * `--dump ok --drop victim`. sudo would let that through; the helper must
   * not, and must not have dropped anything by the time it says so.
   */
  it('refuses a second verb smuggled after --dump (the fd-backup sudoers glob)', () => {
    const r = run(['--dump', 'shop', '--drop', 'victim']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/exactly one slug/);
    expect(calls()).not.toMatch(/DROP DATABASE/);
    expect(argvLines()).toEqual([]);
  });

  /**
   * Review I1. `fnmatch` — what sudo matches a grant with — treats `*` as
   * "any string INCLUDING the empty one", so the narrow fd-backup grant
   * `fd-db --dump *` also matches `fd-db --dump ''`. The old code validated
   * the slug inside `if [[ -n "$SLUG" ]]`, so an empty one skipped the regexp
   * entirely and reached `pg_dump -d ""` — which, with no database name,
   * connects to the postgres user's default database. Reachable from the
   * NARROWEST grant on the host, which is what makes it Important.
   *
   * Every slug-taking verb is covered, not just --dump: the same hole would
   * be a `DROP ROLE ""` on the drop path.
   */
  it.each(['--create', '--set-password', '--drop', '--dump', '--status'])(
    'refuses an EMPTY slug for %s, before touching postgres',
    (verb) => {
      const r = run([verb, ''], { input: `${PW}\n` });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/non-empty slug/);
      expect(argvLines()).toEqual([]);
    },
  );

  it.each(['--create', '--set-password', '--drop', '--dump', '--status'])(
    'refuses a slug starting with a dash for %s (never an option, never a name)',
    (verb) => {
      const r = run([verb, '-x'], { input: `${PW}\n` });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/refusing slug/);
      expect(argvLines()).toEqual([]);
    },
  );

  it.each(['../etc', 'Shop', '9shop', 'shop;drop', "shop'", 'postgres postgres', 'a'.repeat(30)])(
    'refuses slug %j',
    (slug) => {
      const r = run(['--create', slug], { input: `${PW}\n` });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/refusing slug/);
      expect(argvLines()).toEqual([]);
    },
  );

  it('accepts the same slug shape a project name has', () => {
    const r = run(['--status', 'les-mubles']);
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout).name).toBe('fdb_les_mubles');
  });
});

describe('fd-db — the password never reaches a command line', () => {
  it("--create passes it as a psql variable interpolated with :'pw'", () => {
    const r = run(['--create', 'shop'], { input: `${PW}\n` });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);

    const body = calls();
    // In argv: never. `ps` shows argv to every user on the host and sudo
    // copies it into the journal.
    for (const line of argvLines()) expect(line).not.toContain(PW);
    // In the script: only as the value of a psql variable…
    expect(body).toContain(`\\set pw ${PW}`);
    // …and used only through psql's own quote-as-a-literal interpolation.
    expect(body).toMatch(/CREATE ROLE :"rolename" LOGIN PASSWORD :'pw';/);
    expect(body).toMatch(/ALTER ROLE :"rolename" WITH LOGIN PASSWORD :'pw';/);
    // Never pasted into the statement itself.
    expect(body).not.toMatch(new RegExp(`PASSWORD '${PW}'`));
  });

  it('--set-password does the same, and only touches the role', () => {
    const r = run(['--set-password', 'shop'], { input: `${PW}\n` });
    expect(r.status).toBe(0);
    for (const line of argvLines()) expect(line).not.toContain(PW);
    expect(calls()).toMatch(/ALTER ROLE :"rolename" WITH LOGIN PASSWORD :'pw';/);
    expect(calls()).not.toMatch(/CREATE DATABASE/);
  });

  it.each([
    ['', /expects the password on stdin/],
    ['short\n', /shorter than/],
    ["pw'with'quotes\n", /refuses to pass to psql/],
    ['pw`whoami`xxxxx\n', /refuses to pass to psql/],
    ['pw:with:colons\n', /refuses to pass to psql/],
    ['pw with spaces\n', /refuses to pass to psql/],
    ['pw\\backslash\n', /refuses to pass to psql/],
    // Review M2: '/' ends the authority section of `postgres://u:pw@host/db`,
    // so a password containing one made the "safe in a URL with no escaping
    // rule" claim false. Out of the alphabet, refused here.
    ['pw/with/slash\n', /refuses to pass to psql/],
  ])('refuses the password %j before calling psql', (input, message) => {
    const r = run(['--create', 'shop'], { input });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(argvLines()).toEqual([]);
  });
});

describe('fd-db — the error object survives a rejected password (M1)', () => {
  /**
   * `PASSWORD="$(read_password)"` ran the validation in a SUBSHELL, so `die`'s
   * `{"ok":false,…}` went into the captured string instead of to the caller.
   * The panel got exit 1 with an empty stdout and nothing to explain it with.
   */
  it('prints the JSON error on stdout, not into a captured variable', () => {
    const r = run(['--create', 'shop'], { input: "pw'quoted'\n" });
    expect(r.status).toBe(1);
    expect(parseJson(r.stdout)).toMatchObject({ ok: false });
    expect(String((parseJson(r.stdout) as { error: string }).error)).toMatch(/refuses to pass/);
  });

  it('does the same for --set-password', () => {
    const r = run(['--set-password', 'shop'], { input: 'short\n' });
    expect(r.status).toBe(1);
    expect(parseJson(r.stdout).ok).toBe(false);
  });
});

describe('fd-db — create / drop / status', () => {
  it('--create is idempotent by construction: existing role re-passworded, existing db left alone', () => {
    run(['--create', 'shop'], { input: `${PW}\n` });
    const body = calls();
    // The role branch covers both cases…
    expect(body).toMatch(/\\if :need_role/);
    expect(body).toMatch(/\\else/);
    // …and the database is created only when it is missing.
    expect(body).toMatch(/\\if :need_db/);
    expect(body).toMatch(/CREATE DATABASE :"dbname" OWNER :"rolename";/);
  });

  it('a second --create runs the same script again and still succeeds', () => {
    expect(run(['--create', 'shop'], { input: `${PW}\n` }).status).toBe(0);
    const second = run(['--create', 'shop'], { input: `${PW}\n` });
    expect(second.status).toBe(0);
    expect(parseJson(second.stdout).ok).toBe(true);
  });

  /**
   * Review I4. Terminating backends first is not enough on a live host: a
   * connection pool reconnects within milliseconds of being killed, so
   * DROP DATABASE finds a fresh session and fails with "database is being
   * accessed by other users". The door has to be shut BEFORE the room is
   * cleared — ALLOW_CONNECTIONS false, then terminate, then drop.
   */
  it('--drop shuts the door, then terminates, then drops database and role', () => {
    const r = run(['--drop', 'shop']);
    expect(r.status).toBe(0);
    const body = calls();
    const noConn = body.indexOf('ALLOW_CONNECTIONS false');
    const term = body.indexOf('pg_terminate_backend');
    const dropDb = body.indexOf('DROP DATABASE :"dbname"');
    const dropRole = body.indexOf('DROP ROLE IF EXISTS');
    expect(noConn).toBeGreaterThan(-1);
    expect(noConn).toBeLessThan(term);
    expect(term).toBeLessThan(dropDb);
    expect(dropDb).toBeLessThan(dropRole);
    expect(parseJson(r.stdout).dropped).toBe(true);
  });

  it('--drop guards the database half, so a half-made database still cleans up', () => {
    // A --create that died between CREATE ROLE and CREATE DATABASE leaves a
    // role with no database; ALTER DATABASE on something absent would abort
    // the script and strand the role forever.
    run(['--drop', 'shop']);
    const body = calls();
    expect(body).toMatch(/\\if :have_db/);
    expect(body).toMatch(/DROP ROLE IF EXISTS/);
    // The role drop sits OUTSIDE the guard.
    expect(body.indexOf('\\endif')).toBeLessThan(body.indexOf('DROP ROLE IF EXISTS'));
  });

  it('--status reports engine, name and existence as JSON', () => {
    const r = run(['--status', 'shop']);
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({
      ok: true,
      engine: 'postgres',
      name: 'fdb_shop',
      ready: true,
      exists: true,
    });
  });

  it('--status says ready:false, exists:false when the server does not answer', () => {
    writeStub('pg_isready', '#!/bin/sh\nexit 2\n');
    const r = run(['--status', 'shop']);
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({ ready: false, exists: false });
  });

  it('reports a psql failure as JSON on stdout and a message on stderr', () => {
    const r = run(['--create', 'shop'], {
      input: `${PW}\n`,
      env: { FD_DB_FAIL_PSQL: '1' },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/failed/);
    expect(parseJson(r.stdout).ok).toBe(false);
  });
});

describe('fd-db — dump', () => {
  it('streams pg_dump -Fc to stdout and writes nothing to disk', () => {
    const before = new Set(readdirRecursive(sandbox));
    const r = run(['--dump', 'shop']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('PGDMP-fake-custom-format');
    expect(argvLines().some((l) => l.startsWith('ARGV pg_dump -Fc -d fdb_shop'))).toBe(true);
    // No temp file: an unencrypted copy of a client's database must not be
    // left on the host by a dump that only ever needed to stream.
    const after = readdirRecursive(sandbox).filter((p) => !before.has(p) && p !== log);
    expect(after).toEqual([]);
  });

  /** stdout IS the dump — a JSON error object there would corrupt the archive. */
  it('keeps stdout free of JSON when the dump fails', () => {
    const r = run(['--dump', 'shop'], { env: { FD_DB_FAIL_PG_DUMP: '1' } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/pg_dump/);
    expect(r.stdout).not.toContain('{');
  });
});

/**
 * §3.18 — седьмой глагол. Восстановление управляемой базы из ночного снимка.
 *
 * Почему глагол, а не «панель зовёт pg_restore»: иначе панели пришлось бы
 * выдать право запускать `pg_restore` с ПРОИЗВОЛЬНЫМИ аргументами, а это
 * `-d postgres`, `--role`, `-h чужой-хост` — весь клиент PostgreSQL от имени
 * суперпользователя. Здесь снаружи приходит ровно слаг.
 *
 * Архив на stdin, а не файлом: путь пришлось бы валидировать (чей, куда ведёт
 * симлинк, кто подменит его между проверкой и чтением), а stdin приносит сам
 * вызывающий, и подменить его некому.
 */
describe('fd-db — restore (§3.18)', () => {
  beforeEach(() => {
    writeStub('pg_restore', stubBody('pg_restore'));
  });

  it('вливает дамп со stdin в выведенное имя базы, флагами из runbook 07', () => {
    const r = run(['--restore', 'shop'], { input: 'PGDMP-fake-archive' });
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({
      ok: true,
      engine: 'postgres',
      name: 'fdb_shop',
      restored: true,
      ignoredErrors: 0,
    });
    // Имя базы ВЫВЕДЕНО, флаги прибиты в коде — снаружи пришёл только слаг.
    expect(argvLines()).toContain('ARGV pg_restore --clean --if-exists -d fdb_shop');
    // И архив доехал именно на stdin.
    expect(calls()).toContain('PGDMP-fake-archive');
  });

  it('подчиняется тем же правилам аргументов, что и остальные глаголы', () => {
    // Новый глагол не должен стать дырой в узости, ради которой всё написано.
    expect(run(['--restore']).status).toBe(1);
    expect(run(['--restore', 'a', 'b']).status).toBe(1);
    expect(run(['--restore', '']).stderr).toMatch(/non-empty slug/);
    expect(run(['--restore', 'Postgres']).stderr).toMatch(/refusing slug/);
    expect(run(['--restore', '-d']).stderr).toMatch(/refusing slug/);
    expect(argvLines()).toEqual([]);
  });

  it('отказывает, если базы нет — и НЕ трогает pg_restore', () => {
    // Пустой ответ psql = базы нет. Создание базы это отдельное решение
    // владельца (и отдельный глагол): молча завести её здесь значило бы
    // восстановить проект, которого в панели нет.
    writeStub('psql', stubBody('psql'));
    const r = run(['--restore', 'shop'], { input: 'PGDMP' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/сначала создайте её в панели/);
    expect(argvLines().some((l) => l.startsWith('ARGV pg_restore'))).toBe(false);
  });

  /**
   * `--clean` роняет объекты, а живой пул держит на них блокировки: без
   * терминации первая же DROP TABLE встаёт в очередь за чужой транзакцией.
   * Дверь при этом закрыть нельзя (в отличие от `--drop`): `datallowconn=false`
   * не пустит и сам pg_restore.
   */
  it('сбрасывает чужие сессии ПЕРЕД вливанием, но не закрывает дверь', () => {
    run(['--restore', 'shop'], { input: 'PGDMP' });
    const body = calls();
    expect(body).toMatch(/pg_terminate_backend/);
    expect(body).not.toMatch(/ALLOW_CONNECTIONS false/);
    expect(body.indexOf('pg_terminate_backend')).toBeLessThan(body.indexOf('ARGV pg_restore'));
  });

  /**
   * pg_restore умеет дойти до конца, пропустив часть операторов. Это НЕ успех:
   * часть данных на месте, часть нет. Молчание здесь означало бы «Восстановлено»
   * поверх наполовину восстановленной базы.
   */
  it('докладывает число проигнорированных ошибок, а не прячет их', () => {
    writeStub(
      'pg_restore',
      `#!/bin/sh
echo "ARGV pg_restore $*" >> "$FD_DB_TEST_LOG"
cat > /dev/null
echo "pg_restore: warning: errors ignored on restore: 7" >&2
exit 0
`,
    );
    const r = run(['--restore', 'shop'], { input: 'PGDMP' });
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout).ignoredErrors).toBe(7);
  });

  it('провал pg_restore — отказ с последней внятной строкой, а не гора NOTICE', () => {
    writeStub(
      'pg_restore',
      `#!/bin/sh
cat > /dev/null
i=0; while [ $i -lt 50 ]; do echo "pg_restore: NOTICE: table does not exist, skipping" >&2; i=$((i+1)); done
echo "pg_restore: error: could not execute query: out of shared memory" >&2
exit 1
`,
    );
    const r = run(['--restore', 'shop'], { input: 'PGDMP' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/out of shared memory/);
    expect(r.stderr).not.toMatch(/skipping/);
    expect(parseJson(r.stdout).ok).toBe(false);
  });

  it('без pg_restore на хосте отказывает внятно', () => {
    rmSync(join(bin, 'pg_restore'));
    // PATH песочницы стоит первым, но настоящий pg_restore может лежать на
    // машине разработчика — тогда этот тест не про то. Проверяем текст в коде.
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(/pg_restore не найден/);
  });
});

describe('fd-db — ensure', () => {
  it('reports the server version without touching apt or systemctl in the sandbox', () => {
    const r = run(['--ensure']);
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({
      ok: true,
      engine: 'postgres',
      installed: false,
      version: '1',
    });
  });

  /**
   * Review M4. systemd reporting "started" is not the same as a cluster
   * accepting connections (failed initdb, a cluster left `down`, a port
   * conflict). The old code answered ok:true with an empty version, the panel
   * wrote `ready`, and the owner got a DATABASE_URL for a database that was
   * never created — the failure surfaced later, as a broken site.
   */
  it('fails loudly when the server does not answer, instead of ok:true with no version', () => {
    writeStub('psql', '#!/bin/sh\nexit 2\n');
    const r = run(['--ensure']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not answer/);
    expect(parseJson(r.stdout).ok).toBe(false);
  });

  /** Review M5: postgresql-client alone is not a server. */
  it('looks for the SERVER, not just the psql client', () => {
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(/have_pg_server/);
    expect(source).toMatch(/pg_ctlcluster/);
    expect(source).toMatch(/pg_lsclusters/);
    expect(source).toMatch(/\/usr\/lib\/postgresql/);
    // Both conditions gate the install: a client-only host must still install.
    expect(source).toMatch(/if ! command -v psql >\/dev\/null 2>&1 \|\| ! have_pg_server; then/);
  });

  it('enables and starts postgresql with TWO systemctl calls, never `enable --now`', () => {
    // Inside the helper we are already root and sudo is not involved, but the
    // split is the platform's convention (docs/map/security.md invariant 1):
    // sudo's fnmatch() over a joined argv does not match the combined form,
    // and backup-provision.ts was bitten by exactly that. A helper that models
    // it differently is a helper somebody copies wrong.
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(/systemctl enable postgresql/);
    expect(source).toMatch(/systemctl start postgresql/);
    expect(source).not.toMatch(/systemctl enable --now/);
  });

  it('installs postgresql only when psql is genuinely absent', () => {
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(/if ! command -v psql/);
    // Аргументы apt-get с QA F-17 отделены от имени бинарника (`apt_step`
    // ставит перед ними префикс транзиентного юнита), но сам набор прежний:
    // один пакет, без рекомендаций, без вопросов.
    expect(source).toMatch(
      /apt_step "apt-get install postgresql" install -y --no-install-recommends postgresql/,
    );
  });
});

/**
 * §3.19. `DATABASE_URL` всегда указывает на `127.0.0.1`, и на свежем Debian
 * это правда: `listen_addresses = localhost` — умолчание пакета. Но на сервере,
 * где PostgreSQL стоял ДО Freim Deploy, конфиг чужой, и управляемая база может
 * слушать `*`. Владелец об этом не узнает ниоткуда: панель поставила бы `ready`
 * и показала бы loopback-строку подключения.
 *
 * Хелпер СПРАШИВАЕТ и ДОКЛАДЫВАЕТ, но не чинит: `listen_addresses` — не наша
 * настройка, за ней могут стоять другие базы того же кластера, и молчаливая
 * правка чужого postgresql.conf с рестартом кластера — это ровно тот класс
 * действий, ради отсутствия которого хелперы вообще валидирующие.
 */
describe('fd-db — listen_addresses докладывается, но не правится (§3.19)', () => {
  /** psql, который отвечает по-разному на `SHOW server_version` и `SHOW listen_addresses`. */
  function writeAnsweringPsql(listen: string, version = '15.19'): void {
    writeStub(
      'psql',
      `#!/bin/sh
echo "ARGV psql $*" >> "$FD_DB_TEST_LOG"
for a in "$@"; do
  case "$a" in
    'SHOW listen_addresses') echo '${listen}'; exit 0 ;;
    'SHOW server_version') echo '${version}'; exit 0 ;;
  esac
done
echo "STDIN psql" >> "$FD_DB_TEST_LOG"
cat >> "$FD_DB_TEST_LOG"
echo "ENDSTDIN psql" >> "$FD_DB_TEST_LOG"
echo 1
exit 0
`,
    );
  }

  it('--ensure отдаёт listen_addresses рядом с версией', () => {
    writeAnsweringPsql('localhost');
    const r = run(['--ensure']);
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({
      ok: true,
      installed: false,
      version: '15.19',
      listen_addresses: 'localhost',
    });
  });

  it('отдаёт ЧУЖОЕ значение как есть — решение принимает панель, не хелпер', () => {
    writeAnsweringPsql('*');
    expect(parseJson(run(['--ensure']).stdout).listen_addresses).toBe('*');
  });

  it('--status тоже докладывает: конфиг мог измениться после создания базы', () => {
    // «Проверить на сервере» — единственная кнопка, которая спрашивает хост у
    // УЖЕ созданной базы; без этого поля владелец узнал бы про открытый
    // Postgres ровно один раз в жизни, в момент создания.
    writeAnsweringPsql('0.0.0.0,::1');
    expect(parseJson(run(['--status', 'shop']).stdout).listen_addresses).toBe('0.0.0.0,::1');
  });

  it('--status не выдумывает значение, когда сервер не отвечает', () => {
    writeStub('pg_isready', '#!/bin/sh\nexit 2\n');
    const r = run(['--status', 'shop']);
    expect(parseJson(r.stdout)).toMatchObject({ ready: false, listen_addresses: '' });
  });

  it('НИ ОДИН глагол не пишет в postgresql.conf и не рестартует кластер', () => {
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(/SHOW listen_addresses/);
    expect(source).not.toMatch(/ALTER SYSTEM/);
    expect(source).not.toMatch(/pg_reload_conf/);
    expect(source).not.toMatch(/postgresql\.conf/);
    expect(source).not.toMatch(/systemctl restart postgresql/);
  });
});

describe('fd-db — root/sandbox guards', () => {
  it('pins LC_ALL=C as the first executable statement (locale invariant, BKP-F6)', () => {
    const source = readFileSync(HELPER, 'utf8');
    const firstCode = source
      .split('\n')
      .find(
        (l) => l.trim() !== '' && !l.trim().startsWith('#') && l.trim() !== 'set -euo pipefail',
      );
    expect(firstCode?.trim()).toBe('export LC_ALL=C');
  });

  it('refuses to run as root when the sandbox override is set (documented guard)', () => {
    // Cannot actually run as root in tests; assert the guard exists in code.
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(/FD_DB_SANDBOX is a test-only override and must not be used as root/);
    expect(source).toMatch(/must run as root \(via the sudoers whitelist\)/);
  });

  it('drops privileges to the postgres user outside the sandbox', () => {
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(/runuser -u postgres --/);
  });
});

/** Flat list of every path under `dir` (files and directories). */
function readdirRecursive(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: string[] = [];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(d, entry);
      out.push(p);
      try {
        if (statSync(p).isDirectory()) walk(p);
      } catch {
        /* raced away — not a leftover we care about */
      }
    }
  };
  walk(dir);
  return out;
}

/**
 * QA F-17 (живой прогон 2026-08-29, rc.92). «Создать PostgreSQL» на хосте,
 * где панель и цель — одна машина, падало на первом же шаге:
 *
 *   W: Problem unlinking the file /var/cache/apt/pkgcache.bin … (30: Read-only file system)
 *   fd-db: apt-get update failed
 *
 * Юнит панели закалён `ProtectSystem=strict`, а `sudo` из mount-namespace не
 * выходит — он меняет uid, а не монтирование. То есть хелпер уже root, но
 * ВСЯ иерархия вокруг него read-only, кроме `ReadWritePaths`. Тот же класс,
 * что F-3 (там наследовался cgroup, здесь — namespace): код писался в расчёте
 * на удалённый сервер, где хелпер запускает sshd вне всякой песочницы.
 *
 * Проверяем ровно три вещи: (1) где apt может писать — поведение прежнее,
 * байт в байт (это путь удалённого сервера, регрессировать его нельзя);
 * (2) где не может — установка уходит в транзиентный юнит; (3) где и того
 * нет — владелец читает предложение сходить по SSH, а не вывод apt.
 *
 * В песочнице каталоги состояния apt берутся из-под `FD_DB_SANDBOX`, поэтому
 * «read-only» здесь — это настоящий `test -w` по настоящему каталогу с 0555,
 * а не подставленный флаг: проверяется та же строчка кода, что и на живом
 * хосте (где под root'ом `test -w` отвечает про флаги монтирования).
 */
describe('fd-db — ensure: установка пакета вне песочницы юнита панели (QA F-17)', () => {
  // `/usr` тут с §3.32б: каталоги состояния apt лежат в `/var`, а сам пакет
  // распаковывается в `/usr`, и это разные монтирования.
  const APT_DIRS = ['var/cache/apt', 'var/lib/apt/lists', 'var/lib/dpkg', 'usr'];

  function aptDirs(mode: number): void {
    for (const d of APT_DIRS) {
      const p = join(sandbox, d);
      mkdirSync(p, { recursive: true });
      chmodSync(p, mode);
    }
  }

  /** Возвращает права каталогам, иначе rm -rf в afterEach не сможет их снести. */
  function unlockAptDirs(): void {
    for (const d of APT_DIRS) {
      try {
        chmodSync(join(sandbox, d), 0o755);
      } catch {
        /* каталога может и не быть */
      }
    }
  }

  afterEach(unlockAptDirs);

  /** `apt-get`, который на `install` действительно «ставит» psql — как настоящий. */
  function writeAptStub(opts: { failWith?: string } = {}): void {
    writeStub(
      'apt-get',
      `#!/bin/sh
echo "ARGV apt-get $*" >> "$FD_DB_TEST_LOG"
${
  opts.failWith
    ? `printf '%s\\n' "${opts.failWith}" >&2
exit 100`
    : ''
}
if [ "$1" = "install" ]; then
  printf '#!/bin/sh\\necho "ARGV psql $*" >> "$FD_DB_TEST_LOG"\\necho 15.19\\n' > "$FD_DB_TEST_BIN/psql"
  chmod 755 "$FD_DB_TEST_BIN/psql"
fi
exit 0
`,
    );
  }

  /** `systemd-run`, который логирует свои флаги и выполняет то, что после `--`. */
  function writeSystemdRunStub(): void {
    writeStub(
      'systemd-run',
      `#!/bin/sh
echo "ARGV systemd-run $*" >> "$FD_DB_TEST_LOG"
while [ "$1" != "--" ]; do
  shift
  [ $# -eq 0 ] && exit 0
done
shift
exec "$@"
`,
    );
  }

  const ensure = (): ReturnType<typeof run> => run(['--ensure'], { env: { FD_DB_TEST_BIN: bin } });

  const systemdRunLines = (): string[] =>
    argvLines().filter((l) => l.startsWith('ARGV systemd-run'));

  it('ставит пакет НАПРЯМУЮ, когда apt может писать (путь удалённого сервера)', () => {
    aptDirs(0o755);
    rmSync(join(bin, 'psql'));
    writeAptStub();
    writeSystemdRunStub();

    const r = ensure();
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({ ok: true, installed: true, version: '15.19' });
    expect(argvLines()).toContain('ARGV apt-get update -qq');
    expect(argvLines()).toContain('ARGV apt-get install -y --no-install-recommends postgresql');
    // Ни одного транзиентного юнита: там, где apt и так работает, поведение
    // обязано остаться прежним — это ровно путь удалённого сервера по SSH.
    expect(systemdRunLines()).toEqual([]);
  });

  it('уходит в транзиентный юнит, когда писать в этом namespace нельзя', () => {
    aptDirs(0o555);
    rmSync(join(bin, 'psql'));
    writeAptStub();
    writeSystemdRunStub();

    const r = ensure();
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({ ok: true, installed: true });
    // Пробный запуск + два вызова apt: механизм проверяется ДО того, как им
    // пользуются, иначе «systemd-run есть в PATH» ещё не значит «работает».
    expect(systemdRunLines().length).toBe(3);
    for (const line of systemdRunLines()) {
      expect(line).toContain('--pipe');
      expect(line).toContain('--wait');
      expect(line).toContain('--collect');
    }
    expect(systemdRunLines()[1]).toContain('apt-get');
    expect(argvLines()).toContain('ARGV apt-get update -qq');
  });

  it('отказывает внятно (и НЕ трогает apt), когда транзиентного юнита нет', () => {
    aptDirs(0o555);
    rmSync(join(bin, 'psql'));
    writeAptStub();
    // systemd-run не подсунут: настоящий (если он есть на машине разработчика)
    // песочницей не принимается, значит механизм считается недоступным.

    const r = ensure();
    expect(r.status).toBe(1);
    expect(parseJson(r.stdout).ok).toBe(false);
    // Владелец должен прочитать, ЧТО делать, а не «apt-get update failed».
    expect(r.stderr).toMatch(/панель не может ставить пакеты/i);
    expect(r.stderr).toMatch(/--ensure/);
    // §3.32: и он обязан сказать, что apt НЕ ЗАПУСКАЛСЯ — иначе владелец
    // полезет чинить наполовину распакованный пакет, которого нет.
    expect(r.stderr).toMatch(/не устанавливался/);
    // И ни одного вызова apt: отказ случается ДО необратимого шага.
    expect(argvLines().filter((l) => l.startsWith('ARGV apt-get'))).toEqual([]);
  });

  /**
   * §3.32(б). `ProtectSystem=full` — не `strict`: он оставляет `/var`
   * записываемым и закрывает `/usr`, `/boot`, `/etc`. Проверка по трём
   * каталогам `/var` считала такой хост здоровым, apt честно доходил до
   * распаковки и падал уже внутри — то есть отказ ловился ПОСТФАКТУМ,
   * классификацией вывода apt, посреди возможно начатой dpkg-транзакции.
   */
  it('уходит в транзиентный юнит, когда read-only только /usr (§3.32б)', () => {
    aptDirs(0o755);
    chmodSync(join(sandbox, 'usr'), 0o555);
    rmSync(join(bin, 'psql'));
    writeAptStub();
    writeSystemdRunStub();

    const r = ensure();
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({ ok: true, installed: true });
    // Решение принято ДО первого apt-get: пробный запуск механизма, потом два
    // шага apt — все три через транзиентный юнит.
    expect(systemdRunLines().length).toBe(3);
  });

  it('превращает read-only-отказ apt в объяснение, а не в сырой вывод apt', () => {
    aptDirs(0o755);
    rmSync(join(bin, 'psql'));
    writeAptStub({
      failWith:
        'W: Problem unlinking the file /var/cache/apt/pkgcache.bin - RemoveCaches (30: Read-only file system)',
    });

    const r = ensure();
    expect(r.status).toBe(1);
    // §3.32: свой текст, а не общий с «механизма нет» — здесь установка МОГЛА
    // оборваться на середине, и владельцу надо ещё понять, что смонтировано ro.
    expect(r.stderr).toMatch(/только для чтения/i);
    expect(r.stderr).toMatch(/findmnt/);
    // Именно то, на что жаловался прогон: сырой вывод apt в лицо владельцу.
    expect(r.stderr).not.toMatch(/RemoveCaches/);
  });

  /**
   * §3.32(а). Отказ, который владелец МОЖЕТ починить, обязан приехать не одним
   * абзацем: панель показывает его тостом, и выковыривать оттуда команду
   * выделением мыши — не «действенный отказ». Код и команда в JSON — это то,
   * из чего панель делает кнопку «скопировать».
   */
  it('отказ «механизма нет» несёт машиночитаемые код и команду', () => {
    aptDirs(0o555);
    rmSync(join(bin, 'psql'));
    writeAptStub();

    const body = parseJson(ensure().stdout);
    expect(body.ok).toBe(false);
    expect(body.code).toBe('ENSURE_NO_TRANSIENT_UNIT');
    expect(String(body.command)).toMatch(/^sudo \S*fd-db --ensure$/);
  });

  it('отказ «apt уткнулся в read-only» несёт СВОЙ код и свой текст', () => {
    aptDirs(0o755);
    rmSync(join(bin, 'psql'));
    writeAptStub({
      failWith:
        'W: Problem unlinking the file /var/cache/apt/pkgcache.bin - RemoveCaches (30: Read-only file system)',
    });

    const body = parseJson(ensure().stdout);
    expect(body.code).toBe('ENSURE_APT_READ_ONLY');
    expect(String(body.command)).toMatch(/fd-db --ensure$/);
  });

  /**
   * Две ситуации требуют разного от владельца: в первой apt не запускался
   * вовсе (чинить нечего, просто выполнить по SSH), во второй установка могла
   * оборваться на середине и надо ещё понять, ЧТО смонтировано ro. Одна
   * строка на оба случая — это половина ответа в обоих.
   */
  it('тексты двух отказов различаются, и каждый говорит своё', () => {
    const source = readFileSync(HELPER, 'utf8');
    expect(source).not.toMatch(/NS_HINT/);
    expect(source).toMatch(/HINT_NO_MECHANISM=/);
    expect(source).toMatch(/HINT_APT_READ_ONLY=/);
    // Первый объясняет, что ничего не начато; второй — что могло оборваться.
    expect(source).toMatch(/HINT_NO_MECHANISM="[^"]*не устанавливался/);
    expect(source).toMatch(/HINT_APT_READ_ONLY="[^"]*findmnt/);
  });

  it('не уводит в транзиентный юнит НИ ОДИН другой глагол', () => {
    aptDirs(0o555);
    writeAptStub();
    writeSystemdRunStub();

    for (const args of [
      ['--create', 'shop'],
      ['--drop', 'shop'],
      ['--status', 'shop'],
    ]) {
      const r = run(args, { input: `${PW}\n`, env: { FD_DB_TEST_BIN: bin } });
      expect(r.status).toBe(0);
    }
    expect(systemdRunLines()).toEqual([]);
    expect(argvLines().filter((l) => l.startsWith('ARGV apt-get'))).toEqual([]);
  });

  it('работает из каталога, доступного всем — иначе runuser шумит про /root', () => {
    // `could not change directory to "/root": Permission denied` перед JSON —
    // косметика, но она ехала владельцу в сообщение об ошибке (QA F-17).
    writeStub(
      'psql',
      `#!/bin/sh
echo "PWD $(pwd)" >> "$FD_DB_TEST_LOG"
echo 1
`,
    );
    const r = run(['--status', 'shop']);
    expect(r.status).toBe(0);
    expect(calls()).toContain('PWD /\n');
  });
});

/**
 * §6.23 — роль бэкап-агента (после BKP-F24).
 *
 * Агент больше не ходит через `sudo fd-db --dump`: этот путь был недостижим
 * из его юнита по устройству (`NoNewPrivileges=yes` + setuid `sudo`) и три
 * недели молча ронял дампы всех управляемых баз. Теперь он входит СВОЕЙ
 * ролью Postgres по локальному сокету (peer-аутентификация), а завести эту
 * роль и выдать ей членство обязан этот хелпер.
 */
describe('fd-db — роль бэкап-агента', () => {
  /** SQL, ушедший в psql: всё между STDIN psql и ENDSTDIN psql. */
  const sqlSent = (): string =>
    calls()
      .split('\n')
      .reduce<{ on: boolean; out: string[] }>(
        (acc, line) => {
          if (line === 'STDIN psql') return { on: true, out: acc.out };
          if (line === 'ENDSTDIN psql') return { on: false, out: acc.out };
          return acc.on ? { on: true, out: [...acc.out, line] } : acc;
        },
        { on: false, out: [] },
      )
      .out.join('\n');

  it('--create сразу выдаёт членство: новая база бэкапится без ручного шага', () => {
    const r = run(['--create', 'shop'], { input: `${PW}\n` });
    expect(r.status).toBe(0);
    const sql = sqlSent();
    expect(sql).toContain('\\set backuprole fd-backup');
    expect(sql).toContain('GRANT :"rolename" TO :"backuprole"');
  });

  it('--grant-backup существует отдельно — для баз, заведённых до этой правки', () => {
    const r = run(['--grant-backup', 'shop']);
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout)).toMatchObject({ ok: true, name: 'fdb_shop', role: 'fd-backup' });
    expect(sqlSent()).toContain('GRANT :"rolename" TO :"backuprole"');
  });

  it('--grant-backup подчиняется тем же правилам аргументов, что и остальные глаголы', () => {
    // Иначе новый глагол стал бы дырой в узости, ради которой всё написано.
    expect(run(['--grant-backup']).status).toBe(1);
    expect(run(['--grant-backup', 'a', 'b']).status).toBe(1);
    expect(run(['--grant-backup', 'Postgres']).stderr).toMatch(/refusing slug/);
    expect(run(['--grant-backup', '']).stderr).toMatch(/non-empty slug/);
  });

  it('роль заводится без пароля и без лишних прав', () => {
    run(['--grant-backup', 'shop']);
    const sql = sqlSent();
    // LOGIN — иначе peer'ом не войти; INHERIT — иначе pg_dump не увидит
    // содержимого без SET ROLE и дамп выйдет неполным.
    expect(sql).toMatch(
      /CREATE ROLE :"backuprole" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE/,
    );
    // Пароля нет вовсе: он потребовал бы хранения и ротации, а peer его не
    // спрашивает.
    expect(sql).not.toMatch(/CREATE ROLE :"backuprole"[^\n]*PASSWORD/);
  });

  it('роль создаётся только если её нет — повторный вызов не падает', () => {
    run(['--grant-backup', 'shop']);
    const sql = sqlSent();
    expect(sql).toContain(
      "SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'backuprole')",
    );
    expect(sql).toContain('\\if :need_backup_role');
  });
});
