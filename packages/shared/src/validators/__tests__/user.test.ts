import { describe, it, expect } from 'vitest';
import { usernameSchema, createUserSchema, updateUserSchema } from '../user.js';
import { loginSchema, LOGIN_USERNAME_REQUIRED, DEFAULT_LOGIN_USERNAME } from '../auth.js';

describe('usernameSchema', () => {
  it('accepts a plain lowercase name', () => {
    expect(usernameSchema.parse('ivan')).toBe('ivan');
    expect(usernameSchema.parse('deploy_bot-2')).toBe('deploy_bot-2');
  });

  it('lowercases and trims, so the lockout counter cannot be split by case', () => {
    expect(usernameSchema.parse('  Owner ')).toBe('owner');
    expect(usernameSchema.parse('OWNER')).toBe('owner');
  });

  it('refuses names that do not start with a letter', () => {
    expect(usernameSchema.safeParse('1ivan').success).toBe(false);
    expect(usernameSchema.safeParse('_ivan').success).toBe(false);
  });

  it('refuses too short, too long, and non-latin names', () => {
    expect(usernameSchema.safeParse('ab').success).toBe(false);
    expect(usernameSchema.safeParse(`a${'b'.repeat(32)}`).success).toBe(false);
    expect(usernameSchema.safeParse('иван').success).toBe(false);
    expect(usernameSchema.safeParse('iv an').success).toBe(false);
  });
});

describe('createUserSchema', () => {
  it('requires a known role', () => {
    expect(createUserSchema.safeParse({ username: 'ivan', role: 'operator' }).success).toBe(true);
    expect(createUserSchema.safeParse({ username: 'ivan', role: 'superuser' }).success).toBe(false);
  });

  it('rejects the reserved system audit actor name', () => {
    expect(createUserSchema.safeParse({ username: 'system', role: 'operator' }).success).toBe(
      false,
    );
  });

  it('carries no password field — one-time passwords are generated server-side', () => {
    const parsed = createUserSchema.parse({
      username: 'ivan',
      role: 'admin',
      // Deliberately extra: zod strips unknown keys, so a client that tries to
      // dictate the password gets ignored rather than obeyed.
      password: 'attacker-chosen',
    });
    expect(parsed).not.toHaveProperty('password');
  });
});

describe('updateUserSchema', () => {
  it('refuses an empty patch', () => {
    expect(updateUserSchema.safeParse({}).success).toBe(false);
  });

  it('accepts a single field', () => {
    expect(updateUserSchema.safeParse({ disabled: true }).success).toBe(true);
    expect(updateUserSchema.safeParse({ role: 'operator' }).success).toBe(true);
    expect(updateUserSchema.safeParse({ displayName: null }).success).toBe(true);
  });
});

describe('loginSchema username — обязательное поле (F-25)', () => {
  const err = (input: unknown) => {
    const r = loginSchema.safeParse(input);
    expect(r.success).toBe(false);
    return r.success ? '' : r.error.issues.map((i) => i.message).join('; ');
  };

  it('refuses a login with NO username — пустое поле больше не значит `owner`', () => {
    // До F-25 это же выражение возвращало `undefined`, и роут подставлял
    // владельца: незаполненная форма входила в самый привилегированный аккаунт.
    expect(loginSchema.safeParse({ password: 'correct horse battery staple' }).success).toBe(false);
  });

  it('the empty, whitespace and missing cases give the SAME message', () => {
    const missing = err({ password: 'x' });
    expect(err({ password: 'x', username: '' })).toBe(missing);
    expect(err({ password: 'x', username: '   ' })).toBe(missing);
    expect(missing).toBe(LOGIN_USERNAME_REQUIRED);
  });

  it('the message names `owner` — миграционный след, а не разглашение', () => {
    // Константа публичная: она напечатана в справке `frostdeploy reset-password`
    // и в доках. Сообщение статично и приходит ДО поиска аккаунта, поэтому оно
    // не отвечает на вопрос «а такой пользователь есть?».
    expect(LOGIN_USERNAME_REQUIRED).toContain(DEFAULT_LOGIN_USERNAME);
  });

  it('lowercases and trims the submitted name', () => {
    expect(loginSchema.parse({ password: 'x', username: ' Ivan ' }).username).toBe('ivan');
  });

  it('does NOT shape-validate the name — an unknown account must fail like a wrong password', () => {
    // A 400 on a malformed name would answer "does this account exist?" before
    // the password is ever checked. Обязательность — про ПУСТОТУ и только.
    expect(loginSchema.safeParse({ password: 'x', username: '!!!' }).success).toBe(true);
    expect(loginSchema.safeParse({ password: 'x', username: 'nosuchuser' }).success).toBe(true);
  });
});
