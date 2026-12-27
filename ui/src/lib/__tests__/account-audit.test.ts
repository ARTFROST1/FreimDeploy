import { describe, expect, it } from 'vitest';
import type { AuditEntry } from '@fd/shared';
import type { LoginAttempt } from '../../api/auth';
import { accountAuditEntries } from '../account-audit';

const entry: AuditEntry = {
  id: 'audit-1',
  ts: '2026-09-21T10:00:00.000Z',
  userId: null,
  username: 'owner',
  event: 'auth.login_failed',
  ip: '198.51.100.1',
  details: { stage: 'password' },
};
const attempt = (id: string, stage: string, minute: string): LoginAttempt => ({
  id,
  account: 'owner',
  ip: '198.51.100.1',
  userAgent: null,
  ok: false,
  stage,
  createdAt: `2026-09-21T10:${minute}:00.000Z`,
});

describe('single account audit timeline', () => {
  it('adds lockout and browser failures without duplicating password failures', () => {
    const rows = accountAuditEntries(
      [entry],
      [attempt('1', 'password', '00'), attempt('2', 'locked', '01'), attempt('3', 'captcha', '02')],
      '',
    );
    expect(rows.map((row) => row.id)).toEqual(['attempt:3', 'attempt:2', 'audit-1']);
    expect(rows[0]?.details).toEqual({ stage: 'captcha' });
  });

  it('respects the event filter', () => {
    expect(accountAuditEntries([entry], [attempt('2', 'locked', '01')], 'auth.login')).toEqual([
      entry,
    ]);
    expect(
      accountAuditEntries([entry], [attempt('2', 'locked', '01')], 'auth.login_failed'),
    ).toHaveLength(2);
  });

  it('sorts SQLite UTC timestamps and ISO timestamps on the same clock', () => {
    const sqliteEntry = { ...entry, ts: '2026-09-21 10:01:00' };
    const rows = accountAuditEntries([sqliteEntry], [attempt('2', 'locked', '02')], '');
    expect(rows.map((row) => row.id)).toEqual(['attempt:2', 'audit-1']);
  });
});
