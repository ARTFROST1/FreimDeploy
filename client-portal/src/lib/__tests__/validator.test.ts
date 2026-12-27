import { describe, it, expect } from 'vitest';
import { z } from 'zod/v3';
import { formatZodError } from '../validator';

/**
 * CMS-F28 (живой прогон 2026-08-31): на форме смены пароля клиенту
 * показывалось «`«newPassword»`: Пароль слишком простой — не используйте
 * очевидные слова и последовательности». Русский текст правильный, а перед
 * ним — сырой ключ из кода.
 *
 * Само имя поля в сообщении убирать нельзя: это осознанное решение (см.
 * server/src/lib/validator.ts) — без него «обязательное поле» не говорит,
 * что чинить. Поэтому имя переводится, а не выбрасывается.
 */
const parse = (schema: z.ZodSchema, value: unknown) => {
  const result = schema.safeParse(value);
  if (result.success) throw new Error('ожидалась ошибка валидации');
  return formatZodError(result.error);
};

describe('formatZodError — клиент не видит английских ключей (CMS-F28)', () => {
  it('newPassword подписан по-русски', () => {
    const schema = z.object({ newPassword: z.string().min(12, 'Пароль слишком простой') });
    const message = parse(schema, { newPassword: 'abc' });
    expect(message).toBe('«Новый пароль»: Пароль слишком простой');
    expect(message).not.toContain('newPassword');
  });

  it('остальные клиентские поля тоже переведены', () => {
    const schema = z.object({
      email: z.string().email('неверный адрес'),
      currentPassword: z.string().min(1, 'обязательное поле'),
      totpCode: z.string().min(1, 'обязательное поле'),
    });
    const message = parse(schema, { email: 'нет', currentPassword: '', totpCode: '' });
    expect(message).toContain('«Email»');
    expect(message).toContain('«Текущий пароль»');
    expect(message).toContain('«Код подтверждения»');
    // Ни одного сырого ключа.
    for (const key of ['currentPassword', 'totpCode']) expect(message).not.toContain(key);
  });

  it('имя поля не выбрасывается — без него сообщение бесполезно', () => {
    const schema = z.object({ password: z.string().min(1, 'обязательное поле') });
    expect(parse(schema, { password: '' })).toBe('«Пароль»: обязательное поле');
  });

  it('незнакомое поле остаётся как есть — это loopback-маршруты владельца', () => {
    const schema = z.object({ siteUrl: z.string().url('неверный адрес') });
    expect(parse(schema, { siteUrl: 'нет' })).toBe('«siteUrl»: неверный адрес');
  });

  it('несколько претензий склеиваются, повторы схлопываются', () => {
    const schema = z.object({
      email: z.string().email('неверный адрес'),
      password: z.string().min(1, 'обязательное поле'),
    });
    const message = parse(schema, { email: 'нет', password: '' });
    expect(message).toBe('«Email»: неверный адрес; «Пароль»: обязательное поле');
  });
});

/**
 * Вторая половина CMS-F28, найденная уже ПОСЛЕ первой правки на живом 0.3.2:
 * подпись поля переводилась, а сообщение оставалось английским — форма смены
 * пароля отвечала «Текущий пароль»: Required. Значит мало перевести имя, надо
 * ещё не оставлять zod право подставлять свой текст.
 */
describe('схемы портала задают русские тексты сами (CMS-F28, вторая половина)', () => {
  const read = (rel: string) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require('node:fs') as typeof import('node:fs')).readFileSync(
      new URL(rel, import.meta.url),
      'utf8',
    );
  const auth = read('../../routes/auth.ts');

  it('клиентские поля не оставлены на умолчания zod', () => {
    // `z.string().min(1)` без текста — ровно то, что давало «Required» и
    // «String must contain at least 1 character(s)».
    expect(auth).not.toMatch(/z\.string\(\)\.min\(1\)/);
    expect(auth).not.toMatch(/z\.string\(\)\.email\(\)/);
  });

  it('есть общий помощник с русскими текстами', () => {
    expect(auth).toMatch(/required_error: 'обязательное поле'/);
    expect(auth).toMatch(/\.min\(1, 'обязательное поле'\)/);
  });

  it('им пользуются все клиентские схемы: вход, смена пароля, TOTP', () => {
    expect(auth).toMatch(/currentPassword: requiredText\(/);
    expect(auth).toMatch(/password: requiredText\(/);
    expect(auth).toMatch(/totpCode: requiredText\(/);
    expect(auth).toMatch(/code: requiredText\(/);
  });
});
