import type { AuditEntry } from '@fd/shared';
import type { LoginAttempt } from '@/api/auth';

/**
 * The audit table already records credential and TOTP failures. Lockouts and
 * browser checks happen earlier and live only in login_attempts. Add just those
 * missing events to the same visible timeline, without repeating logins.
 */
export function accountAuditEntries(
  entries: AuditEntry[],
  attempts: LoginAttempt[],
  eventFilter: string,
): AuditEntry[] {
  if (eventFilter && eventFilter !== 'auth.login_failed') return entries;
  const earlyFailures = attempts
    .filter((attempt) => attempt.stage === 'locked' || attempt.stage === 'captcha')
    .map(
      (attempt): AuditEntry => ({
        id: `attempt:${attempt.id}`,
        ts: attempt.createdAt,
        userId: null,
        username: attempt.account,
        event: 'auth.login_failed',
        ip: attempt.ip,
        details: { stage: attempt.stage },
      }),
    );
  const time = (value: string) =>
    Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return [...entries, ...earlyFailures].sort((a, b) => time(b.ts) - time(a.ts)).slice(0, 200);
}
