/**
 * Готовность домена в трёх состояниях (QA F-39).
 *
 * Проверка резолвила A-запись и отвечала «DNS подтверждён». Владелец читал это
 * как «готово» и шёл на сайт, которого в этот момент ещё нет: сертификат
 * выпускается уже ПОСЛЕ того, как имя начинает указывать сюда. Дефекта не было
 * ни разу — пострадало доверие к проверке.
 *
 * Пробы (DNS, TLS, HTTPS) инъектируются: тест проверяет разведение состояний и
 * формулировки, а не сеть.
 */
import { describe, it, expect } from 'vitest';
import { checkDomainReadiness, type ReadinessProbes } from '../proxy-service.js';

const IP = '203.0.113.10';

const green: ReadinessProbes = {
  dns: async () => ({ verified: true, actualIp: IP }),
  certificate: async () => ({
    ok: true,
    issuer: "Let's Encrypt",
    expiresAt: 'Nov 1 00:00:00 2026',
  }),
  https: async () => ({ ok: true, status: 200 }),
};

describe('checkDomainReadiness', () => {
  it('всё зелёное — ready', async () => {
    const r = await checkDomainReadiness('example.com', IP, green);
    expect(r.dns.state).toBe('ok');
    expect(r.certificate.state).toBe('ok');
    expect(r.https.state).toBe('ok');
    expect(r.ready).toBe(true);
  });

  it('DNS указывает не сюда — состояние failed, IP назван', async () => {
    const r = await checkDomainReadiness('example.com', IP, {
      ...green,
      dns: async () => ({ verified: false, actualIp: '198.51.100.7' }),
    });
    expect(r.dns.state).toBe('failed');
    expect(r.dns.detail).toContain('198.51.100.7');
    expect(r.dns.detail).toContain(IP);
    expect(r.ready).toBe(false);
  });

  it('A-записи нет вовсе — это pending, а не failed: делать надо разное', async () => {
    const r = await checkDomainReadiness('example.com', IP, {
      ...green,
      dns: async () => ({ verified: false }),
    });
    expect(r.dns.state).toBe('pending');
  });

  it('пока DNS не прошёл, про сертификат и сайт ничего не утверждается', async () => {
    // Имя указывает не сюда — отвечает по нему кто-то другой, и сообщать про
    // «наш» сертификат было бы враньём того же сорта, что и «DNS подтверждён».
    let certCalled = false;
    const r = await checkDomainReadiness('example.com', IP, {
      dns: async () => ({ verified: false, actualIp: '198.51.100.7' }),
      certificate: async () => {
        certCalled = true;
        return { ok: true };
      },
      https: async () => ({ ok: true, status: 200 }),
    });
    expect(certCalled).toBe(false);
    expect(r.certificate.state).toBe('skipped');
    expect(r.https.state).toBe('skipped');
  });

  it('DNS готов, сертификата ещё нет — ready false, и это самое место, где раньше говорилось «готово»', async () => {
    const r = await checkDomainReadiness('example.com', IP, {
      ...green,
      certificate: async () => ({ ok: false, error: 'unable to verify the first certificate' }),
      https: async () => ({ ok: false, error: 'socket hang up' }),
    });
    expect(r.dns.state).toBe('ok');
    // Выпуск сертификата — автоматический и не мгновенный: владельцу делать
    // нечего, надо подождать. Поэтому pending, а не failed.
    expect(r.certificate.state).toBe('pending');
    expect(r.ready).toBe(false);
  });

  it('308 у домена-редиректа — это рабочий ответ, а не ошибка', async () => {
    const r = await checkDomainReadiness('old.example.com', IP, {
      ...green,
      https: async () => ({ ok: true, status: 308, location: 'https://new.example.com/' }),
    });
    expect(r.https.state).toBe('ok');
    expect(r.https.detail).toContain('308');
    expect(r.https.detail).toContain('new.example.com');
    expect(r.ready).toBe(true);
  });

  it('5xx — сайт есть, но лежит: failed, а не ok', async () => {
    const r = await checkDomainReadiness('example.com', IP, {
      ...green,
      https: async () => ({ ok: false, status: 502 }),
    });
    expect(r.https.state).toBe('failed');
    expect(r.ready).toBe(false);
  });

  it('издатель сертификата попадает в объяснение', async () => {
    const r = await checkDomainReadiness('example.com', IP, green);
    expect(r.certificate.detail).toContain("Let's Encrypt");
    expect(r.certificate.expiresAt).toBe('Nov 1 00:00:00 2026');
  });

  it('мусорное имя отвергается до любой сети', async () => {
    await expect(checkDomainReadiness('not a domain', IP, green)).rejects.toThrow(/Invalid domain/);
  });
});
