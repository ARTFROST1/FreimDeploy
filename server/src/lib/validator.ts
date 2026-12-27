import { zValidator as honoZValidator } from '@hono/zod-validator';
import type { ZodError, ZodSchema } from 'zod/v3';
import type { ValidationTargets } from 'hono';

/**
 * `zValidator` с человекочитаемым конвертом ошибки (QA F-04).
 *
 * По умолчанию @hono/zod-validator отвечает `{success:false, error:{issues:[…],
 * name:"ZodError"}}` — без поля `message`. Клиент (ui/src/api/client.ts) читает
 * именно `error.message`, получал `undefined` и подставлял заглушку «Ошибка при
 * настройке». Сервер при этом ЗНАЛ точную причину («Пароль должен быть не короче
 * 14 символов») и просто не доносил её — на живом прогоне это стоило получаса
 * выяснений.
 *
 * Поэтому маршруты импортируют `zValidator` отсюда, а не из пакета напрямую:
 * hook переводит ZodError в тот же конверт `{success:false, error:{code,message}}`,
 * которым отвечают все остальные маршруты, со статусом 400.
 *
 * Пользовательский hook сознательно не пробрасывается: смысл модуля в том, что
 * конверт у всех проверок ОДИН. Понадобится частный случай — пусть маршрут
 * разбирает данные сам, а не тихо ломает общий формат.
 */

/**
 * Одна строка на каждую претензию, обязательно с именем поля: без него
 * сообщение вроде «Обязательное поле» не говорит НИЧЕГО о том, что чинить.
 * Несколько претензий склеиваются через «; » — показывать только первую значит
 * заставлять исправлять форму по одной ошибке за отправку.
 */
export function formatZodError(error: ZodError): string {
  const parts = error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join('.') : null;
    return field ? `«${field}»: ${issue.message}` : issue.message;
  });
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique.join('; ') : 'Данные запроса не прошли проверку';
}

export function zValidator<T extends ZodSchema, Target extends keyof ValidationTargets>(
  target: Target,
  schema: T,
) {
  return honoZValidator(target, schema, (result, c) => {
    if (result.success) return;
    return c.json(
      {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: formatZodError(result.error) },
      },
      400,
    );
  });
}
