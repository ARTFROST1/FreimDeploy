/**
 * Метка применённой базовой линии (ROADMAP §6.19, SEC-F6).
 *
 * Зачем она есть. Хост панели переутверждает линию на каждом `frostdeploy
 * update`; добавленный сервер получает её РОВНО ОДИН РАЗ, на онбординге. После
 * этого расхождение накапливается молча — живьём (157, 07.09.2026) это дало
 * каталоги проектов 0755 у всех, кто создан после онбординга.
 *
 * Чинить это «автоматически из панели» нельзя: её sudoers — семь грантов на
 * конкретные хелперы плюс маска `systemctl … fd-*`, и права писать файлы
 * root'ом там нет НАМЕРЕННО (проверено на живом хосте: `touch` в
 * /usr/local/lib/frostdeploy → Permission denied). Выдать его значит превратить
 * захват панели в root на всём парке. Поэтому линию применяет человек, а
 * панель обязана лишь ЗАМЕТИТЬ отставание — для чего ей нужен читаемый маркер.
 *
 * Тест исполняет НАСТОЯЩУЮ функцию из скрипта против временного дерева.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const harden = readFileSync(path.join(ROOT, 'scripts', 'harden-host.sh'), 'utf8');

/** Вырезает тело именованной bash-функции из harden-host.sh. */
function fn(name: string): string {
  const start = harden.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`функция ${name} не найдена`);
  const end = harden.indexOf('\n}', start);
  return harden.slice(start, end + 2);
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'fd-stamp-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(withVersion: string | null): { code: number | null; stamp: string; mode: string } {
  const scriptDir = path.join(dir, 'release', 'scripts');
  mkdirSync(scriptDir, { recursive: true });
  if (withVersion !== null) {
    writeFileSync(path.join(dir, 'release', 'VERSION'), `${withVersion}\n`);
  }
  const etc = path.join(dir, 'etc', 'frostdeploy');
  const body = [
    'set -euo pipefail',
    'log_ok() { echo "OK: $*"; }',
    `SCRIPT_DIR='${scriptDir}'`,
    // Тот же код, но каталог метки переносим во временное дерево: сам
    // `/etc/frostdeploy` в тесте трогать нельзя.
    fn('write_baseline_stamp').replace(/\/etc\/frostdeploy/g, path.join(dir, 'etc', 'frostdeploy')),
    'write_baseline_stamp',
  ].join('\n');
  const r = spawnSync('bash', ['-c', body], { encoding: 'utf8' });
  const file = path.join(etc, 'baseline');
  return {
    code: r.status,
    stamp: r.status === 0 ? readFileSync(file, 'utf8') : r.stderr,
    mode: r.status === 0 ? (statSync(file).mode & 0o777).toString(8) : '',
  };
}

describe('harden-host.sh — метка базовой линии', () => {
  it('пишет версию релиза и время применения', () => {
    const { code, stamp } = run('0.22.0');
    expect(code, stamp).toBe(0);
    expect(stamp).toContain('version=0.22.0');
    expect(stamp).toMatch(/applied_at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
  });

  it('на пути онбординга версии может не быть — пишет unknown, но пишет', () => {
    // bootstrap-server.sh кладёт скрипт во временный каталог без VERSION.
    // Молчать здесь нельзя: дата сама по себе уже сигнал о расхождении.
    const { code, stamp } = run(null);
    expect(code, stamp).toBe(0);
    expect(stamp).toContain('version=unknown');
    expect(stamp).toMatch(/applied_at=/);
  });

  it('метка читаема панелью — она ходит под непривилегированным пользователем', () => {
    // 0600 сделал бы файл бесполезным: панель не root на клиентском сервере.
    expect(run('0.22.0').mode).toBe('644');
  });
});
