import { z } from 'zod/v3';
import { platformDomainSchema } from './platform-domain.js';

/**
 * Proof-of-work captcha solution accompanying a login attempt. Optional in the
 * schema so an install that has not yet rolled out the new UI keeps working; the
 * route decides whether to require it (see `FD_REQUIRE_POW`).
 */
export const powSolutionSchema = z.object({
  challenge: z.string(),
  difficulty: z.number().int(),
  expiresAt: z.number(),
  sig: z.string(),
  solution: z.string(),
});

/**
 * The account the panel creates for its owner (`user-service.ts`'s
 * `OWNER_USERNAME`, and the default of `frostdeploy reset-password`).
 *
 * It is NOT a fallback any more (F-25, 2026-08-30): an empty «Пользователь»
 * field used to mean this account, so the form silently picked the MOST
 * privileged one. The name stays here because it is public by construction —
 * printed in the CLI help and in the docs — and the login form pre-fills it and
 * names it in the hint under the field, which is the whole migration path for
 * a saved password-manager entry that has no username in it.
 */
export const DEFAULT_LOGIN_USERNAME = 'owner';

/**
 * The single answer to «поле пустое» — identical for a missing key, an empty
 * string and whitespace only, so the shape of the refusal never depends on what
 * was submitted.
 *
 * Naming `owner` here is not a disclosure: the constant above is public, and
 * this message is returned for an EMPTY field, i.e. before any account is
 * looked up. It says nothing about whether some account exists — that answer
 * stays uniform in `rejectCredentials` (invariant 13).
 */
export const LOGIN_USERNAME_REQUIRED = `Введите имя пользователя — аккаунт владельца по умолчанию «${DEFAULT_LOGIN_USERNAME}»`;

export const loginSchema = z.object({
  /**
   * Login name (task П4). REQUIRED since F-25 (2026-08-30): it used to be
   * optional, and an empty value meant `owner`, so a blank field logged in the
   * most privileged account on the panel. The owner chose to pay the one-off
   * cost — a saved password-manager entry without a username has to be fixed
   * once — rather than keep a blank field standing for root over SSH on every
   * managed server.
   *
   * What emptiness must NOT become is an oracle. The refusal below is produced
   * by the schema, i.e. before any account is looked up, and it is byte-identical
   * for a missing key, `""` and `"   "` — so it answers «форма не заполнена»,
   * never «такого пользователя нет». Everything about account EXISTENCE stays
   * behind the uniform `rejectCredentials` (invariant 13).
   *
   * Lowercased and trimmed here rather than only in `usernameSchema`, because
   * this value is ALSO the lockout key: `Owner` and `owner` must count into the
   * same counter or ten guesses silently become twenty. Beyond emptiness the
   * name is still NOT shape-validated on purpose — a 400 on a malformed name
   * would tell an attacker which names are even worth trying.
   */
  username: z
    .string({
      required_error: LOGIN_USERNAME_REQUIRED,
      invalid_type_error: LOGIN_USERNAME_REQUIRED,
    })
    .max(64)
    .transform((v) => v.trim().toLowerCase())
    .pipe(z.string().min(1, LOGIN_USERNAME_REQUIRED)),
  // trim на входе безопасен и корректен: adminPasswordSchema запрещает пробелы
  // по краям при СОЗДАНИИ пароля, поэтому крайний пробел во вводе не может быть
  // частью настоящего пароля — только случайным довеском автозаполнения или
  // мобильной клавиатуры. Без этого «правильный» пароль молча не подходил из-за
  // одного невидимого пробела в начале (QA F-49).
  password: z
    .string()
    .transform((v) => v.trim())
    .pipe(z.string().min(1, 'Password is required')),
  /** 6-digit TOTP code, required once a second factor is enrolled. */
  totpCode: z.string().optional(),
  /** One-time recovery code, used instead of totpCode when the phone is lost. */
  recoveryCode: z.string().optional(),
  pow: powSolutionSchema.optional(),
});

/** Minimum length for the single operator secret that guards root on every managed server. */
export const ADMIN_PASSWORD_MIN = 14;

