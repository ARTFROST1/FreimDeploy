/**
 * PLT-F16: раскрытие секретов восстановления.
 *
 * Живой прогон 2026-09-03 упёрся в то, что владелец не может назвать ни
 * пароль-фразу бэкапа, ни `ENCRYPTION_KEY`: продукт требует держать их в
 * менеджере паролей, а способа узнать задним числом не давал. Через это
 * структурно непроходим PLT-13.
 *
 * Здесь проверяется контракт третьего (и последнего) осознанного раскрытия в
 * продукте — порядок в `docs/operations.md`: явный запрос, подтверждение
 * паролем, запись в журнал.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const route = read('server/src/routes/backups.ts');
const audit = read('server/src/services/audit-service.ts');
const uiApi = read('ui/src/api/backups.ts');
const uiPage = read('ui/src/pages/backups.tsx');
const permissions = read('ui/src/lib/permissions.ts');
const operationsGuide = read('docs/operations.md');

describe('контракт раскрытия', () => {
  it('раскрытие требует подтверждения паролем', () => {
    const i = route.indexOf("app.post(\n    '/config/reveal'");
    expect(i, 'роут раскрытия пропал').toBeGreaterThan(-1);
    const body = route.slice(i, i + 2500);
    expect(body).toContain('await reauth(c, password)');
    expect(body).toContain('401');
  });

  it('раскрытие требует manage_settings, а не более широкого manage_servers', () => {
    const i = route.indexOf("'/config/reveal'");
    const body = route.slice(i, i + 400);
    // Остальной конфиг бэкапов правится под manage_servers; здесь строже,
    // потому что этими значениями расшифровывается всё остальное.
    expect(body).toContain("requirePermission('manage_settings')");
  });

  it('показ оставляет след в журнале, но НЕ пишет туда значения', () => {
    const i = route.indexOf("'/config/reveal'");
    const body = route.slice(i, i + 2500);
    expect(body).toContain('AUDIT_EVENTS.recoverySecretsRevealed');
    expect(body).toMatch(/details:\s*\{\s*\}/);
    // Ни одно из двух значений не должно попасть в details.
    expect(body).not.toMatch(/details:[\s\S]{0,200}passphrase/);
  });

  it('ответ не кэшируется', () => {
    const i = route.indexOf("'/config/reveal'");
    expect(route.slice(i, i + 2500)).toContain("c.header('Cache-Control', 'no-store')");
  });

  it('событие заведено в каталоге аудита', () => {
    expect(audit).toContain("recoverySecretsRevealed: 'recovery_secrets.revealed'");
  });
});

describe('связанные файлы не разъехались', () => {
  it('интерфейс знает название события — иначе в журнале будет сырая дот-нотация', () => {
    expect(permissions).toContain("'recovery_secrets.revealed':");
  });

  it('событие помечено тревожным наравне с показом env-секрета', () => {
    expect(permissions).toContain("event === 'recovery_secrets.revealed'");
  });

  it('the operations guide describes reauthentication and audit', () => {
    expect(operationsGuide).toContain('confirm your current password');
    expect(operationsGuide).toContain('recovery_secrets.revealed');
  });

  it('раскрытое значение не попадает в форму, которая уходит на сохранение', () => {
    // Правило из docs/map/security.md: просмотр старого секрета не должен уметь
    // тихо переписать его при следующем сохранении. Диалог держит значения в
    // своём состоянии; в форме хранилища `passphrase` по-прежнему живёт под
    // маской и правится отдельно.
    expect(uiApi).toContain('revealBackupSecrets');
    const dialog = uiPage.slice(
      uiPage.indexOf('function RevealSecretsDialog'),
      uiPage.indexOf('function SecretsChecklistCard'),
    );
    expect(dialog).toContain('setShown');
    expect(dialog).not.toContain('setForm');
  });
});
