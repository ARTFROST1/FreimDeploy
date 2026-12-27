/**
 * SEC-F5 (живой прогон безопасности 2026-09-07). `fd-create-user --grant`
 * обязан снимать world-read с дерева проекта — и делать это независимо от
 * umask вызывающей сессии.
 *
 * Зачем файл существует. ROADMAP §6.4 закрыт с посылкой «свежие установки дают
 * 0750 через `UMask=0027` юнита панели». Посылка верна только на хосте САМОЙ
 * панели. На ДОБАВЛЕННОМ сервере каталоги создаёт SSH-сессия с umask 0022 —
 * дерево выходит 0755, и любой сайт хоста читает исходники соседнего. Ретрофит
 * из `harden-host.sh` туда не доезжает: на добавленном сервере нет CLI
 * `frostdeploy`, а с ним и `frostdeploy update`, который ретрофит зовёт.
 *
 * Живое подтверждение (157, 2026-09-07): пять из шести каталогов проектов были
 * 0755, и `fd-ms3-file` прочитал `ms2-db/current/web/package.json`. Секреты при
 * этом закрыты — env-файлы 0660.
 *
 * Проверяется ПОВЕДЕНИЕ настоящего скрипта, а не формулировка: он запускается
 * против временного дерева под заведомо «плохим» umask 0022. Главный инвариант
 * тот же, что у ретрофита: `o+x` РАБОЧИЙ (Caddy доходит до docroot через `o+X`
 * по предкам), а `o+rX` внутри `releases/<ts>/` — намеренный.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HELPER = path.join(ROOT, 'scripts', 'fd-create-user');

let dir: string;
const mode = (p: string): string => (statSync(p).mode & 0o7777).toString(8);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'fd-grant-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Исполняет ветку `--grant` НАСТОЯЩЕГО скрипта.
 *
 * Целиком его запустить нельзя: первым делом он требует root (и правильно
 * делает — он в sudoers). Поэтому берётся тот же приём, что в
 * `harden-tree-permissions.test.ts`: тело ветки вырезается из файла и
 * исполняется в bash с теми же `set -euo pipefail` и теми же переменными.
 * Проверяется код скрипта, а не его пересказ — правка в скрипте, не
 * продублированная сюда, немедленно роняет тест.
 *
 * `chgrp` подменяется заглушкой в PATH: владелец под обычным пользователем не
 * ставится, а нас интересуют РЕЖИМЫ.
 */
function grantBranch(): string {
  const src = readFileSync(HELPER, 'utf8');
  const start = src.indexOf('  --grant)');
  if (start < 0) throw new Error('ветка --grant не найдена в fd-create-user');
  const end = src.indexOf('\n    ;;', start);
  if (end < 0) throw new Error('конец ветки --grant не найден');
  return src.slice(start + '  --grant)'.length, end);
}

function grant(base: string, shared: string): { status: number | null; stderr: string } {
  const bin = path.join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'chgrp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  /**
   * Шим `chmod`, снимающий ведущий `--`. Скрипт всюду пишет `chmod … -- "$p"`
   * — это верно для Linux, где он и работает; BSD-шный chmod из macOS такого
   * флага не знает, и без шима тест падал бы на машине разработчика при
   * зелёном CI. Режимы применяет НАСТОЯЩИЙ chmod — шим только чинит вызов.
   */
  writeFileSync(
    path.join(bin, 'chmod'),
    '#!/bin/sh\nargs=""\nfor a in "$@"; do [ "$a" = "--" ] || args="$args \\"$a\\""; done\neval exec /bin/chmod $args\n',
    { mode: 0o755 },
  );
  // Ветка ссылается на $2..$4 и на die(); подставляем минимальное окружение.
  const script = [
    'set -euo pipefail',
    'die() { echo "$*" >&2; exit 1; }',
    // resolve_in_tree в настоящем скрипте держит путь внутри разрешённых
    // корней; здесь дерево временное, поэтому путь пропускается как есть —
    // проверяются РЕЖИМЫ, а границы путей закрыты своими тестами. (Своя
    // реализация, а не `realpath -e`: на macOS у него нет флага `-e`, и тест
    // падал бы на машине разработчика, но не в CI.)
    'resolve_in_tree() { printf \'%s\\n\' "$1"; }',
    'validate_user() { :; }',
    'getent() { :; }',
    'id() { echo 1000; }',
    'set -- --grant fd-demo "$BASE" "$SHARED"',
    grantBranch(),
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      BASE: base,
      SHARED: shared,
    },
  });
  return { status: r.status, stderr: r.stderr };
}

describe('fd-create-user --grant — мир не читает дерево проекта (SEC-F5)', () => {
  function tree(): { base: string; shared: string } {
    const base = path.join(dir, 'proj');
    const releases = path.join(base, 'releases', '2026-01-01T00-00-00-abc');
    const shared = path.join(base, 'shared');
    mkdirSync(releases, { recursive: true });
    mkdirSync(shared, { recursive: true });
    // Состояние, которое даёт SSH-сессия с umask 0022 на добавленном сервере.
    for (const p of [base, path.join(base, 'releases'), releases, shared]) {
      spawnSync('chmod', ['0755', p]);
    }
    writeFileSync(path.join(releases, 'server.js'), 'secret-ish source');
    return { base, shared };
  }

  it('снимает o+r с каталога проекта и с releases/', () => {
    const { base, shared } = tree();
    expect(mode(base)).toBe('755'); // до вызова — как создаёт SSH-сессия

    const r = grant(base, shared);
    expect(r.status, r.stderr).toBe(0);

    expect(mode(base)).toBe('751');
    expect(mode(path.join(base, 'releases'))).toBe('751');
  });

  it('но НЕ снимает o+x — им Caddy доходит до docroot', () => {
    const { base, shared } = tree();
    grant(base, shared);
    // 0o001 — бит traverse для «остальных». Снять его значит отдать 403 на
    // каждом статическом сайте хоста до следующего деплоя.
    expect(statSync(base).mode & 0o001).toBe(0o001);
    expect(statSync(path.join(base, 'releases')).mode & 0o001).toBe(0o001);
  });

  it('и НЕ трогает содержимое релиза: там o+rX выдан намеренно', () => {
    const { base, shared } = tree();
    const release = path.join(base, 'releases', '2026-01-01T00-00-00-abc');
    grant(base, shared);
    // Рекурсия здесь была бы дефектом: docroot внутри релиза раздаётся по HTTP.
    expect(mode(release)).toBe('755');
  });

  it('не падает, когда releases/ ещё нет — это первый деплой проекта', () => {
    const base = path.join(dir, 'fresh');
    const shared = path.join(base, 'shared');
    mkdirSync(shared, { recursive: true });
    spawnSync('chmod', ['0755', base]);

    const r = grant(base, shared);

    expect(r.status, r.stderr).toBe(0);
    expect(mode(base)).toBe('751');
  });
});
