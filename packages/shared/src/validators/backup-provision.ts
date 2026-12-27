import { z } from 'zod/v3';

/**
 * Form/API contract for POST /api/backups/servers/:id/provision.
 *
 * Shape mirrors `configSchema` in server/src/routes/backups.ts (same S3
 * fields: endpoint/region/bucket/accessKey/secretKey), but unlike that one
 * this is not a partial update — provisioning pushes credentials onto a
 * remote server over SSH in one shot, so every field is required (no masked
 * '••••••••' sentinel, no "omit to keep unchanged") and re-authentication is
 * mandatory (`password`), the same way POST /restore requires the current
 * admin password before it acts.
 */
export const provisionBackupSchema = z.object({
  endpoint: z.string().url(),
  region: z.string().min(1),
  bucket: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9.-]*$/, 'Invalid bucket name'),
  // BKP-F5 (живой прогон 2026-08-16): ключи Cloud.ru копируются из
  // веб-консоли, и вместе с ними регулярно приезжает невидимый хвост —
  // пробел, перевод строки или неразрывный пробел. Раньше значение уходило
  // хелперу как есть, и владелец видел ошибку уровня shell-скрипта
  // ("value of AWS_ACCESS_KEY_ID must be printable ASCII without spaces"),
  // по которой непонятно, что делать. Теперь: артефакты вставки срезаются
  // сами, а всё, что осталось непечатным, отвергается понятным текстом.
  // Набор символов — ТОТ ЖЕ, что проверяет scripts/fd-backup-config
  // (VALUE_RE='^[!-~]+$'): панель не должна отправлять то, что хелпер
  // заведомо не примет.
  accessKey: z
    .string()
    .trim()
    .min(1)
    .regex(
      /^[!-~]+$/,
      'Access Key содержит пробел или непечатный символ — обычно это лишний символ, прилипший при копировании из консоли провайдера',
    ),
  secretKey: z
    .string()
    .trim()
    .min(1)
    .regex(
      /^[!-~]+$/,
      'Secret Key содержит пробел или непечатный символ — обычно это лишний символ, прилипший при копировании из консоли провайдера',
    ),
  // Re-authenticate: provisioning reveals the S3 secret key to a target
  // server, so it requires the current admin password even inside an
  // authenticated session (same rule as POST /restore).
  password: z.string().min(1),
});

export type ProvisionBackupInput = z.infer<typeof provisionBackupSchema>;
