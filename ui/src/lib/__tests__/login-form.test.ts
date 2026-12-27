import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import {
  canSubmitLogin,
  isUsernameMissing,
  usernameHint,
  LOGIN_USERNAME_HINT,
} from '../login-form';

const SRC = resolve(import.meta.dirname, '../..');

const filled = {
  username: 'owner',
  password: 'correct horse battery staple',
  isLoading: false,
  needsTotp: false,
  secondFactor: '',
};

describe('canSubmitLogin — имя обязательно (F-25)', () => {
  it('заполненная форма отправляется', () => {
    expect(canSubmitLogin(filled)).toBe(true);
  });

  it('пустое имя блокирует кнопку — даже с верным паролем', () => {
    // Это и есть отличие от старого поведения: раньше пустое поле уезжало на
    // сервер и означало `owner`.
    expect(canSubmitLogin({ ...filled, username: '' })).toBe(false);
    expect(canSubmitLogin({ ...filled, username: '   ' })).toBe(false);
  });

  it('пустой пароль по-прежнему блокирует кнопку', () => {
    expect(canSubmitLogin({ ...filled, password: '' })).toBe(false);
  });

  it('во время запроса кнопка заблокирована', () => {
    expect(canSubmitLogin({ ...filled, isLoading: true })).toBe(false);
  });

  it('на шаге второго фактора нужен код', () => {
    expect(canSubmitLogin({ ...filled, needsTotp: true, secondFactor: '' })).toBe(false);
    expect(canSubmitLogin({ ...filled, needsTotp: true, secondFactor: '123456' })).toBe(true);
  });
});

describe('usernameHint — миграционный след', () => {
  it('подсказка показывается ровно когда поле пустое', () => {
    expect(usernameHint('')).toBe(LOGIN_USERNAME_HINT);
    expect(usernameHint('   ')).toBe(LOGIN_USERNAME_HINT);
    expect(usernameHint('owner')).toBeNull();
    expect(usernameHint('ivan')).toBeNull();
  });

  it('подсказка называет аккаунт владельца — иначе человеку нечего набрать', () => {
    // `owner` публичен: он напечатан в справке `frostdeploy reset-password` и в
    // доках. Текст статичен и не зависит от того, что введено, поэтому он не
    // отвечает на вопрос «а такой аккаунт есть?» — на него отвечает единое
    // «Неверное имя пользователя или пароль» (инвариант 13 docs/map/security.md).
    expect(LOGIN_USERNAME_HINT).toContain('owner');
    expect(usernameHint('')).toBe(usernameHint('  '));
  });

  it('isUsernameMissing считает пробелы пустотой', () => {
    expect(isUsernameMissing('  ')).toBe(true);
    expect(isUsernameMissing(' o ')).toBe(false);
  });
});

/**
 * Drift-guard (jsdom в проекте `ui` не поднимается, инвариант 5 карты
 * docs/map/ui.md — форму читаем как ТЕКСТ): форма входа обязана считать
 * «можно отправлять» этим хелпером, а не своим условием, и не должна вернуть
 * посылку «пусто = owner».
 */
describe('F-25: форма входа требует имя пользователя', () => {
  const src = readFileSync(resolve(SRC, 'pages/login.tsx'), 'utf8');

  it('кнопка и submit ходят через общий хелпер', () => {
    expect(src).toContain("from '@/lib/login-form'");
    // Дважды: гард в handleSubmit и disabled у кнопки — оба должны быть им.
    expect(src.match(/canSubmitLogin\(/g) ?? []).toHaveLength(2);
  });

  it('поле обязательное и работает с менеджером паролей', () => {
    expect(src).toContain('autoComplete="username"');
    expect(src).toContain('required');
    expect(src).toContain('name="username"');
  });

  it('подсказка про `owner` рисуется под полем', () => {
    expect(src).toContain('usernameHint(username)');
  });

  it('пусто больше НЕ подставляется владельцем на клиенте', () => {
    // Предзаполнение `owner` остаётся (одна ссылка на константу — useState),
    // но никакого «если пусто, отправим owner» быть не должно.
    expect(src.match(/DEFAULT_LOGIN_USERNAME/g) ?? []).toHaveLength(2);
    expect(src).toContain('useState(DEFAULT_LOGIN_USERNAME)');
    expect(src).not.toMatch(/username\s*\|\|\s*DEFAULT_LOGIN_USERNAME/);
  });
});