const adminPasswordSchema = z
  .string()
  .min(
    ADMIN_PASSWORD_MIN,
    `Пароль должен быть не короче ${ADMIN_PASSWORD_MIN} символов — это единственный секрет, защищающий root-доступ ко всем управляемым серверам`,
  )
  .max(200, 'Пароль не должен превышать 200 символов')
  .refine((v) => v.trim() === v, 'Пароль не должен начинаться или заканчиваться пробелом')
  .refine(
    // `freim` добавлен РЯДОМ с `frostdeploy`, а не вместо: старое имя
    // осталось именем CLI и путей и продолжает приходить в голову первым.
    (v) => !/^(password|passw0rd|frostdeploy|freim ?deploy|admin|qwerty|123456)/i.test(v),
    'Пароль слишком предсказуемый — не используйте очевидные слова в начале',
  );

/**
 * Characters that must never survive into a token: every kind of whitespace,
 * C0/C1 controls, zero-width marks and the BOM. Access tokens contain none of
 * them, but a hand-pasted one routinely arrives with a trailing newline, a
 * non-breaking space, or - from a rich-text editor - U+2028 LINE SEPARATOR.
 */
const TOKEN_JUNK_RE = /[\s\u0000-\u001f\u007f-\u009f\u00a0\u200b-\u200f\u2028\u2029\ufeff]/g;

/**
 * Strip invisible junk from a pasted token. Node refuses to put any of these
 * characters into an Authorization header and throws an opaque ByteString error
 * from deep inside fetch, which surfaced as a bare 500 on every GitHub call
 * with nothing pointing at the token. Cheaper to clean at the edge than to make
 * every caller defensive.
 */
export function sanitizeToken(raw: string): string {
  return raw.replace(TOKEN_JUNK_RE, '');
}

export const githubPatSchema = z
  .string()
  .transform(sanitizeToken)
  .pipe(
    z
      .string()
      .min(1, 'GitHub PAT is required')
      .regex(
        /^(gh[ps]_|github_pat_)/,
        'Must be a valid GitHub PAT (starts with ghp_, ghs_, or github_pat_)',
      ),
  );

export const setupSchema = z.object({
  password: adminPasswordSchema,
  // Спека 2026-09-06: GitHub подключается ПОСЛЕ переезда панели на домен, а
  // не в мастере — манифест-поток App физически не работает с 127.0.0.1:9000
  // (см. PANEL_DOMAIN_REQUIRED в routes/github-app.ts). Поэтому необязателен
  // здесь; если прислан — проверяется и сохраняется как раньше (см.
  // POST /setup), если нет — онбординг остаётся `pending` до первого входа на
  // домене.
  githubPat: githubPatSchema.optional(),
  // Строгая проверка, а не просто min(1): мусор в этом поле нигде дальше не
  // отвергается — он молча уезжает в конфиг Caddy, который потом не может
  // выпустить сертификат, и связь причины со следствием теряется (QA F-08).
  platformDomain: platformDomainSchema,
  /**
   * One-time token written to the root-created .env and shown in the installer
   * banner. Setup is the only unauthenticated owner-creation endpoint, so the
   * request schema requires the credential before the route can mutate state.
   */
  setupToken: z.string().min(1, 'Setup token is required'),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: adminPasswordSchema,
});

/** Enrolling a second factor: prove possession before it is switched on. */
export const totpEnableSchema = z.object({
  code: z.string().regex(/^\d{6}$/, 'Код должен состоять из 6 цифр'),
});

/** Turning it off is a security downgrade — re-authenticate with the password. */
export const totpDisableSchema = z.object({
  password: z.string().min(1, 'Password is required'),
});

/**
 * Turning the panel's client-certificate gate on or off.
 *
 * `password` is required only to turn it OFF — that removes a network-layer
 * control, so it gets the same re-authentication as disabling TOTP. Turning it ON
 * is guarded differently, by refusing when no usable certificate exists (see
 * mtls-service): the danger there is self-lockout, which a password cannot
 * prevent.
 */
export const mtlsToggleSchema = z.object({
  enabled: z.boolean(),
  password: z.string().min(1).optional(),
});

export type MtlsToggleInput = z.infer<typeof mtlsToggleSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type SetupInput = z.infer<typeof setupSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type PowSolutionInput = z.infer<typeof powSolutionSchema>;
export type TotpEnableInput = z.infer<typeof totpEnableSchema>;
export type TotpDisableInput = z.infer<typeof totpDisableSchema>;
