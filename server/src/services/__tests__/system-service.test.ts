import { describe, it, expect } from 'vitest';
import { SERVICE_NAME_PATTERN } from '../system-service.js';

/**
 * `SERVICE_NAME_PATTERN` — ФОРМА имени юнита, первый из двух замков вкладки
 * логов (§3.50). Второй — БД (`locateServiceUnit` в `service-service.ts`), и
 * он же отвечает на вопрос, НА КАКОМ хосте читать; до 2026-09-03 этого вопроса
 * никто не задавал, и `getServiceLogs` читал журнал локально — то есть журнал
 * ПАНЕЛИ вместо журнала проекта.
 *
 * Историческая часть: units are named fd-<project>, но валидатор знал только
 * V1-форму frostdeploy-<project>, и вкладка «Логи» каждого V2-проекта
 * отвергалась до journalctl, показывая голое «failed to load logs».
 */
describe('SERVICE_NAME_PATTERN — форма имени юнита', () => {
  it('accepts the fd-* units the pipeline actually installs', () => {
    expect(SERVICE_NAME_PATTERN.test('fd-astro-starter')).toBe(true);
  });

  it('still accepts the legacy frostdeploy-* name', () => {
    expect(SERVICE_NAME_PATTERN.test('frostdeploy-old-site')).toBe(true);
  });

  it('rejects a name carrying shell metacharacters', () => {
    expect(SERVICE_NAME_PATTERN.test('fd-x; rm -rf /')).toBe(false);
    expect(SERVICE_NAME_PATTERN.test('fd-x$(whoami)')).toBe(false);
  });

  it('rejects a name with no known prefix', () => {
    expect(SERVICE_NAME_PATTERN.test('sshd')).toBe(false);
  });

  /**
   * Замок задачи П4 (ревью M9), сохранённый дословно: маршрут открыт праву
   * `view`, которое есть у оператора, поэтому важно, ЧТО он способен
   * прочитать. Два юнита на хосте панели, чьи журналы что-то утекают, эта
   * форма исключает СТРУКТУРНО: сама панель зовётся `frostdeploy` — без
   * `-<суффикса>`, — а агент бэкапов шаблонный (`fd-backup@platform`), и `@`
   * не входит в класс символов.
   */
  it("cannot reach the panel's OWN journal, nor the backup agent's", () => {
    for (const unit of ['frostdeploy', 'fd-backup@platform', 'frostdeploy.service', 'fd-backup@']) {
      expect(SERVICE_NAME_PATTERN.test(unit), `${unit} must be rejected`).toBe(false);
    }
  });
});
