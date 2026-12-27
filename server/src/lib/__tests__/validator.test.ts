import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod/v3';
import { zValidator, formatZodError } from '../validator.js';

/**
 * Regression QA F-04: сервер знал точную причину отказа («Пароль должен быть не
 * короче 14 символов»), но отдавал её в формате ZodError — со списком `issues` и
 * БЕЗ поля `message`. Панель читает `error.message`, получала undefined и
 * показывала заглушку «Ошибка при настройке». На живом прогоне это стоило
 * получаса выяснений, чего же именно хочет сервер.
 *
 * Поэтому здесь проверяется контракт, а не реализация: у любой ошибки проверки
 * схемы есть `error.code` и непустой `error.message`, называющий поле.
 */

const schema = z.object({
  password: z.string().min(14, 'Пароль должен быть не короче 14 символов'),
  nested: z.object({ port: z.number().int('Порт должен быть целым числом') }).optional(),
});

function makeApp() {
  const app = new Hono();
  app.post('/thing', zValidator('json', schema), (c) =>
    c.json({ success: true, data: c.req.valid('json') }),
  );
  return app;
}

describe('zValidator — единый конверт ошибки валидации (F-04)', () => {
  it('отвечает 400 и {code, message} вместо голого ZodError', async () => {
    const res = await makeApp().request('/thing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'short' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message.length).toBeGreaterThan(0);
    // Именно то, чего не хватало клиенту: поле и причина.
    expect(body.error.message).toContain('password');
    expect(body.error.message).toContain('не короче 14 символов');
    // Сырой ZodError наружу больше не уезжает.
    expect(body.error.issues).toBeUndefined();
    expect(body.error.name).toBeUndefined();
  });

  it('пропускает корректное тело дальше в обработчик', async () => {
    const res = await makeApp().request('/thing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'достаточно-длинный-пароль' }),
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data.password).toBe('достаточно-длинный-пароль');
  });

  it('называет отсутствующее поле, когда у сообщения zod нет собственного текста', async () => {
    const res = await makeApp().request('/thing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    const body = await res.json();
    expect(body.error.message).toContain('password');
  });
});

describe('formatZodError', () => {
  it('перечисляет все претензии, а не только первую — иначе форму чинят по одной за отправку', () => {
    const result = schema.safeParse({ password: 'short', nested: { port: 1.5 } });
    expect(result.success).toBe(false);
    if (result.success) return;

    const message = formatZodError(result.error);
    expect(message).toContain('password');
    expect(message).toContain('nested.port');
    expect(message).toContain('; ');
  });

  it('не повторяет одинаковые строки', () => {
    const list = z.array(z.string().min(2, 'Слишком коротко'));
    const result = list.safeParse(['a', 'b']);
    if (result.success) throw new Error('ожидался отказ');
    const message = formatZodError(result.error);
    expect(message).toBe('«0»: Слишком коротко; «1»: Слишком коротко');
  });
});
