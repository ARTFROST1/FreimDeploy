import { z } from 'zod/v3';
import { ROLES } from '../constants/permissions.js';

/**
 * Login name (task П4).
 *
 * Lowercase-only and starting with a letter, because a username that differs
 * from another only by case would make the per-account lockout in
 * `login_attempts` splittable: `Owner`, `OWNER` and `owner` would each get their
 * own counter, and ten guesses would become thirty. The route lowercases input
 * before it ever reaches this schema for the same reason.
 */
export const USERNAME_RE = /^[a-z][a-z0-9_-]{2,31}$/;
export const RESERVED_USERNAMES = new Set(['system']);

export const usernameSchema = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(
    z
      .string()
      .regex(
        USERNAME_RE,
        'Имя пользователя: от 3 до 32 символов, латиница в нижнем регистре, начинается с буквы; допустимы цифры, дефис и подчёркивание',
      )
      .refine((value) => !RESERVED_USERNAMES.has(value), 'Это имя зарезервировано системой'),
  );

export const roleSchema = z.enum(ROLES, {
  errorMap: () => ({ message: 'Неизвестная роль' }),
});

export const createUserSchema = z.object({
  username: usernameSchema,
  displayName: z.string().trim().max(64, 'Имя не длиннее 64 символов').optional(),
  role: roleSchema,
});

/**
 * Everything about an existing account that another account may change.
 *
 * The password is NOT here on purpose: an admin cannot set someone's password,
 * only re-issue a one-time one (`POST /:id/reset-password`), which is a
 * different, audited action. Otherwise "manage users" would quietly mean
 * "log in as anyone" with nothing in the trail but a user.updated.
 */
export const updateUserSchema = z
  .object({
    displayName: z.string().trim().max(64, 'Имя не длиннее 64 символов').nullable().optional(),
    role: roleSchema.optional(),
    disabled: z.boolean().optional(),
  })
  .refine(
    (v) => v.displayName !== undefined || v.role !== undefined || v.disabled !== undefined,
    'Нечего менять',
  );

export type CreateUserInput = z.infer<typeof createUserSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
