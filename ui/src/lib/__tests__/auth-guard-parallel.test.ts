import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Замок на параллельность двух проверок на входе. До волны `AuthGuard`
 * ждал ответа `/api/settings/setup-status` и только потом спрашивал
 * `/api/auth/check` — два последовательных round trip перед первым
 * осмысленным кадром, на мобильной сети сотни миллисекунд впустую.
 *
 * Проверяем структуру, а не тайминг: Promise.all в исходнике — и есть
 * утверждение «запросы стартуют вместе».
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const GUARD = readFileSync(resolve(REPO, 'ui/src/components/auth-guard.tsx'), 'utf8');

describe('AuthGuard', () => {
  it('обе проверки стартуют вместе', () => {
    expect(GUARD).toMatch(/Promise\.all(Settled)?\(/);
  });

  it('приоритет ветвления сохранён: setup важнее unauthenticated', () => {
    const setupIdx = GUARD.indexOf("setState('needs-setup')");
    const unauthIdx = GUARD.lastIndexOf("setState('unauthenticated')");
    expect(setupIdx).toBeGreaterThan(-1);
    expect(setupIdx).toBeLessThan(unauthIdx);
  });

  it('проверка setup-status независима от результата auth/check', () => {
    /**
     * При реджекте auth/check ветка needs-setup (проверка setup-status)
     * всё равно должна сработать, если установка не завершена. Иначе
     * владелец при первом запуске заперт снаружи.
     *
     * Замок требует, чтобы первый setState('needs-setup') шёл ДО первого
     * использования authSettled (.status или .value) — иначе needs-setup
     * обусловлена результатом auth/check.
     */
    const needsSetupFirstIdx = GUARD.indexOf("setState('needs-setup')");
    const authStatusIdx = GUARD.indexOf('authSettled.status');
    const authValueIdx = GUARD.indexOf('authSettled.value');
    const authUseIdx = Math.min(
      authStatusIdx > -1 ? authStatusIdx : Infinity,
      authValueIdx > -1 ? authValueIdx : Infinity,
    );
    expect(needsSetupFirstIdx).toBeGreaterThan(-1);
    expect(authUseIdx).toBeLessThan(Infinity);
    expect(needsSetupFirstIdx).toBeLessThan(authUseIdx);
  });
});
