// fd-restore-apply — the fifth validating root helper (stage 7b, task 1 —
// docs/superpowers/plans/2026-08-16-backups-stage7b-restore.md), run by a
// real shell.
//
// Like the other four it is whitelisted in sudoers WITHOUT an argument
// specification, so every constraint that keeps `sudo fd-restore-apply` from
// being a root write primitive over the whole filesystem lives in the script
// itself — and therefore has to be tested here, not assumed.
//
// Sandbox convention mirrors fd-backup-config: FD_RESTORE_SANDBOX points the
// helper at a scratch directory AND makes it refuse to run as root, so a
// real (root) invocation can never be redirected, while a non-root test run
// can only write where it already could. In the sandbox:
//   staging root = $FD_RESTORE_SANDBOX/.fd-restore (prod: ~<SUDO_USER>/.fd-restore)
//   sites root   = $FD_RESTORE_SANDBOX/sites     (prod: /etc/frostdeploy/base-dirs
//                                                 first line, else /srv/frostdeploy)
//   chown + `id fd-<slug>` checks are skipped    (no such users on a dev box)
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HELPER = resolve(import.meta.dirname, '..', 'fd-restore-apply');

let sandbox: string;
let staging: string;
let sites: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'fd-restore-apply-'));
  staging = join(sandbox, '.fd-restore');
  sites = join(sandbox, 'sites');
  mkdirSync(staging, { recursive: true });
  mkdirSync(sites, { recursive: true });
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('bash', [HELPER, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FD_RESTORE_SANDBOX: sandbox },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Builds a staged tree under staging/<name>/shared/... and the live project dir. */
function makeStaged(name: string, files: Record<string, string>): string {
  const from = join(staging, name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(from, 'shared', rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return from;
}

function makeProject(slug: string): string {
  const dir = join(sites, slug, 'shared');
  mkdirSync(dir, { recursive: true });
  return dir;
}

const mode = (p: string): string => (statSync(p).mode & 0o777).toString(8).padStart(4, '0');

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

describe('fd-restore-apply — apply', () => {
  it('copies the staged tree into <root>/<slug>/shared with documented modes', () => {
    makeProject('les-mubles');
    const from = makeStaged('r1', {
      'data/site.db': 'sqlite-bytes',
      'env/web.env': 'PORT=4300',
    });

    const r = run(['--from', from, '--project', 'les-mubles']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);

    const body = parseJson(r.stdout);
    expect(body.ok).toBe(true);
    expect(body.files).toBe(2);
    expect(body.created).toBe(2);
    expect(body.overwritten).toBe(0);

    const db = join(sites, 'les-mubles', 'shared', 'data', 'site.db');
    expect(readFileSync(db, 'utf8')).toBe('sqlite-bytes');
    // 0660/0770 — устойчивое состояние родной модели дерева (g+rwX по
    // shared/, applyProjectOwnership). Прежние 0640/0750 закрывали
    // восстановленную базу от ПРОЦЕССА САЙТА на запись, а новые каталоги —
    // от панели на вход (аудит 2026-08-17).
    expect(mode(db)).toBe('0660');
    expect(mode(join(sites, 'les-mubles', 'shared', 'data'))).toBe('0770');
    // No half-written temp file left behind.
    expect(existsSync(`${db}.fd-restore-tmp`)).toBe(false);
  });

  it('BKP-F21: base-dirs с шапкой-комментарием даёт корень из первой НЕ-комментарной строки', () => {
    // Ровно тот файл, что пишет harden-host.sh: две строки комментария, потом
    // путь. Живой сбой: `head -n 1` возвращал комментарий, tr склеивал его в
    // "#ManagedbyFrostDeploy…" и каждое восстановление умирало на
    // "project does not exist". Парсер обязан пропустить комментарии.
    writeFileSync(
      join(sandbox, 'base-dirs'),
      [
        '# Managed by FrostDeploy harden-host.sh — разрешённые корни проектов.',
        '# fd-install-unit и fd-create-user не примут путь вне этих каталогов.',
        sites,
        '',
      ].join('\n'),
    );
    makeProject('astro-starter');
    const from = makeStaged('r-f21', { 'data/notes.txt': 'после восстановления' });

    const r = run(['--from', from, '--project', 'astro-starter']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout).ok).toBe(true);
    expect(readFileSync(join(sites, 'astro-starter', 'shared', 'data', 'notes.txt'), 'utf8')).toBe(
      'после восстановления',
    );
  });

  it('BKP-F21: base-dirs из одних комментариев — откат на дефолтный корень, а не мусорный путь', () => {
    // Ни одной валидной строки: хелпер должен вести себя как без файла вовсе —
    // остаться на дефолтном корне (в песочнице это её sites/). Живой баг здесь
    // дал бы корень "#толькокомментарий" и отказ "does not exist".
    writeFileSync(join(sandbox, 'base-dirs'), '# только комментарий\n\n');
    makeProject('astro-starter');
    const from = makeStaged('r-f21b', { 'data/notes.txt': 'x' });

    const r = run(['--from', from, '--project', 'astro-starter']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(parseJson(r.stdout).ok).toBe(true);
  });

  it('counts an existing destination file as overwritten and replaces its content', () => {
    const shared = makeProject('site-a');
    mkdirSync(join(shared, 'data'), { recursive: true });
    writeFileSync(join(shared, 'data', 'site.db'), 'OLD');
    const from = makeStaged('r2', { 'data/site.db': 'NEW' });

    const r = run(['--from', from, '--project', 'site-a']);
    expect(r.status).toBe(0);
    const body = parseJson(r.stdout);
    expect(body.overwritten).toBe(1);
    expect(body.created).toBe(0);
    expect(readFileSync(join(shared, 'data', 'site.db'), 'utf8')).toBe('NEW');
  });

  it('does not follow an attacker-planted legacy temp symlink (security F1)', () => {
    const shared = makeProject('site-a');
    mkdirSync(join(shared, 'data'), { recursive: true });
    const outside = join(sandbox, 'root-owned-target');
    writeFileSync(outside, 'DO NOT TOUCH');
    const dest = join(shared, 'data', 'site.db');
    // This exact predictable name was previously passed to root cp/chmod/chown.
    symlinkSync(outside, `${dest}.fd-restore-tmp`);
    const from = makeStaged('r-symlink-temp', { 'data/site.db': 'RESTORED' });

    const r = run(['--from', from, '--project', 'site-a']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(dest, 'utf8')).toBe('RESTORED');
    expect(readFileSync(outside, 'utf8')).toBe('DO NOT TOUCH');
  });

  it('is idempotent: a second identical apply succeeds and counts overwrites', () => {
    makeProject('site-a');
    const from = makeStaged('r3', { 'data/site.db': 'X' });
    expect(run(['--from', from, '--project', 'site-a']).status).toBe(0);
    const second = run(['--from', from, '--project', 'site-a']);
    expect(second.status).toBe(0);
    expect(parseJson(second.stdout).overwritten).toBe(1);
  });
});

describe('fd-restore-apply — dry-run', () => {
  it('reports counts without touching anything', () => {
    const shared = makeProject('site-a');
    mkdirSync(join(shared, 'data'), { recursive: true });
    writeFileSync(join(shared, 'data', 'exists.db'), 'OLD');
    const from = makeStaged('r4', {
      'data/exists.db': 'NEW',
      'data/fresh.txt': 'hello',
    });

    const r = run(['--from', from, '--project', 'site-a', '--dry-run']);
    expect(r.status).toBe(0);
    const body = parseJson(r.stdout);
    expect(body.ok).toBe(true);
    expect(body.files).toBe(2);
    expect(body.created).toBe(1);
    expect(body.overwritten).toBe(1);

    expect(readFileSync(join(shared, 'data', 'exists.db'), 'utf8')).toBe('OLD');
    expect(existsSync(join(shared, 'data', 'fresh.txt'))).toBe(false);
  });
});

describe('fd-restore-apply — refusals', () => {
  it('refuses a project slug that is not [a-z0-9-]', () => {
    const from = makeStaged('r5', { 'data/x': 'x' });
    const r = run(['--from', from, '--project', '../etc']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/project/);
  });

  it('refuses --from outside the staging root', () => {
    makeProject('site-a');
    const outside = join(sandbox, 'elsewhere');
    mkdirSync(join(outside, 'shared'), { recursive: true });
    writeFileSync(join(outside, 'shared', 'f'), 'x');
    const r = run(['--from', outside, '--project', 'site-a']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/staging/);
  });

  it('refuses a staged tree containing a symlink, before writing anything', () => {
    const shared = makeProject('site-a');
    const from = makeStaged('r6', { 'data/a.txt': 'a', 'data/z.txt': 'z' });
    symlinkSync('/etc/passwd', join(from, 'shared', 'data', 'evil'));

    const r = run(['--from', from, '--project', 'site-a']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/symlink/);
    // Nothing was written — the refusal happens before the first copy.
    expect(existsSync(join(shared, 'data', 'a.txt'))).toBe(false);
    expect(existsSync(join(shared, 'data', 'z.txt'))).toBe(false);
  });

  it('refuses when the project directory does not exist', () => {
    const from = makeStaged('r7', { 'data/x': 'x' });
    const r = run(['--from', from, '--project', 'ghost']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/ghost/);
  });

  it('refuses when a live path component is a symlink escaping shared/', () => {
    const shared = makeProject('site-a');
    // Attacker (site process) planted shared/data -> /somewhere-else.
    const outside = join(sandbox, 'outside-target');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(shared, 'data'));
    const from = makeStaged('r8', { 'data/site.db': 'X' });

    const r = run(['--from', from, '--project', 'site-a']);
    expect(r.status).toBe(1);
    expect(existsSync(join(outside, 'site.db'))).toBe(false);
  });

  /**
   * Аудит 2026-08-17: containment проверялся внутри цикла записи, и дерево с
   * симлинком НЕ в первом каталоге применялось наполовину до die() — живой
   * shared/ оставался смесью двух эпох. Теперь все проверки — до первой
   * записи: при любом отказе на диске не должно измениться НИЧЕГО.
   */
  it('отказ по симлинку в СЕРЕДИНЕ плана не оставляет частично применённого дерева', () => {
    const shared = makeProject('site-a');
    const outside = join(sandbox, 'outside2');
    mkdirSync(outside, { recursive: true });
    // zz-плохой каталог сортируется ПОСЛЕ aa-хорошего: старый код успел бы
    // записать aa/ok.txt прежде, чем упереться в симлинк.
    symlinkSync(outside, join(shared, 'zz'));
    const from = makeStaged('r12', { 'aa/ok.txt': 'GOOD', 'zz/evil.txt': 'X' });

    const r = run(['--from', from, '--project', 'site-a']);
    expect(r.status).toBe(1);
    expect(existsSync(join(shared, 'aa', 'ok.txt'))).toBe(false);
    expect(existsSync(join(outside, 'evil.txt'))).toBe(false);
  });

  it('в снимке файл, на месте которого живой каталог — отказ до первой записи', () => {
    const shared = makeProject('site-a');
    mkdirSync(join(shared, 'data', 'site.db'), { recursive: true }); // каталог с именем файла
    const from = makeStaged('r13', { 'aa/ok.txt': 'GOOD', 'data/site.db': 'DB' });

    const r = run(['--from', from, '--project', 'site-a']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is a directory/);
    expect(existsSync(join(shared, 'aa', 'ok.txt'))).toBe(false);
  });

  it('refuses a staged dir without a shared/ top level', () => {
    makeProject('site-a');
    const from = join(staging, 'r9');
    mkdirSync(join(from, 'stuff'), { recursive: true });
    writeFileSync(join(from, 'stuff', 'f'), 'x');
    const r = run(['--from', from, '--project', 'site-a']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/shared/);
  });

  /**
   * §6.17 / BKP-F21: про корень проектов правду знали ТРИ места и расходились —
   * панель считала его из СВОЕГО `FD_BASE_DIR`, хелпер брал ПЕРВУЮ строку
   * base-dirs, а `projects.base_dir` (единственная строка, знающая, где проект
   * реально лежит) не читал никто. `--root` не делает корень настраиваемым: он
   * ВЫБИРАЕТ один из уже разрешённых, всё остальное — отказ.
   */
  describe('--root выбирает разрешённый корень (§6.17, BKP-F21)', () => {
    /** base-dirs с ДВУМЯ корнями: второй раньше был недостижим вовсе. */
    function writeBaseDirs(roots: string[]): void {
      writeFileSync(
        join(sandbox, 'base-dirs'),
        ['# Managed by FrostDeploy harden-host.sh', ...roots].join('\n') + '\n',
      );
    }

    it('применяет в ВТОРОЙ корень списка, а не только в первый', () => {
      const first = join(sandbox, 'sites');
      const second = join(sandbox, 'sites2');
      mkdirSync(join(second, 'site-a', 'shared'), { recursive: true });
      writeBaseDirs([first, second]);

      const from = makeStaged('r-root', { 'data/x.txt': 'second root' });
      const r = run(['--from', from, '--project', 'site-a', '--root', second]);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(readFileSync(join(second, 'site-a', 'shared', 'data', 'x.txt'), 'utf8')).toBe(
        'second root',
      );
    });

    it('отказывает на корне, которого нет в base-dirs', () => {
      const first = join(sandbox, 'sites');
      writeBaseDirs([first]);
      const evil = join(sandbox, 'evil');
      mkdirSync(join(evil, 'site-a', 'shared'), { recursive: true });

      const from = makeStaged('r-evil', { 'data/x.txt': 'nope' });
      const r = run(['--from', from, '--project', 'site-a', '--root', evil]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/refusing --root/);
      expect(existsSync(join(evil, 'site-a', 'shared', 'data', 'x.txt'))).toBe(false);
    });

    it('без base-dirs принимает только тот корень, что выбрал бы сам', () => {
      // Файла нет: список не заведён — значит разрешён ровно дефолт.
      const r = run([
        '--list-existing',
        '--project',
        'site-a',
        '--root',
        join(sandbox, 'somewhere'),
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/refusing --root/);
    });

    it('читающий режим уважает тот же выбор корня', () => {
      const first = join(sandbox, 'sites');
      const second = join(sandbox, 'sites2');
      const shared = join(second, 'site-a', 'shared');
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, 'only-in-second.txt'), 'x');
      writeBaseDirs([first, second]);

      const r = run(['--list-existing', '--project', 'site-a', '--root', second]);
      expect(r.status).toBe(0);
      expect(r.stdout.split('\n')).toContain('only-in-second.txt');
    });
  });

  /**
   * §6.17: план восстановления считал «что уже есть» непривилегированным
   * `find` от имени ssh-пользователя, а на хосте самой панели тот не входит
   * внутрь каталогов проекта (они принадлежат `fd-<slug>`). Невидимый файл
   * попадал в «создано», то есть план обещал «перезаписано 0» ровно там, где
   * восстановление перезаписывало живые данные. Наблюдалось вживую.
   *
   * Ответ — читающий глагол того же хелпера: sudoers уже разрешает его
   * ЦЕЛИКОМ, без спецификации аргументов, значит новый глагол не расширяет
   * привилегию ни на байт.
   */
  describe('--list-existing (§6.17)', () => {
    it('перечисляет относительные пути живого shared/ и завершает счётчиком', () => {
      const shared = makeProject('site-a');
      mkdirSync(join(shared, 'data'), { recursive: true });
      mkdirSync(join(shared, 'env'), { recursive: true });
      writeFileSync(join(shared, 'data', 'site.db'), 'db');
      writeFileSync(join(shared, 'env', 'web.env'), 'PORT=1');
      writeFileSync(join(shared, 'note.txt'), 'n');

      const r = run(['--list-existing', '--project', 'site-a']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);

      const lines = r.stdout.trim().split('\n');
      const json = JSON.parse(lines.pop()!) as { ok: boolean; files: number };
      expect(json).toEqual({ ok: true, files: 3 });
      expect(lines.sort()).toEqual(['data/site.db', 'env/web.env', 'note.txt']);
    });

    it('на пустом shared/ отдаёт ноль строк и files=0, а не отказ', () => {
      makeProject('site-a');
      const r = run(['--list-existing', '--project', 'site-a']);
      expect(r.status).toBe(0);
      expect(parseJson(r.stdout)).toEqual({ ok: true, files: 0 });
    });

    it('отказывает тем же текстом, что и запись, когда проекта нет', () => {
      const r = run(['--list-existing', '--project', 'site-a']);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/does not exist at .* — deploy it first/);
    });

    it('ничего не пишет: живое дерево после вызова байт в байт прежнее', () => {
      const shared = makeProject('site-a');
      writeFileSync(join(shared, 'note.txt'), 'original');
      run(['--list-existing', '--project', 'site-a']);
      expect(readFileSync(join(shared, 'note.txt'), 'utf8')).toBe('original');
      expect(existsSync(join(shared, 'note.txt.fd-restore-tmp'))).toBe(false);
    });

    // Режим чтения не должен уметь стать вторым входом в путь записи.
    it.each([
      [['--list-existing', '--project', 'site-a', '--from', '/tmp/x'], /takes no --from/],
      [['--list-existing', '--project', 'site-a', '--dry-run'], /separate modes/],
      [['--list-existing'], /usage/],
      [['--list-existing', '--project', '../etc'], /refusing project slug/],
    ])('отвергает %j', (args, message) => {
      const r = run(args as string[]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(message as RegExp);
    });
  });

  /**
   * §3.48: префикс `fd-` стоял литералом прямо в строке присваивания группы —
   * шестой независимый производитель одного правила (`deriveUnixUser` в
   * server/src/pipeline/unix-user.ts, `USER_RE` в fd-create-user, юниты
   * `fd-*` в sudoers). Правило не косметическое: sudoers на клиентских
   * серверах разрешает `systemctl … fd-*` и ничего больше.
   */
  describe('префикс fd- выводится одним местом', () => {
    it('в хелпере ровно одна константа и ни одного инлайнового fd-${PROJECT}', () => {
      const source = readFileSync(HELPER, 'utf8');
      expect(source).toContain('USER_PREFIX="fd-"');
      expect(source).not.toMatch(/fd-\$\{PROJECT\}/);
    });

    it('совпадает с правилом deriveUnixUser для слага, который хелпер вообще принимает', () => {
      // Читаем ИСТОЧНИК правила, а не копию: разъедутся — тест увидит.
      const derive = readFileSync(
        resolve(import.meta.dirname, '..', '..', 'server', 'src', 'pipeline', 'unix-user.ts'),
        'utf8',
      );
      expect(derive).toContain('`fd-${slug}`');
    });
  });

  it('refuses to run as root when the sandbox override is set (documented guard)', () => {
    // Cannot actually run as root in tests; assert the guard exists in code.
    const source = readFileSync(HELPER, 'utf8');
    expect(source).toMatch(
      /FD_RESTORE_SANDBOX is a test-only override and must not be used as root/,
    );
    expect(source).toMatch(/EUID/);
  });
});
