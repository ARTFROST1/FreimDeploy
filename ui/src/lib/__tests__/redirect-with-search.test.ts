import { describe, expect, it } from 'vitest';
import { preserveSearch } from '../redirect-target';

/**
 * Сервер зашивает шесть возвратов на `/settings/github?installed=1|error=…`
 * (`server/src/routes/github-app.ts`). Обычный `<Navigate>` теряет query, и
 * владелец, поставивший GitHub App, молча не видит подтверждения (спека
 * 2026-09-06-panel-ia, ловушка 1).
 */
describe('preserveSearch', () => {
  it('переносит query-строку на новый адрес', () => {
    expect(preserveSearch('/settings', '?installed=1')).toBe('/settings?installed=1');
  });
  it('без query — просто адрес', () => {
    expect(preserveSearch('/settings', '')).toBe('/settings');
  });
  it('не дублирует «?», если адрес уже с параметрами', () => {
    expect(preserveSearch('/settings?tab=x', '?error=state')).toBe('/settings?tab=x&error=state');
  });
});
