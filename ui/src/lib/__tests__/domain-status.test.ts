import { describe, it, expect } from 'vitest';
import { domainStatus } from '../domain-status';
import type { DomainReadiness } from '@/api/projects';

function readiness(over: Partial<Record<'dns' | 'certificate' | 'https', DomainReadiness['dns']>>) {
  const ok = { state: 'ok' as const, detail: '' };
  const base: DomainReadiness = {
    domain: 'example.com',
    expectedIp: '203.0.113.10',
    dns: ok,
    certificate: ok,
    https: ok,
    ready: true,
  };
  const merged = { ...base, ...over };
  merged.ready =
    merged.dns.state === 'ok' && merged.certificate.state === 'ok' && merged.https.state === 'ok';
  return merged;
}

describe('domainStatus — свёрнутая строка (F-45)', () => {
  it('без проверки и без сертификата ничего не утверждает и не разворачивается', () => {
    expect(domainStatus({ sslStatus: 'pending' })).toEqual({
      label: 'Не проверялся',
      tone: 'unknown',
      expand: false,
    });
  });

  it('активный сертификат без свежей проверки читается как «работает»', () => {
    expect(domainStatus({ sslStatus: 'active' })).toEqual({
      label: 'Работает',
      tone: 'ok',
      expand: false,
    });
  });

  it('все три зелёные — одна спокойная строка, подробности спрятаны', () => {
    expect(domainStatus({ readiness: readiness({}) })).toEqual({
      label: 'Работает',
      tone: 'ok',
      expand: false,
    });
  });

  it('живая проверка перевешивает записанный у нас sslStatus', () => {
    // sslStatus — то, что панель записала у себя; проверка измерена снаружи.
    const status = domainStatus({
      sslStatus: 'active',
      readiness: readiness({ dns: { state: 'failed', detail: '' } }),
    });
    expect(status.tone).toBe('attention');
  });

  it('когда что-то не так — разворачивается само', () => {
    const status = domainStatus({
      readiness: readiness({ https: { state: 'failed', detail: '' } }),
    });
    expect(status.expand).toBe(true);
  });

  it('называет DNS, пока он не сошёлся, а не пропущенные из-за него проверки', () => {
    // Сертификат и HTTPS намеренно skipped, пока имя показывает не сюда:
    // виновата строка DNS, её и надо назвать.
    const status = domainStatus({
      readiness: readiness({
        dns: { state: 'failed', detail: '' },
        certificate: { state: 'skipped', detail: '' },
        https: { state: 'skipped', detail: '' },
      }),
    });
    expect(status.label).toBe('DNS ведёт не сюда');
  });

  it('пока записи расходятся — это ожидание, а не ошибка', () => {
    const status = domainStatus({
      readiness: readiness({
        dns: { state: 'pending', detail: '' },
        certificate: { state: 'skipped', detail: '' },
        https: { state: 'skipped', detail: '' },
      }),
    });
    expect(status.label).toBe('Ждём DNS');
  });

  it('DNS сошёлся, сертификата ещё нет — говорит про сертификат', () => {
    const status = domainStatus({
      readiness: readiness({
        certificate: { state: 'pending', detail: '' },
        https: { state: 'skipped', detail: '' },
      }),
    });
    expect(status.label).toBe('Ждём сертификат');
  });

  it('всё выпущено, но сайт отдаёт ошибку — говорит про сайт', () => {
    const status = domainStatus({
      readiness: readiness({ https: { state: 'failed', detail: '' } }),
    });
    expect(status.label).toBe('Сайт отвечает ошибкой');
  });

  it('ошибка сертификата в нашей же записи тоже разворачивает подробности', () => {
    expect(domainStatus({ sslStatus: 'error' })).toEqual({
      label: 'Ошибка сертификата',
      tone: 'attention',
      expand: true,
    });
  });
});
