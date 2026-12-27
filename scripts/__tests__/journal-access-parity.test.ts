/**
 * Доступ к журналу у панельной учётки — на КАЖДОМ сервере парка (MS-F9).
 *
 * Панель читает логи проекта и сервиса командой `journalctl -u fd-<...>` под
 * своим непривилегированным пользователем. Без членства в `systemd-journal`
 * он видит только собственные сообщения, и вкладка «Логи» отвечает «Журнал
 * юнита недоступен».
 *
 * Урок был выучен один раз — для хоста панели (`prepare-host.sh`, блок
 * «Journal read access») — и не доехал до ДОБАВЛЯЕМОГО сервера
 * (`bootstrap-server.sh`). Логи любого проекта на втором сервере были
 * недоступны с самого появления многосерверного режима. Замер на стенде
 * 2026-09-05:
 *
 *   148 (панель):  groups=frostdeploy,systemd-journal,caddy   → журнал читается
 *   157 (добавлен): groups=frostdeploy,caddy                  → «insufficient permissions»
 *
 * Тест держит ПАРИТЕТ двух путей, а не наличие строки в одном из них: именно
 * расхождение и было дефектом, и именно оно вернётся, если следующую правку
 * внесут в один файл.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/** Оба пути, которыми панельная учётка появляется на хосте. */
const HOST_SETUP_SCRIPTS = [
  ['scripts/prepare-host.sh', 'хост панели'],
  ['scripts/bootstrap-server.sh', 'добавляемый сервер'],
] as const;

describe('панельная учётка читает журнал на любом сервере парка (MS-F9)', () => {
  it.each(HOST_SETUP_SCRIPTS)('%s (%s) добавляет её в systemd-journal', (path) => {
    const script = read(path);
    expect(script).toMatch(/usermod\s+-aG\s+systemd-journal\s+"\$FD_USER"/);
  });

  /**
   * Грант обязан быть УСЛОВНЫМ: на хосте без systemd-journal (нестандартная
   * сборка, контейнер) безусловный `usermod` завалил бы установку целиком —
   * ради вкладки логов.
   */
  it.each(HOST_SETUP_SCRIPTS)('%s не падает там, где такой группы нет', (path) => {
    const script = read(path);
    const guarded =
      /if\s+getent\s+group\s+systemd-journal\s+>\/dev\/null\s+2>&1;\s*then\s*\n\s*usermod\s+-aG\s+systemd-journal\s+"\$FD_USER"\s*\n\s*fi/;
    expect(script).toMatch(guarded);
  });
});
