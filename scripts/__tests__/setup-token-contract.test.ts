/**
 * F-12: `SETUP_TOKEN` is provisioned and required end to end.
 *
 * `POST /api/settings/setup` создаёт owner и сессию без предыдущей сессии,
 * поэтому локальность сети не может быть его credential: на том же хосте
 * работают tenant-процессы. Этот тест держит всю цепочку вместе — генерацию
 * секрета, операторскую доставку, поле мастера, fail-closed route и атомарное
 * потребление через `setup_completed`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const installSh = read('scripts/dist/install.sh');
const prepareSh = read('scripts/prepare-host.sh');
const cli = read('scripts/dist/frostdeploy');
const setupPage = read('ui/src/pages/setup.tsx');
const settingsRoute = read('server/src/routes/settings.ts');

/** Пишет ли этот скрипт `SETUP_TOKEN=` в файл окружения (а не упоминает в комментарии). */
const writesToken = (script: string): boolean =>
  /^[^#\n]*SETUP_TOKEN=/m.test(script) || /SETUP_TOKEN=\$\{?/.test(script);

/** Умеет ли мастер отправить токен на сервер. */
const wizardSendsToken = (): boolean =>
  /setup\(\{[\s\S]*?setupToken:\s*setupToken\.trim\(\)/.test(setupPage);

describe('F-12: SETUP_TOKEN закрывает bootstrap целиком', () => {
  it('все установочные пути выдают токен, а мастер отправляет его', () => {
    for (const [name, script] of [
      ['scripts/dist/install.sh', installSh],
      ['scripts/prepare-host.sh', prepareSh],
    ] as const) {
      expect(writesToken(script), `${name} не создаёт SETUP_TOKEN`).toBe(true);
    }
    expect(wizardSendsToken()).toBe(true);
    expect(installSh).toContain("sed -n 's/^SETUP_TOKEN=//p'");
  });

  it('CLI update запускает prepare-host, который лечит незавершённые legacy-установки', () => {
    expect(cli).toContain('scripts/prepare-host.sh');
  });
});

describe('F-12: loopback никогда не заменяет credential', () => {
  it('маршрут fail-closed требует токен окружения', () => {
    expect(settingsRoute).toContain("const b = Buffer.from(expectedToken ?? '');");
    expect(settingsRoute).toContain('if (!expectedToken ||');
    expect(settingsRoute).not.toContain('isLoopbackPeer');
  });

  it('токенная ветка сравнивает значения за постоянное время', () => {
    // Мастер отдаёт сессию в ответе: побайтовое сравнение здесь — оракул.
    const branch = settingsRoute.slice(
      settingsRoute.indexOf('const expectedToken = process.env.SETUP_TOKEN;'),
      settingsRoute.indexOf('// 0. Если токен прислан'),
    );
    expect(branch).toContain('timingSafeEqual');
    expect(branch).toContain('a.length !== b.length');
  });

  it('consume marker and owner creation share one transaction', () => {
    const transaction = settingsRoute.slice(
      settingsRoute.indexOf('const owner = db.transaction'),
      settingsRoute.indexOf('// 5.5 Serve the panel'),
    );
    expect(transaction).toContain('if (isSetupCompleted(tx as DbClient)) return null;');
    expect(transaction).toContain('ensureOwnerUser(tx as DbClient');
    expect(transaction).toContain("setSetting(tx as DbClient, 'setup_completed', 'true')");
  });
});
