import type { CertificateInfo } from '@fd/shared';

/**
 * Certificate visibility badge (task П5, ROADMAP §3.3). `cert-service.ts` on
 * the server always returns `ok: true` for a certificate it could actually
 * read — even an EXPIRED one, see its own module doc — so the tone here is
 * driven entirely by `daysLeft` and `ok`, not by `ok` alone:
 *
 *   - `ok: false` (unreachable/no handshake) → error, "недоступен".
 *   - `daysLeft < 0` (read fine, but expired) → error, "истёк".
 *   - `daysLeft < 14` → warning — Let's Encrypt renews at 30 days left, so a
 *     healthy cert should never sit under 14; seeing it there usually means
 *     renewal itself is broken, worth a look before it becomes an outage.
 *   - otherwise → ok.
 */
export type CertificateTone = 'ok' | 'warning' | 'error';

export interface CertificateStatusSummary {
  label: string;
  tone: CertificateTone;
}

const WARNING_THRESHOLD_DAYS = 14;

function formatDate(validTo: string): string {
  const parsed = new Date(validTo);
  if (Number.isNaN(parsed.getTime())) return validTo;
  return parsed.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function certificateStatus(info: CertificateInfo): CertificateStatusSummary {
  if (!info.ok || info.daysLeft == null || !info.validTo) {
    return { label: 'Сертификат недоступен', tone: 'error' };
  }

  const dateLabel = formatDate(info.validTo);

  if (info.daysLeft < 0) {
    return { label: `Сертификат истёк ${dateLabel}`, tone: 'error' };
  }

  const label = `TLS до ${dateLabel} (${info.daysLeft} дн.)`;
  return { label, tone: info.daysLeft < WARNING_THRESHOLD_DAYS ? 'warning' : 'ok' };
}
