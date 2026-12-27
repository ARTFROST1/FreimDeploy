import { zValidator as honoZValidator } from '@hono/zod-validator';
import type { ZodError, ZodSchema } from 'zod/v3';
import type { ValidationTargets } from 'hono';

/**
 * То же, что server/src/lib/validator.ts, и по той же причине (QA F-04):
 * @hono/zod-validator по умолчанию отвечает `{success:false,
 * error:{issues:[…]}}` — без `message`, а весь фронтенд читает именно
 * `error.message` и без него показывает бессмысленную заглушку.
 *
 * Копия, а не общий модуль: портал намеренно не зависит ни от одного `@fd/*`
 * пакета — он ставится и обновляется отдельным systemd-юнитом (scripts/
 * install-portal.sh) и должен собираться сам по себе. Ради тридцати строк
 * адаптера эту границу ломать дороже, чем продублировать.
 */

/**
 * Русские названия полей запроса (CMS-F28).
 *
 * Имя поля в сообщении — осознанное решение (см. server/src/lib/validator.ts):
 * без него «обязательное поле» не говорит, что чинить. Но у панели читатель —
 * владелец, а у портала КЛИЕНТ, и ему показывался сырой ключ из кода:
 * «`«newPassword»`: Пароль слишком простой…» — английское слово посреди
 * русского интерфейса (нарушение требования §9 плана тестирования, тот же
 * класс, что CMS-F22).
 *
 * Поэтому здесь формат СОЗНАТЕЛЬНО расходится с панельным: клиентские поля
 * переводятся. Неизвестное имя оставляем как есть — все клиентские поля
 * перечислены ниже, а всё остальное приходит с loopback-маршрутов `/admin/*`,
 * которые видит только владелец через свою же панель.
 */
const FIELD_LABELS_RU: Record<string, string> = {
  email: 'Email',
  password: 'Пароль',
  currentPassword: 'Текущий пароль',
  newPassword: 'Новый пароль',
  totpCode: 'Код подтверждения',
};

/** См. комментарий в server/src/lib/validator.ts — конверт обязан совпадать;
 *  расходится только подпись поля, см. `FIELD_LABELS_RU`. */
export function formatZodError(error: ZodError): string {
  const parts = error.issues.map((issue) => {
    const raw = issue.path.length > 0 ? issue.path.join('.') : null;
    const field = raw ? (FIELD_LABELS_RU[raw] ?? raw) : null;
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
