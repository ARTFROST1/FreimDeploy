import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { panelScratchRoot } from '../backup-restic-env.js';

/**
 * BKP-F13, живой прогон 2026-08-17: каждая учебная проверка восстановления
 * падала с `EACCES: permission denied, mkdtemp
 * '/var/lib/frostdeploy-backup/restore/drill-XXXXXX'`. Восстановление и drill
 * выполняет ПАНЕЛЬ (restic запускает её процесс), а рабочий каталог был указан
 * в каталоге АГЕНТА — 0750 fd-backup:fd-backup. Ни drill, ни гранулярное
 * восстановление не работали ни разу; при этом сама функция бэкапа выглядела
 * здоровой, потому что снимки-то создавались.
 *
 * Родственник BKP-F8 (панель не могла ЧИТАТЬ отчёт агента) — тот же разлад
 * «панель против агента», но на запись, и поэтому проверяется здесь границей,
 * а не счастливым путём.
 */

const AGENT_STATE_DIR = '/var/lib/frostdeploy-backup';
const PANEL_STATE_DIR = '/var/lib/frostdeploy';

afterEach(() => {
  delete process.env.FD_BACKUP_RESTORE_ROOT;
});

describe('panelScratchRoot', () => {
  it('НЕ лежит в каталоге агента — панель туда писать не может', () => {
    expect(panelScratchRoot().startsWith(`${AGENT_STATE_DIR}/`)).toBe(false);
  });

  it('лежит в собственном каталоге панели', () => {
    expect(panelScratchRoot().startsWith(`${PANEL_STATE_DIR}/`)).toBe(true);
  });

  it('это подкаталог, а не сам каталог панели: рядом живёт data.db', () => {
    expect(panelScratchRoot()).not.toBe(PANEL_STATE_DIR);
  });

  it('переопределяется для тестов', () => {
    process.env.FD_BACKUP_RESTORE_ROOT = '/tmp/whatever';
    expect(panelScratchRoot()).toBe('/tmp/whatever');
  });

  /**
   * Структурная страховка: писать в каталог панели разрешает только строка
   * ReadWritePaths в юните. Без неё ProtectSystem=strict вернёт EROFS — тот же
   * механизм, что уже дважды ловил нас (BKP-F7, BKP-F8).
   */
  it('покрыт ReadWritePaths боевого юнита', () => {
    const unit = readFileSync(
      resolve(import.meta.dirname, '../../../..', 'scripts/dist/frostdeploy.service'),
      'utf8',
    );
    const paths = unit
      .split('\n')
      .filter((l) => l.startsWith('ReadWritePaths='))
      .flatMap((l) => l.slice('ReadWritePaths='.length).trim().split(/\s+/))
      .map((p) => p.replace(/^-/, ''));
    const root = panelScratchRoot();
    expect(
      paths.some((p) => root === p || root.startsWith(`${p}/`)),
      `${root} не покрыт ни одним ReadWritePaths — распаковка снимка умрёт с EROFS`,
    ).toBe(true);
  });
});
