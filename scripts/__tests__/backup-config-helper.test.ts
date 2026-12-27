// fd-backup-config — the fourth validating root helper, run by a real shell.
//
// It is whitelisted in sudoers WITHOUT an argument specification (see the
// comment in scripts/harden-host.sh for why a glob there would be unsound), so
// every constraint that keeps `sudo fd-backup-config` from being a write
// primitive over /etc lives in the script — and therefore has to be tested
// here, not assumed.
//
// The helper refuses to run as root when FD_BACKUP_CONFIG_DIR is set, and
// refuses to run as anything else when it is not. That is what makes it
// testable without root while keeping the override useless to an attacker: it
// can only ever point a NON-root run somewhere it could already write.
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FD_BACKUP_CONFIG, runConfigHelper } from './backup-fixtures.js';

let dir: string;
let conf: string;

const GOOD_INPUT = [
  '[conf]',
  'SITES_ROOT=/srv/frostdeploy',
  'EXCLUDE_PATHS=/srv/frostdeploy/*/shared/tmp /var/lib/caddy/logs',
  '',
  '[env]',
  'AWS_ACCESS_KEY_ID=tenant:key',
  'AWS_SECRET_ACCESS_KEY=s3cr3t/+abc=',
  'RESTIC_REPOSITORY=s3:https://s3.cloud.ru/fd-backups-srv-7/repo',
  '',
  '[password]',
  'correct-horse-battery-staple',
  '',
].join('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-backup-config-'));
  conf = join(dir, 'backup');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const mode = (p: string): string => (statSync(p).mode & 0o777).toString(8).padStart(4, '0');

/**
 * BKP-F6 (живой прогон 2026-08-16): диапазоны в bash-регексах сравниваются
 * по порядку сортировки ЛОКАЛИ, а не по кодам символов. Под en_US.UTF-8 —
 * дефолт обычного Debian-хоста — в `[!-~]` не попадают ни буквы, ни цифры,
 * поэтому хелпер отвергал ЛЮБОЙ нормальный S3-ключ, и провижининг агента не
 * мог пройти ни разу. Тесты этого не ловили: они гоняются под локалью
 * раннера, где повезло. Отсюда две проверки:
 *   - структурная (пин локали в самом скрипте) — работает везде и ловит
 *     удаление фикса; проверено: без `export LC_ALL=C` она падает;
 *   - поведенческая — реальный прогон под UTF-8-локалью. Ловит регрессию
 *     только на glibc (CI, целевые хосты): у BSD-libc на macOS коллация
 *     другая, и там `[!-~]` работает «правильно» даже без пина. Именно
 *     поэтому одной поведенческой мало.
 */
