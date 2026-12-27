import { describe, it, expect } from 'vitest';
import { onboardingRedirect, originMatchesPanel } from '../github-onboarding';

describe('onboardingRedirect', () => {
  const owner = { canManage: true };
  it('pending + владелец + главная → онбординг', () =>
    expect(onboardingRedirect({ onboarding: 'pending', ...owner, pathname: '/' })).toBe(
      '/welcome/github',
    ));
  it('pending + владелец + новый проект → онбординг', () =>
    expect(onboardingRedirect({ onboarding: 'pending', ...owner, pathname: '/projects/new' })).toBe(
      '/welcome/github',
    ));
  it('pending, но настройки/серверы — не трогаем (DNS чинить надо где-то)', () =>
    expect(
      onboardingRedirect({ onboarding: 'pending', ...owner, pathname: '/settings' }),
    ).toBeNull());
  it('оператор без manage_settings — никогда', () =>
    expect(
      onboardingRedirect({ onboarding: 'pending', canManage: false, pathname: '/' }),
    ).toBeNull());
  it('dismissed и done — никогда; статус ещё не загружен — никогда (без мерцания)', () => {
    expect(onboardingRedirect({ onboarding: 'dismissed', ...owner, pathname: '/' })).toBeNull();
    expect(onboardingRedirect({ onboarding: 'done', ...owner, pathname: '/' })).toBeNull();
    expect(onboardingRedirect({ onboarding: undefined, ...owner, pathname: '/' })).toBeNull();
  });
});
describe('originMatchesPanel', () => {
  it('совпадение по origin, схема https, хвосты/регистр не мешают', () => {
    expect(originMatchesPanel('https://panel.example.com', 'https://panel.example.com')).toBe(true);
    expect(originMatchesPanel('https://panel.example.com/', 'https://PANEL.example.com')).toBe(
      true,
    );
  });
  it('туннель/IP/нет домена — не панель', () => {
    expect(originMatchesPanel('https://panel.example.com', 'http://127.0.0.1:9000')).toBe(false);
    expect(originMatchesPanel(null, 'https://panel.example.com')).toBe(false);
  });
});
