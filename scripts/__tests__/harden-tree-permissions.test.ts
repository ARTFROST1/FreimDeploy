// Ретрофит прав дерева проектов на СТАРЫХ хостах (ROADMAP §6.4, секция 8a-bis
// в scripts/harden-host.sh).
//
// Зачем файл существует. На свежих установках `<base>/<проект>` и
// `<проект>/releases` создаются 0750 — юнит панели несёт `UMask=0027`. Хосты,
// поднятые ДО него, живут с 755: любая локальная учётка того же сервера
// перечисляет и читает чужой код. Панель этого не чинит — она СОЗДАЁТ
// каталоги, а не переписывает существующие, поэтому ретрофит может сделать
// только harden-host.sh, который зовётся на каждом `frostdeploy update`.
//
// Поправка 2026-09-07 (SEC-F5): «свежие установки дают 0750» верно только на
// хосте САМОЙ панели — `UMask=0027` правит её собственные процессы. На
// ДОБАВЛЕННОМ сервере каталоги создаёт SSH-сессия с umask 0022, и дерево
// выходит 0755; `frostdeploy update` там не запускается вовсе, поэтому этот
// ретрофит туда не приходит. Второй замок, независимый от umask, —
// `create-user-grant-modes.test.ts`.
//
// Ошибка тут стоит доступа к сайтам, поэтому проверяется поведение, а не
// формулировка: функции вырезаются из настоящего скрипта и исполняются в bash
// против временного дерева. Главный инвариант — `o+x` на этих каталогах
// РАБОЧИЙ: Caddy ходит в docroot не по группе, а `o+X` по предкам плюс `o+rX`
// на каталоге вывода (deploy-pipeline.ts, grantWebServerAccess). Снять его
// значит отдать 403 на каждом статическом сайте хоста.
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const harden = readFileSync(path.join(ROOT, 'scripts', 'harden-host.sh'), 'utf8');

/** Вырезает тело именованной bash-функции из harden-host.sh. */
function fn(name: string): string {
  const m = harden.match(new RegExp(`\\n${name}\\(\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`));
  if (!m) throw new Error(`${name}() не найдена в harden-host.sh`);
  return `${name}() {\n${m[1]}\n}`;
}

/**
 * Скрипт — линуксовый (`stat -c '%a'` есть только у GNU coreutils), а тесты
 * гоняются и на macOS. Чтобы поведенческая проверка работала везде, на
 * BSD-хосте в PATH подкладывается тонкая обёртка над системным `stat`. На
 * Linux (CI, целевые хосты) используется настоящий stat, без обёрток.
 */
const statShimDir: string | null = (() => {
  if (spawnSync('stat', ['-c', '%a', ROOT], { encoding: 'utf8' }).status === 0) return null;
  const dir = mkdtempSync(path.join(tmpdir(), 'fd-statshim-'));
  const shim = path.join(dir, 'stat');
  writeFileSync(
    shim,
    [
      '#!/bin/bash',
      '# GNU `stat -c %a` поверх BSD stat — только для этого теста.',
      'if [[ "$1" == "-c" && "$2" == "%a" ]]; then',
      `  m="$(/usr/bin/stat -f '%OMp%OLp' -- "$3")"`,
      '  printf \'%s\\n\' "${m#0}"',
      '  exit 0',
      'fi',
      'exec /usr/bin/stat "$@"',
    ].join('\n'),
  );
  chmodSync(shim, 0o755);
  return dir;
})();

/** Держится ли на этой ФС setgid — на macOS ядро его молча снимает. */
const setgidSticks = (() => {
  const probe = mkdtempSync(path.join(tmpdir(), 'fd-setgid-'));
  try {
    chmodSync(probe, 0o2755);
    return (statSync(probe).mode & 0o2000) !== 0;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

/**
 * Гоняет НАСТОЯЩИЙ ретрофит (вместе с настоящим `do_run`, потому что именно он
 * знает про --dry-run) против подсунутого дерева.
 */
function runRetrofit(base: string, opts: { dryRun?: boolean } = {}): string {
  const script = [
    'set -euo pipefail',
    'log_ok()   { echo "OK: $*"; }',
    'log_skip() { echo "SKIP: $*"; }',
    'log_plan() { echo "PLAN: $*"; }',
    'log_warn() { echo "WARN: $*"; }',
    `DRY_RUN=${opts.dryRun ? 'true' : 'false'}`,
    fn('do_run'),
    fn('drop_world_read'),
    fn('retrofit_project_tree'),
    `retrofit_project_tree ${JSON.stringify(base)}`,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: statShimDir
      ? { ...process.env, PATH: `${statShimDir}:${process.env.PATH ?? ''}` }
      : { ...process.env },
  });
  if (r.status !== 0) throw new Error(`ретрофит упал (${r.status}):\n${r.stdout}${r.stderr}`);
  return `${r.stdout}${r.stderr}`;
}

const mode = (p: string): string => (statSync(p).mode & 0o7777).toString(8).padStart(4, '0');

let box: string;
let base: string;

beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), 'fd-harden-tree-'));
  base = path.join(box, 'srv', 'frostdeploy');
  mkdirSync(base, { recursive: true });
});

afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

/** Дерево проекта в том виде, в каком оно осталось на до-UMask-хосте. */
function legacyProject(name: string): { proj: string; releases: string; docroot: string } {
  const proj = path.join(base, name);
  const releases = path.join(proj, 'releases');
  const docroot = path.join(releases, '2026-01-01T00-00-00-abc1234', 'public');
  mkdirSync(docroot, { recursive: true });
  writeFileSync(path.join(docroot, 'index.html'), '<h1>ok</h1>');
  mkdirSync(path.join(proj, 'shared'), { recursive: true });
  for (const d of [proj, releases, path.dirname(docroot), docroot, path.join(proj, 'shared')]) {
    chmodSync(d, 0o755);
  }
  chmodSync(path.join(docroot, 'index.html'), 0o644);
  return { proj, releases, docroot };
}

describe('harden-host.sh 8a-bis — ретрофит 755 на старых хостах (§6.4)', () => {
  it('снимает world-read с каталога проекта и с releases/', () => {
    const { proj, releases } = legacyProject('shop');
    runRetrofit(base);
    // 0751, а не 0750: o+x остаётся, иначе Caddy не дойдёт до docroot.
    expect(mode(proj)).toBe('0751');
    expect(mode(releases)).toBe('0751');
  });

  // Тот самый способ потерять доступ ко всем сайтам хоста разом.
  it('НЕ снимает o+x — иначе каждый статический сайт отвечает 403', () => {
    const { proj, releases } = legacyProject('shop');
    runRetrofit(base);
    expect(statSync(proj).mode & 0o001).toBe(0o001);
    expect(statSync(releases).mode & 0o001).toBe(0o001);
  });

  // Внутри releases/<ts>/ лежит docroot, которому `o+rX` выдан НАМЕРЕННО:
  // эти байты и так раздаются по HTTP. Рекурсивный chmod снёс бы его вместе
  // с утечкой — поэтому глубже двух уровней ретрофит не ходит.
  it('не трогает ничего глубже releases/ — docroot сохраняет o+rX', () => {
    const { docroot } = legacyProject('shop');
    runRetrofit(base);
    expect(mode(docroot)).toBe('0755');
    expect(mode(path.join(docroot, 'index.html'))).toBe('0644');
  });

  it('идемпотентен: повторный прогон ничего не меняет и говорит «уже»', () => {
    const { proj } = legacyProject('shop');
    runRetrofit(base);
    const out = runRetrofit(base);
    expect(mode(proj)).toBe('0751');
    expect(out).toMatch(/SKIP:/);
    expect(out).not.toMatch(/OK:/);
  });

  it('свежая установка (0750) остаётся 0750', () => {
    const { proj, releases } = legacyProject('shop');
    chmodSync(proj, 0o750);
    chmodSync(releases, 0o750);
    runRetrofit(base);
    expect(mode(proj)).toBe('0750');
    expect(mode(releases)).toBe('0750');
  });

  // `chmod o-rw` — символьный режим, он по построению не трогает остальные
  // биты. Проверка на живой ФС: числовой `chmod 750` снёс бы setgid молча.
  it.skipIf(!setgidSticks)('setgid и прочие спецбиты переживают ретрофит', () => {
    const { proj } = legacyProject('shop');
    chmodSync(proj, 0o2755);
    runRetrofit(base);
    expect(mode(proj)).toBe('2751');
  });

  it('--dry-run ничего не меняет на диске', () => {
    const { proj, releases } = legacyProject('shop');
    const out = runRetrofit(base, { dryRun: true });
    expect(mode(proj)).toBe('0755');
    expect(mode(releases)).toBe('0755');
    expect(out).toMatch(/PLAN:/);
  });

  it('несколько проектов обрабатываются все, а не первый попавшийся', () => {
    const a = legacyProject('shop');
    const b = legacyProject('blog');
    runRetrofit(base);
    expect(mode(a.proj)).toBe('0751');
    expect(mode(b.proj)).toBe('0751');
    expect(mode(a.releases)).toBe('0751');
    expect(mode(b.releases)).toBe('0751');
  });

  it('проект без releases/ не роняет прогон', () => {
    const proj = path.join(base, 'bare');
    mkdirSync(proj, { recursive: true });
    chmodSync(proj, 0o755);
    runRetrofit(base);
    expect(mode(proj)).toBe('0751');
  });

  it('отсутствующий корень проектов — не ошибка', () => {
    const out = runRetrofit(path.join(box, 'nope'));
    expect(out).toMatch(/SKIP:/);
  });
});
