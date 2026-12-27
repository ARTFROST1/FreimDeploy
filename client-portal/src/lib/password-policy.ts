import { z } from 'zod/v3';

/**
 * Single source of truth for "is this password acceptable for a portal
 * client". Two entry points create/replace a client password — the loopback
 * admin API (routes/admin.ts) and the CLI (scripts/provision-client.ts, which
 * goes through provisionClient/resetClientPassword directly and never sees the
 * route's zod schema) — so the check lives in the SERVICE layer
 * (`assertPasswordAcceptable`, called by both service functions) and the route
 * schema below is only the early, nicely-reported copy of the same rule. The
 * audit finding was precisely that there was no policy at all
 * (`z.string().min(1)` on both provisioning paths).
 */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

/**
 * Obvious-weak set. Deliberately small and static (no wordlist dependency):
 * ≥12 characters already rules out the overwhelming majority of the classic
 * top-1000, so this only has to catch what a human types when a length rule
 * annoys them — a repeated character, a keyboard run, a padded dictionary
 * word.
 */
const WEAK_SUBSTRINGS = [
  'password',
  'пароль',
  'qwerty',
  'йцукен',
  'asdfgh',
  '123456',
  'abcdef',
  'letmein',
  'welcome',
  'admin',
  // Оба имени продукта, старое И новое: переименование не отменяет того,
  // что владелец продолжает набирать оба слова, а «frostdeploy» вдобавок
  // навсегда остался именем CLI, путей и юнитов на живых машинах.
  'frostdeploy',
  'freimdeploy',
  'freim deploy',
  'changeme',
  'change-me',
  'iloveyou',
  'monkey',
  'dragon',
];

/** Thrown by `assertPasswordAcceptable`. `message` is client-facing RU copy. */
export class WeakPasswordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeakPasswordError';
  }
}

/** `null` when acceptable, otherwise the RU reason to show the operator/client. */
export function passwordProblem(password: string): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Пароль должен быть не короче ${MIN_PASSWORD_LENGTH} символов`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Пароль должен быть не длиннее ${MAX_PASSWORD_LENGTH} символов`;
  }
  if (password.trim().length < MIN_PASSWORD_LENGTH) {
    return 'Пароль не может состоять из пробелов';
  }
  // A single repeated character ("aaaaaaaaaaaa") passes any length rule.
  if (new Set(password).size < 5) {
    return 'Пароль слишком однообразный — используйте больше разных символов';
  }
  const lowered = password.toLowerCase();
  for (const weak of WEAK_SUBSTRINGS) {
    if (lowered.includes(weak)) {
      return 'Пароль слишком простой — не используйте очевидные слова и последовательности';
    }
  }
  return null;
}

/** Throws `WeakPasswordError` when the password violates the policy. */
export function assertPasswordAcceptable(password: string): void {
  const problem = passwordProblem(password);
  if (problem) throw new WeakPasswordError(problem);
}

/**
 * The same rule as a zod schema, so `zValidator` rejects a weak password with
 * a 400 and a readable RU message before any hashing happens. The service-level
 * `assertPasswordAcceptable` stays the authority (it also covers the CLI).
 */
export const passwordField = z
  .string()
  .min(MIN_PASSWORD_LENGTH, `Пароль должен быть не короче ${MIN_PASSWORD_LENGTH} символов`)
  .max(MAX_PASSWORD_LENGTH, `Пароль должен быть не длиннее ${MAX_PASSWORD_LENGTH} символов`)
  .refine((value) => passwordProblem(value) === null, {
    message: 'Пароль слишком простой — не используйте очевидные слова и последовательности',
  });
