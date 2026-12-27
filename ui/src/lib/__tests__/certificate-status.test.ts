import { describe, it, expect } from 'vitest';
import { certificateStatus } from '../certificate-status';
import type { CertificateInfo } from '@fd/shared';

function cert(over: Partial<CertificateInfo> = {}): CertificateInfo {
  return {
    domain: 'example.com',
    ok: true,
    validTo: 'Sep 23 00:00:00 2026 GMT',
    daysLeft: 30,
    issuer: "Let's Encrypt",
    ...over,
  };
}

describe('certificateStatus (П5, ROADMAP §3.3)', () => {
  it('ok tone with 30 days left', () => {
    const status = certificateStatus(cert({ daysLeft: 30 }));
    expect(status.tone).toBe('ok');
    expect(status.label).toContain('30 дн.');
  });

  it('warning tone once daysLeft drops under 14', () => {
    expect(certificateStatus(cert({ daysLeft: 13 })).tone).toBe('warning');
    expect(certificateStatus(cert({ daysLeft: 0 })).tone).toBe('warning');
  });

  it('ok tone at exactly the 14-day boundary', () => {
    expect(certificateStatus(cert({ daysLeft: 14 })).tone).toBe('ok');
  });

  it('error tone once the certificate is already expired (daysLeft < 0)', () => {
    const status = certificateStatus(cert({ daysLeft: -1 }));
    expect(status.tone).toBe('error');
    expect(status.label).toContain('истёк');
  });

  it('error tone for an unreachable domain', () => {
    const status = certificateStatus(
      cert({ ok: false, daysLeft: null, validTo: null, issuer: null, error: 'unreachable' }),
    );
    expect(status.tone).toBe('error');
    expect(status.label).toBe('Сертификат недоступен');
  });
});
