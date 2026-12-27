import type { ErrorHandler } from 'hono';
import { redactSecrets } from '../lib/executor/spawn.js';

const STATUS_CODE_MAP: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'TOO_MANY_REQUESTS',
  500: 'INTERNAL_ERROR',
};

const FRIENDLY_MESSAGES: Record<number, string> = {
  400: 'Неверный запрос. Проверьте введённые данные.',
  401: 'Сессия истекла. Войдите снова.',
  403: 'Недостаточно прав для этого действия.',
  404: 'Запрашиваемый ресурс не найден.',
  409: 'Конфликт данных. Обновите страницу и повторите.',
  429: 'Слишком много запросов. Подождите немного.',
  500: 'Внутренняя ошибка сервера. Попробуйте позже.',
};

export const errorHandler: ErrorHandler = (err, c) => {
  const status = 'status' in err && typeof err.status === 'number' ? err.status : 500;

  // Redact secrets from the LOG line and never dump the raw error object — an
  // error message can carry a full shell command (git clone URL with a PAT,
  // rsync target, etc.) which would otherwise leak into logs (AUDIT T3.10).
  console.error(`[ERROR] ${c.req.method} ${c.req.path}: ${redactSecrets(err.message)}`);

  const code = STATUS_CODE_MAP[status] ?? 'INTERNAL_ERROR';
  // In production show a friendly message; in dev show the (redacted) real
  // message. The stack is NEVER sent to the client — it leaked file paths and
  // command internals even in dev.
  const message =
    process.env.NODE_ENV === 'production'
      ? (FRIENDLY_MESSAGES[status] ?? FRIENDLY_MESSAGES[500])
      : redactSecrets(err.message);

  return c.json({ success: false as const, error: { code, message } }, status as 500);
};
