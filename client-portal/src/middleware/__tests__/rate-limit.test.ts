import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createRateLimit, resolveClientIp, sessionBucketKeyFromToken } from '../rate-limit.js';

type Env = { Bindings: { incoming: { socket: { remoteAddress: string } } } };

function makeApp(maxRequests: number, windowMs: number) {
  const app = new Hono<Env>();
  app.use('/*', createRateLimit(maxRequests, windowMs));
  app.get('/*', (c) => c.json({ success: true, data: { ok: true } }));
  return app;
}

function envFor(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress } } };
}

describe('resolveClientIp (pure)', () => {
  it('ignores X-Forwarded-For from a direct (non-loopback) connection', () => {
    expect(resolveClientIp('9.9.9.9', '1.2.3.4')).toBe('9.9.9.9');
  });

  it('uses the socket peer when there is no XFF', () => {
    expect(resolveClientIp('9.9.9.9', null)).toBe('9.9.9.9');
  });

  it('trusts the rightmost XFF hop when the socket peer is loopback', () => {
    expect(resolveClientIp('127.0.0.1', '1.2.3.4, 5.6.7.8')).toBe('5.6.7.8');
    expect(resolveClientIp('::1', '1.2.3.4')).toBe('1.2.3.4');
    expect(resolveClientIp('::ffff:127.0.0.1', '1.2.3.4')).toBe('1.2.3.4');
  });

  it('falls back to the loopback socket peer when XFF is empty', () => {
    expect(resolveClientIp('127.0.0.1', '')).toBe('127.0.0.1');
  });
});

describe('createRateLimit (integration, proxy-aware)', () => {
  it('(a) direct connection: buckets by socket IP, ignores XFF', async () => {
    const app = makeApp(1, 60_000);
    const env = envFor('9.9.9.9');

    const first = await app.request('/x', { headers: { 'x-forwarded-for': '1.1.1.1' } }, env);
    expect(first.status).toBe(200);

    // Same socket peer, different (ignored) XFF — still the same bucket, so blocked.
    const second = await app.request('/x', { headers: { 'x-forwarded-for': '2.2.2.2' } }, env);
    expect(second.status).toBe(429);
  });

  it('(b) loopback socket + XFF: buckets by the last XFF hop', async () => {
    const app = makeApp(1, 60_000);
    const env = envFor('127.0.0.1');

    const first = await app.request('/x', { headers: { 'x-forwarded-for': '3.3.3.3' } }, env);
    expect(first.status).toBe(200);

    // Same XFF client through the same loopback proxy — second request in the
    // same window is blocked, proving the XFF hop (not the shared loopback
    // socket) is the bucket key.
    const second = await app.request('/x', { headers: { 'x-forwarded-for': '3.3.3.3' } }, env);
    expect(second.status).toBe(429);
  });

  it('(c) two different XFF clients through the same loopback proxy get independent buckets', async () => {
    const app = makeApp(2, 60_000);
    const env = envFor('127.0.0.1');

    // Client A exhausts its bucket (maxRequests + 1 requests).
    await app.request('/x', { headers: { 'x-forwarded-for': '4.4.4.4' } }, env);
    await app.request('/x', { headers: { 'x-forwarded-for': '4.4.4.4' } }, env);
    const aThird = await app.request('/x', { headers: { 'x-forwarded-for': '4.4.4.4' } }, env);
    expect(aThird.status).toBe(429);

    // Client B, behind the same proxy, is unaffected.
    const bFirst = await app.request('/x', { headers: { 'x-forwarded-for': '5.5.5.5' } }, env);
    expect(bFirst.status).toBe(200);
  });
});

// CMS-F4 (2026-08-17): общий лимит 100/мин на IP для ВСЕГО /api/* банил
// легитимного клиента на каталоге (N миниатюр + поллинг деплоя) и складывал
// офис за NAT в один bucket. Лимитер получает ключ-функцию (сессия вместо
// IP), skip-предикат (раскладка лимитов по маршрутам) и retryAfterSec в теле
// (фронт читает его из error, заголовок Retry-After он не видит).
describe('createRateLimit — key/skip и retryAfterSec (CMS-F4)', () => {
  it('key-функция даёт независимые bucket-ы двум сессиям с одного IP', async () => {
    const app = new Hono<Env>();
    app.use(
      '/*',
      createRateLimit(1, 60_000, { key: (c) => c.req.header('x-test-session') ?? null }),
    );
    app.get('/*', (c) => c.json({ ok: true }));
    const env = envFor('9.9.9.9');

    expect((await app.request('/x', { headers: { 'x-test-session': 'A' } }, env)).status).toBe(200);
    expect((await app.request('/x', { headers: { 'x-test-session': 'B' } }, env)).status).toBe(200);
    expect((await app.request('/x', { headers: { 'x-test-session': 'A' } }, env)).status).toBe(429);
  });

  it('key → null падает обратно на IP', async () => {
    const app = new Hono<Env>();
    app.use('/*', createRateLimit(1, 60_000, { key: () => null }));
    app.get('/*', (c) => c.json({ ok: true }));

    expect((await app.request('/x', {}, envFor('9.9.9.9'))).status).toBe(200);
    expect((await app.request('/x', {}, envFor('9.9.9.9'))).status).toBe(429);
    expect((await app.request('/x', {}, envFor('8.8.8.8'))).status).toBe(200);
  });

  it('skip-предикат выводит запрос из-под лимита целиком (не считается и не блокируется)', async () => {
    const app = new Hono<Env>();
    app.use('/*', createRateLimit(1, 60_000, { skip: (c) => c.req.path === '/free' }));
    app.get('/*', (c) => c.json({ ok: true }));
    const env = envFor('9.9.9.9');

    expect((await app.request('/free', {}, env)).status).toBe(200);
    expect((await app.request('/free', {}, env)).status).toBe(200);
    expect((await app.request('/x', {}, env)).status).toBe(200); // skip-запросы бюджет не съели
    expect((await app.request('/x', {}, env)).status).toBe(429);
  });

  it('429 несёт retryAfterSec в теле — фронт показывает «попробуйте через N с»', async () => {
    const app = makeApp(1, 60_000);
    const env = envFor('9.9.9.9');
    await app.request('/x', {}, env);
    const res = await app.request('/x', {}, env);

    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { retryAfterSec: number } };
    expect(body.error.retryAfterSec).toBeGreaterThan(0);
    expect(body.error.retryAfterSec).toBeLessThanOrEqual(60);
    expect(res.headers.get('Retry-After')).toBe(String(body.error.retryAfterSec));
  });

  it('sessionBucketKey: есть кука — стабильный не-IP ключ, нет куки — null', () => {
    const token = 'tok-123';
    const a = sessionBucketKeyFromToken(token);
    const b = sessionBucketKeyFromToken(token);
    expect(a).toBe(b);
    expect(a).not.toContain(token); // сырой токен в ключах памяти не живёт
    expect(sessionBucketKeyFromToken('')).toBeNull();
  });
});
