import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * BKP-F7 (живой прогон 2026-08-16): провижининг бэкап-агента падал на
 * `mktemp: /etc/frostdeploy/backup/platform.env.XXXXXX: Read-only file
 * system`. Причина — `ProtectSystem=strict` делает /etc read-only ВНУТРИ
 * mount namespace сервиса, а `sudo` из namespace не выходит: валидирующий
 * root-хелпер там такой же пленник, как и сама панель. Ровно этот урок уже
 * был выучен для `/etc/systemd/system` (см. комментарий в юните) — и повторён
 * заново, когда появилась подсистема бэкапов.
 *
 * Юнит-файл ничем не покрывался: тесты гоняют хелперы напрямую, без systemd,
 * поэтому поймать это мог только живой прогон. Отсюда структурная проверка:
 * каждый путь, в который пишет sudo'шный хелпер, обязан быть в
 * ReadWritePaths — иначе фича работает в тестах и мертва на хосте.
 */

const ROOT = resolve(import.meta.dirname, '..', '..');

/**
 * Только тарбольный юнит: именно он едет в релиз и стоит на живых хостах.
 * Второго больше нет — `scripts/frostdeploy.service` (юнит установки из
 * исходников) удалён вместе со своим единственным потребителем
 * `scripts/install.sh`, мёртвым остатком v1 (ROADMAP §6.15).
 */
const UNITS = ['scripts/dist/frostdeploy.service'] as const;

function readWritePaths(unitPath: string): string[] {
  return (
    readFileSync(resolve(ROOT, unitPath), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('ReadWritePaths='))
      .flatMap((line) => line.slice('ReadWritePaths='.length).trim().split(/\s+/))
      // '-' — «не падать, если пути нет»; для сравнения он не важен.
      .map((p) => p.replace(/^-/, ''))
  );
}

describe.each(UNITS)('%s — песочница сервиса', (unit) => {
  const paths = readWritePaths(unit);

  it('остаётся под ProtectSystem=strict (иначе весь этот тест бессмыслен)', () => {
    expect(readFileSync(resolve(ROOT, unit), 'utf8')).toMatch(/^ProtectSystem=strict$/m);
  });

  /**
   * Каждый каталог, куда пишет sudo'шный хелпер, вызываемый ИЗ панели.
   * Добавляешь новый такой хелпер — добавь и путь сюда, и в юниты.
   */
  it.each([
    // fd-backup-config: учётки бэкап-агента (BKP-F7).
    '/etc/frostdeploy/backup',
    // fd-install-unit: root-owned snapshots of service EnvironmentFile.
    '/etc/frostdeploy/service-env',
    // fd-backup-config: права каталога состояния агента, чтобы панель могла
    // прочитать last-<instance>.json (BKP-F8). Смена группы — запись в инод.
    '/var/lib/frostdeploy-backup',
    // fd-restore-apply: staged-дерево для восстановления. Панель кладёт его в
    // ~frostdeploy/.fd-restore, а по passwd дом этого юзера — каталог
    // установки; хелпер принимает `--from` только оттуда (BKP-F15).
    '/opt/frostdeploy/.fd-restore',
    // fd-install-unit: юниты проектов (тот же урок, выученный раньше).
    '/etc/systemd/system',
  ])('разрешает запись в %s', (needed) => {
    expect(
      paths,
      `${needed} не в ReadWritePaths ${unit}: sudo не выходит из mount namespace, ` +
        'и запись root-хелпера умрёт с EROFS на живом хосте',
    ).toContain(needed);
  });

  it('не открывает /etc целиком — расширение должно быть точечным', () => {
    expect(paths).not.toContain('/etc');
    expect(paths).not.toContain('/etc/frostdeploy');
  });

  /**
   * Каталог установки — не просто «ещё один путь»: там лежат релизы и .env.
   * Право переписывать собственный код панель получать не должна, поэтому под
   * staging восстановления открыт ровно подкаталог (BKP-F15).
   */
  it('не открывает каталог установки целиком', () => {
    expect(paths).not.toContain('/opt/frostdeploy');
    expect(paths).not.toContain('/opt');
  });
});