describe('fd-backup-config — локаль не должна ломать проверку значений (BKP-F6)', () => {
  const utf8Locale = (() => {
    const r = spawnSync('locale', ['-a'], { encoding: 'utf8' });
    const list = (r.stdout ?? '').split('\n');
    return (
      list.find((l) => /^en_US\.(utf8|UTF-8)$/.test(l.trim())) ??
      list.find((l) => /\.(utf8|UTF-8)$/.test(l.trim())) ??
      null
    );
  })();

  it('пинит LC_ALL=C — без этого диапазоны зависят от коллации хоста', () => {
    const source = readFileSync(FD_BACKUP_CONFIG, 'utf8');
    expect(source).toMatch(/^export LC_ALL=C$/m);
  });

  it.skipIf(!utf8Locale)('принимает обычный ключ под UTF-8-локалью', () => {
    const r = spawnSync('bash', [FD_BACKUP_CONFIG, 'sites'], {
      encoding: 'utf8',
      input: GOOD_INPUT,
      env: {
        ...process.env,
        FD_BACKUP_CONFIG_DIR: conf,
        // Ровно та локаль, под которой провижининг падал на живом хосте.
        LANG: utf8Locale!,
        LC_ALL: utf8Locale!,
      },
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(existsSync(join(conf, 'sites.env'))).toBe(true);
  });
});

describe('fd-backup-config — happy path', () => {
  it('writes all three files with the documented modes', () => {
    const r = runConfigHelper(conf, ['sites'], GOOD_INPUT);

    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);

    // 0700 on the directory is what actually keeps the credentials private;
    // the agent reads them through CAP_DAC_READ_SEARCH, nothing else can.
    expect(mode(conf)).toBe('0700');
    // .conf carries no secret (spec §8.4) — secrets are 0600.
    expect(mode(join(conf, 'sites.conf'))).toBe('0644');
    expect(mode(join(conf, 'sites.env'))).toBe('0600');
    expect(mode(join(conf, 'repo-password-sites'))).toBe('0600');

    expect(readFileSync(join(conf, 'sites.conf'), 'utf8')).toContain('SITES_ROOT=/srv/frostdeploy');
    expect(readFileSync(join(conf, 'sites.env'), 'utf8')).toContain(
      'RESTIC_REPOSITORY=s3:https://s3.cloud.ru/fd-backups-srv-7/repo',
    );
    // restic reads the whole password file, so it must hold the password and
    // a newline — no banner comment, no trailing spaces.
    expect(readFileSync(join(conf, 'repo-password-sites'), 'utf8')).toBe(
      'correct-horse-battery-staple\n',
    );
  });

  it('is idempotent and replaces a section wholesale', () => {
    runConfigHelper(conf, ['sites'], GOOD_INPUT);
    const second = runConfigHelper(
      conf,
      ['sites'],
      ['[env]', 'RESTIC_REPOSITORY=s3:https://s3.cloud.ru/other/repo', ''].join('\n'),
    );

    expect(second.status).toBe(0);
    const env = readFileSync(join(conf, 'sites.env'), 'utf8');
    expect(env).toContain('s3.cloud.ru/other/repo');
    // Replacement, not merge: the old key is GONE. A merge could never express
    // "this credential was revoked".
    expect(env).not.toContain('AWS_ACCESS_KEY_ID');
    // An omitted section leaves its file untouched.
    expect(readFileSync(join(conf, 'sites.conf'), 'utf8')).toContain('SITES_ROOT=');
  });

  it('accepts the platform instance too', () => {
    const r = runConfigHelper(conf, ['platform'], '[password]\nabc123\n');
    expect(r.status).toBe(0);
    expect(existsSync(join(conf, 'repo-password-platform'))).toBe(true);
  });

  it('accepts INCLUDE/EXCLUDE paths under the allowed roots (SEC-2 positive)', () => {
    const r = runConfigHelper(
      conf,
      ['sites'],
      [
        '[conf]',
        'INCLUDE_PATHS=/srv/frostdeploy/site/extra /var/lib/caddy/x',
        'EXCLUDE_PATHS=/etc/frostdeploy/skip',
        '',
      ].join('\n'),
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('validates paths against a custom SITES_ROOT even when it comes AFTER the path line', () => {
    // The prefix check is post-parse for exactly this ordering: a path that is
    // only legal because of a later SITES_ROOT must still pass. The custom root
    // must itself be under /srv/frostdeploy (SEC-2 round 2).
    const r = runConfigHelper(
      conf,
      ['sites'],
      [
        '[conf]',
        'INCLUDE_PATHS=/srv/frostdeploy/tenant/a/extra',
        'SITES_ROOT=/srv/frostdeploy/tenant',
        '',
      ].join('\n'),
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('accepts SITES_ROOT that is exactly the base project root', () => {
    const r = runConfigHelper(conf, ['sites'], '[conf]\nSITES_ROOT=/srv/frostdeploy\n');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  // §6.17: ключ остаётся настраиваемым — просто в пределах каталога состояния
  // агента. Дефолт самого агента (`${STATE_DIR}/cache`) обязан проходить.
  it.each([
    ['дефолт агента', '/var/lib/frostdeploy-backup/cache'],
    ['сам каталог состояния', '/var/lib/frostdeploy-backup'],
    ['глубже внутри', '/var/lib/frostdeploy-backup/cache/sites'],
  ])('принимает RESTIC_CACHE_DIR: %s', (_name, value) => {
    const r = runConfigHelper(conf, ['sites'], `[env]\nRESTIC_CACHE_DIR=${value}\n`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(join(conf, 'sites.env'), 'utf8')).toContain(`RESTIC_CACHE_DIR=${value}`);
  });
});

describe('fd-backup-config — refusals', () => {
  const cases: [string, string[], string, RegExp][] = [
    ['an unknown instance', ['production'], GOOD_INPUT, /expected platform\|sites/],
    ['an instance that is a path', ['../../etc/cron.d/x'], GOOD_INPUT, /expected platform\|sites/],
    ['no instance at all', [], GOOD_INPUT, /usage/],
    ['two arguments', ['sites', 'extra'], GOOD_INPUT, /usage/],
    ['an unknown key in [env]', ['sites'], '[env]\nAWS_EVIL=1\n', /not allowed in \[env\]/],
    ['a conf key in [env]', ['sites'], '[env]\nSITES_ROOT=/x\n', /not allowed in \[env\]/],
    ['an unknown section', ['sites'], '[secrets]\nX=1\n', /unknown section/],
    ['data before any section', ['sites'], 'RESTIC_REPOSITORY=x\n', /before the first section/],
    ['a duplicate key', ['sites'], '[env]\nRESTIC_REPOSITORY=a\nRESTIC_REPOSITORY=b\n', /repeats/],
    ['a duplicate section', ['sites'], '[env]\nRESTIC_REPOSITORY=a\n[env]\n', /appears twice/],
    ['a value with a space', ['sites'], '[env]\nRESTIC_REPOSITORY=a b\n', /without spaces/],
    ['a two-line password', ['sites'], '[password]\nfirst\nsecond\n', /exactly one line/],
    ['an empty password section', ['sites'], '[password]\n', /is empty/],
    ['empty stdin', ['sites'], '', /empty configuration/],
    ['a lowercase key', ['sites'], '[env]\naws_access_key_id=x\n', /bad key/],
    // SEC-1: an executable path is not a settable key. If it were, the panel
    // could point restic/sqlite3/node/fd-snapshot at a script of its own and
    // then start the unit, reading the whole host as CAP_DAC_READ_SEARCH.
    [
      'RESTIC_BIN as a conf key',
      ['sites'],
      '[conf]\nRESTIC_BIN=/home/x\n',
      /not allowed in \[conf\]/,
    ],
    [
      'SQLITE_BIN as a conf key',
      ['sites'],
      '[conf]\nSQLITE_BIN=/home/x\n',
      /not allowed in \[conf\]/,
    ],
    ['NODE_BIN as a conf key', ['sites'], '[conf]\nNODE_BIN=/home/x\n', /not allowed in \[conf\]/],
    [
      'FD_SNAPSHOT_JS as a conf key',
      ['sites'],
      '[conf]\nFD_SNAPSHOT_JS=/home/x\n',
      /not allowed in \[conf\]/,
    ],
    // Also gone from [env] (agent defaults it to a fixed per-instance path).
    [
      'RESTIC_PASSWORD_FILE as an env key',
      ['sites'],
      '[env]\nRESTIC_PASSWORD_FILE=/etc/shadow\n',
      /not allowed in \[env\]/,
    ],
    // Minor 6: systemd EnvironmentFile parses quotes and trailing backslash;
    // the agent's line reader does not, so they are refused in [env] values.
    [
      'a double quote in an env value',
      ['sites'],
      '[env]\nRESTIC_REPOSITORY=a"b\n',
      /must not contain quotes/,
    ],
    [
      'a single quote in an env value',
      ['sites'],
      "[env]\nRESTIC_REPOSITORY=a'b\n",
      /must not contain quotes/,
    ],
    [
      'a trailing backslash in an env value',
      ['sites'],
      '[env]\nRESTIC_REPOSITORY=abc\\\n',
      /must not end with a backslash/,
    ],
    // SEC-2: INCLUDE_PATHS/EXCLUDE_PATHS are confined to known roots.
    [
      'INCLUDE_PATHS pointing at /etc',
      ['sites'],
      '[conf]\nINCLUDE_PATHS=/etc\n',
      /outside the allowed roots/,
    ],
    [
      'INCLUDE_PATHS pointing at /root',
      ['sites'],
      '[conf]\nINCLUDE_PATHS=/root/.ssh\n',
      /outside the allowed roots/,
    ],
    [
      'INCLUDE_PATHS with one bad element among good',
      ['sites'],
      '[conf]\nINCLUDE_PATHS=/srv/frostdeploy/a /home/bob\n',
      /outside the allowed roots/,
    ],
    [
      'a relative INCLUDE_PATHS element',
      ['sites'],
      '[conf]\nINCLUDE_PATHS=relative/path\n',
      /not an absolute path/,
    ],
    [
      'a .. escape in INCLUDE_PATHS',
      ['sites'],
      '[conf]\nINCLUDE_PATHS=/srv/frostdeploy/../etc\n',
      /refused/,
    ],
    // SEC-2 round 2: SITES_ROOT is itself panel-controlled, is backed up
    // wholesale, and seeds the allowlist — so it must be pinned under the fixed
    // project root, or the whole confinement is circular.
    [
      'SITES_ROOT=/ (collapses the prefix check into allow-all)',
      ['sites'],
      '[conf]\nSITES_ROOT=/\nINCLUDE_PATHS=/etc/shadow\n',
      /SITES_ROOT must be \/srv\/frostdeploy/,
    ],
    [
      'SITES_ROOT=/ on its own (whole-host wholesale backup)',
      ['sites'],
      '[conf]\nSITES_ROOT=/\n',
      /SITES_ROOT must be \/srv\/frostdeploy/,
    ],
    [
      'SITES_ROOT=/home turning a home dir into a legal root',
      ['sites'],
      '[conf]\nSITES_ROOT=/home\nINCLUDE_PATHS=/home/victim/.ssh\n',
      /SITES_ROOT must be \/srv\/frostdeploy/,
    ],
    [
      'SITES_ROOT as a sibling of the base root (prefix-string, not segment)',
      ['sites'],
      '[conf]\nSITES_ROOT=/srv/frostdeploydeeper\n',
      /SITES_ROOT must be \/srv\/frostdeploy/,
    ],
    [
      'a .. escape in SITES_ROOT',
      ['sites'],
      '[conf]\nSITES_ROOT=/srv/frostdeploy/../etc\n',
      /SITES_ROOT.*'\.\.'|refused/,
    ],
    // Regression guard: the caddy sibling must STILL be rejected after the
    // under_prefix refactor.
    [
      'INCLUDE_PATHS at the /var/lib/caddy-evil sibling',
      ['sites'],
      '[conf]\nINCLUDE_PATHS=/var/lib/caddy-evil\n',
      /outside the allowed roots/,
    ],
    // §6.17: RESTIC_CACHE_DIR был в allowlist'е и принимался КАК ЕСТЬ. Это не
    // эксфильтрация (кэш restic — зашифрованные блобы репозитория, а не данные
    // хоста), но полноценная DoS-мина: агент отдаёт значение restic'у как
    // --cache-dir, и тот заполняет чужой каталог — /tmp, /boot, раздел с
    // базами. Каталог состояния агента — фиксированный, значит и кэш обязан
    // жить под ним.
    [
      'RESTIC_CACHE_DIR вне каталога состояния агента',
      ['sites'],
      '[env]\nRESTIC_CACHE_DIR=/tmp/anywhere\n',
      /RESTIC_CACHE_DIR must be/,
    ],
    [
      'RESTIC_CACHE_DIR у соседа каталога состояния (префикс-строка, не сегмент)',
      ['sites'],
      '[env]\nRESTIC_CACHE_DIR=/var/lib/frostdeploy-backup-evil\n',
      /RESTIC_CACHE_DIR must be/,
    ],
    [
      'RESTIC_CACHE_DIR с .. наружу',
      ['sites'],
      '[env]\nRESTIC_CACHE_DIR=/var/lib/frostdeploy-backup/../../../tmp\n',
      /RESTIC_CACHE_DIR.*'\.\.'|refused/,
    ],
    [
      'RESTIC_CACHE_DIR относительным путём',
      ['sites'],
      '[env]\nRESTIC_CACHE_DIR=cache\n',
      /RESTIC_CACHE_DIR must be an absolute path/,
    ],
  ];

  it.each(cases)('refuses %s', (_name, args, stdin, message) => {
    const r = runConfigHelper(conf, args, stdin);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
  });

  it('writes nothing at all when any line is rejected', () => {
    const r = runConfigHelper(
      conf,
      ['sites'],
      ['[env]', 'RESTIC_REPOSITORY=s3:https://ok/repo', 'AWS_EVIL=1', ''].join('\n'),
    );

    expect(r.status).toBe(1);
    // Validation completes before the first write: a half-applied backup
    // configuration is worse than none, because it looks configured.
    expect(existsSync(join(conf, 'sites.env'))).toBe(false);
  });

  it('leaves an existing file untouched when the new input is rejected', () => {
    runConfigHelper(conf, ['sites'], GOOD_INPUT);
    const before = readFileSync(join(conf, 'sites.env'), 'utf8');

    const r = runConfigHelper(conf, ['sites'], '[env]\nAWS_EVIL=1\n');

    expect(r.status).toBe(1);
    expect(readFileSync(join(conf, 'sites.env'), 'utf8')).toBe(before);
  });

  it('cannot be made to smuggle a newline into a value', () => {
    // A value cannot contain a newline: the parser is line-based, so the text
    // after it is simply the next line — and there it fails the allowlist
    // instead of becoming a second, unreviewed key in the env file.
    const r = runConfigHelper(
      conf,
      ['sites'],
      '[env]\nRESTIC_REPOSITORY=ok\nLD_PRELOAD=/tmp/evil.so\n',
    );

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/LD_PRELOAD/);
    expect(existsSync(join(conf, 'sites.env'))).toBe(false);
  });

  it('refuses an over-sized stdin without writing anything', () => {
    const huge = `[env]\nRESTIC_REPOSITORY=${'a'.repeat(20000)}\n`;
    const r = runConfigHelper(conf, ['sites'], huge);

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/larger than 16384 bytes/);
    expect(existsSync(join(conf, 'sites.env'))).toBe(false);
  });

  it('refuses more lines than the limit', () => {
    const many = ['[conf]', ...Array.from({ length: 200 }, () => '# filler'), ''].join('\n');
    const r = runConfigHelper(conf, ['sites'], many);

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/more than 64 lines/);
  });
});

describe('fd-backup-config — privilege gate', () => {
  it('refuses to run without root when no sandbox override is set', () => {
    // The real invocation is `sudo fd-backup-config <instance>`; without root
    // it must not proceed, however inviting the arguments look.
    const r = spawnSync('bash', [FD_BACKUP_CONFIG, 'sites'], {
      encoding: 'utf8',
      input: GOOD_INPUT,
      env: { ...process.env, FD_BACKUP_CONFIG_DIR: '' },
    });

    if (process.getuid?.() === 0) {
      expect(r.status).toBe(0);
      return;
    }
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/must run as root/);
  });

  it('never offers a way to read what it wrote', () => {
    // Deliberate asymmetry (spec §8.4): the panel may replace the credentials
    // it once generated, but a compromised panel must not be able to read the
    // ones already on the host.
    const script = readFileSync(FD_BACKUP_CONFIG, 'utf8');
    for (const verb of ['--show', '--cat', '--read', '--dump', '--get']) {
      expect(script).not.toContain(`${verb})`);
    }
  });
});

describe('fd-backup-config — atomic write', () => {
  it('renames into place instead of truncating the destination', () => {
    // A reader (the agent, restic) must see either the old file or the new
    // one. `install`/`cp` onto a live path leaves a window where the file is
    // empty — for repo-password that means a backup run failing to decrypt.
    const script = readFileSync(FD_BACKUP_CONFIG, 'utf8');
    expect(script).toMatch(/mktemp "\$\{dest\}\.XXXXXX"/);
    expect(script).toMatch(/mv -f "\$\{tmp\}" "\$\{dest\}"/);
    expect(script).toMatch(/chown root:root "\$\{tmp\}"/);
  });

  it('leaves no temporary file behind on success', () => {
    runConfigHelper(conf, ['sites'], GOOD_INPUT);
    const leftovers = spawnSync('sh', ['-c', `ls ${conf}`], { encoding: 'utf8' }).stdout;
    expect(leftovers.split('\n').filter(Boolean).sort()).toEqual([
      'repo-password-sites',
      'sites.conf',
      'sites.env',
    ]);
  });

  it('does not leave the staged stdin copy in /tmp', () => {
    const probe = mkdtempSync(join(tmpdir(), 'fd-backup-config-tmp-'));
    writeFileSync(join(probe, 'marker'), 'x');
    runConfigHelper(conf, ['sites'], GOOD_INPUT, { TMPDIR: probe });
    const left = spawnSync('sh', ['-c', `ls ${probe}`], { encoding: 'utf8' }).stdout;
    expect(left.trim()).toBe('marker');
    rmSync(probe, { recursive: true, force: true });
  });
});
