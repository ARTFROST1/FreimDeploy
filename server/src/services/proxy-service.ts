import { execFileSync } from 'node:child_process';
import { Resolver, resolve4 as systemResolve4 } from 'node:dns/promises';
import { eq, sql } from 'drizzle-orm';
import { domains } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { SslStatus } from '@fd/shared';
import { fetchLiveRoutes, type CaddyRoute } from '../lib/caddy.js';

// Checked at call time (not cached at module load) so tests can stub
// process.platform per-case regardless of the host OS actually running them.
function isMac(): boolean {
  return process.platform === 'darwin';
}

// The fetch-based caddyFetch wrapper is gone: the admin API is a unix socket now
// and fetch has no way to address one. lib/caddy's adminGet owns that transport.
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

function stub(operation: string): void {
  console.warn(`[proxy] STUB: ${operation} (macOS dev mode)`);
}

function validateDomain(domain: string): void {
  if (!DOMAIN_RE.test(domain)) {
    throw new Error(`Invalid domain: "${domain}"`);
  }
}

function isValidIpv4(ip: string): boolean {
  return IPV4_RE.test(ip);
}

// ---------------------------------------------------------------------------
// Part 1 — Reading the live routes (diagnostics)
//
// addRoute/removeRoute used to live here: v1 mutated individual routes through
// the admin API. They are gone. The config is now rendered whole from the DB
// (renderCaddyConfig → applyCaddyConfig) and POSTed to /load, so a per-route
// mutation is a second, competing source of truth. removeRoute was also simply
// broken — it deleted `/id/route-<domain>`, and the rendered config carries no
// @id annotations, so detaching a domain silently left it serving.
// ---------------------------------------------------------------------------

export async function getRoutes(): Promise<CaddyRoute[]> {
  if (isMac()) {
    stub('getRoutes');
    return [];
  }

  try {
    // Delegated to lib/caddy so there is ONE place that knows how to reach the
    // admin API — it is a unix socket now, which `fetch` cannot address.
    return await fetchLiveRoutes();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Part 2 — SSL Status Check (Task 3.3)
// ---------------------------------------------------------------------------

export async function checkSslStatus(
  db: DbClient,
  domain: string,
): Promise<{ sslStatus: SslStatus }> {
  validateDomain(domain);

  if (isMac()) {
    stub(`checkSslStatus ${domain}`);
    return { sslStatus: 'pending' };
  }

  let status: SslStatus = 'pending';

  try {
    const routes = await getRoutes();
    const hasRoute = routes.some((r) => r.match?.[0]?.host?.includes(domain));

    if (hasRoute) {
      const row = db
        .select({ verifiedAt: domains.verifiedAt })
        .from(domains)
        .where(eq(domains.domain, domain))
        .get();
      status = row?.verifiedAt ? 'active' : 'provisioning';
    }
    // else: no route in Caddy → stays 'pending'
  } catch {
    status = 'error';
  }

  db.update(domains)
    .set({ sslStatus: status, updatedAt: sql`(datetime('now'))` })
    .where(eq(domains.domain, domain))
    .run();

  return { sslStatus: status };
}

// ---------------------------------------------------------------------------
// Part 3 — DNS Verification (Task 3.4)
// ---------------------------------------------------------------------------

/** Public resolvers, asked in order. */
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];

/** Errors that mean "the name genuinely has no A record", not "ask elsewhere". */
const AUTHORITATIVE_DNS_ERRORS = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

/**
 * Resolve through a public resolver rather than the host's.
 *
 * The point of this check is to report what the rest of the internet sees. The
 * machine running the panel has its own cache, and a stale entry there made the
 * check accuse an owner of misconfigured DNS while every authoritative server
 * and public resolver already returned the right address — the records were
 * correct and the panel said otherwise.
 *
 * Falls back to the system resolver only when the public ones cannot be reached
 * at all (blocked egress), never when they answer "no such record".
 */
async function resolveAFromPublicDns(domain: string): Promise<string[]> {
  const resolver = new Resolver({ timeout: 5_000, tries: 2 });
  resolver.setServers(PUBLIC_DNS_SERVERS);
  try {
    return await resolver.resolve4(domain);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (AUTHORITATIVE_DNS_ERRORS.has(code)) throw err;
    return systemResolve4(domain);
  }
}

export async function verifyDns(
  domain: string,
  expectedIp: string,
): Promise<{ verified: boolean; actualIp?: string; instructions?: string }> {
  validateDomain(domain);

  try {
    // Node's resolver, not `dig`: dig comes from dnsutils, which is not
    // installed on a stock Debian and which the installer never required. Every
    // check failed with a bare "DNS not configured, current IP: —" on domains
    // that resolved perfectly well. This also makes the check behave the same in
    // development as in production, where it used to be stubbed out on macOS.
    const addresses = await resolveAFromPublicDns(domain);
    const actualIp = addresses.find((address) => isValidIpv4(address));

    if (!actualIp) {
      return {
        verified: false,
        instructions: `No A record found. Add an A record: ${domain} → ${expectedIp}`,
      };
    }

    if (actualIp === expectedIp) {
      return { verified: true, actualIp };
    }

    return {
      verified: false,
      actualIp,
      instructions: `Add an A record: ${domain} → ${expectedIp}`,
    };
  } catch {
    return {
      verified: false,
      instructions: `DNS lookup failed. Add an A record: ${domain} → ${expectedIp}`,
    };
  }
}

export async function verifyDnsWithRetry(
  db: DbClient,
  domain: string,
  expectedIp: string,
  maxAttempts: number = 20,
  intervalMs: number = 30_000,
): Promise<boolean> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await verifyDns(domain, expectedIp);

    if (result.verified) {
      db.update(domains)
        .set({
          verifiedAt: sql`(datetime('now'))`,
          updatedAt: sql`(datetime('now'))`,
        })
        .where(eq(domains.domain, domain))
        .run();
      return true;
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Part 4 — Готовность домена в трёх состояниях (QA F-39)
//
// Проверка честно делала то, что заявляла: резолвила A-запись и сравнивала с
// адресом сервера. Но отвечала она словом «DNS подтверждён», а владелец читает
// это как «готово» — и идёт на сайт, которого ещё нет: сертификат не выпущен,
// либо запись ещё не разошлась по резолверам. Дефекта не было ни разу, а
// доверие к проверке пострадало.
//
// Поэтому состояний три, и они показываются отдельно:
//   1. DNS      — имя указывает на этот сервер (публичные резолверы, как было);
//   2. Сертификат — TLS-рукопожатие с этим именем проходит и цепочка валидна;
//   3. HTTPS    — сайт реально отвечает по этому адресу.
//
// Второе и третье проверяются РЕАЛЬНЫМ соединением с доменом, а не чтением
// нашего конфига: конфиг говорит, что мы намерены обслуживать имя, и ничего не
// говорит о том, выпущен ли сертификат и жив ли процесс за ним. Это и есть та
// разница, из-за которой «DNS подтверждён» вводило в заблуждение.
// ---------------------------------------------------------------------------

/** `ok` — работает, `pending` — ещё не готово, `failed` — сломано, `skipped` — не проверяли. */
export type DomainCheckState = 'ok' | 'pending' | 'failed' | 'skipped';

export interface DomainCheck {
  state: DomainCheckState;
  /** Одна фраза для человека — что именно увидели. */
  detail: string;
}

export interface DomainReadiness {
  domain: string;
  expectedIp: string;
  dns: DomainCheck & { actualIp?: string };
  certificate: DomainCheck & { issuer?: string; expiresAt?: string };
  https: DomainCheck & { status?: number; location?: string };
  /** Все три зелёные. Только это и означает «готово». */
  ready: boolean;
}

export interface CertificateProbe {
  ok: boolean;
  /** Причина отказа рукопожатия — она же самое полезное, что тут есть. */
  error?: string;
  issuer?: string;
  expiresAt?: string;
}

export interface HttpsProbe {
  ok: boolean;
  status?: number;
  location?: string;
  error?: string;
}

/**
 * TLS-рукопожатие с доменом, с проверкой цепочки.
 *
 * Соединяемся ПО ИМЕНИ, а не по IP сервера: во-первых, так же делает
 * посетитель; во-вторых, вызывается это только после успешной проверки DNS,
 * то есть имя уже указывает сюда. По IP с подставленным SNI мы проверили бы
 * не то, что видит мир.
 */
export async function probeCertificate(
  domain: string,
  timeoutMs = 8_000,
): Promise<CertificateProbe> {
  const { connect } = await import('node:tls');
  return new Promise<CertificateProbe>((resolve) => {
    let settled = false;
    const done = (result: CertificateProbe) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    const socket = connect(
      { host: domain, port: 443, servername: domain, rejectUnauthorized: true },
      () => {
        const cert = socket.getPeerCertificate();
        // `issuer.O` бывает массивом, когда в сертификате несколько значений
        // одного атрибута — в UI это уедет как «Let's Encrypt», а не «[object]».
        const org = cert.issuer?.O;
        done({
          ok: true,
          issuer: Array.isArray(org) ? org.join(', ') : (org ?? undefined),
          expiresAt: cert.valid_to || undefined,
        });
      },
    );
    socket.setTimeout(timeoutMs, () => done({ ok: false, error: 'таймаут TLS-рукопожатия' }));
    socket.on('error', (err: Error) => done({ ok: false, error: err.message }));
  });
}

/**
 * Живой ответ по HTTPS. Редиректы НЕ разворачиваются: для домена, настроенного
 * редиректом, 308 — это и есть правильный ответ, а не промежуточный шаг.
 */
export async function probeHttps(domain: string, timeoutMs = 8_000): Promise<HttpsProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://${domain}/`, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'User-Agent': 'FrostDeploy-domain-check' },
    });
    return {
      // 5xx — сайт есть, но лежит; это ответ сервера, а не отсутствие адреса,
      // и назвать его «работает» было бы такой же неправдой, как «DNS готов».
      ok: res.status < 500,
      status: res.status,
      location: res.headers.get('location') ?? undefined,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export interface ReadinessProbes {
  dns?: (domain: string, expectedIp: string) => Promise<{ verified: boolean; actualIp?: string }>;
  certificate?: (domain: string) => Promise<CertificateProbe>;
  https?: (domain: string) => Promise<HttpsProbe>;
}

const SKIPPED_UNTIL_DNS = 'Проверим, когда DNS начнёт указывать на этот сервер';

/**
 * Все три проверки разом. Вторая и третья не запускаются, пока не прошла
 * первая: пока имя указывает не сюда, наш сертификат к нему отношения не имеет
 * и отвечает по нему кто-то другой — сообщать про них что-либо было бы враньём.
 */
export async function checkDomainReadiness(
  domain: string,
  expectedIp: string,
  probes: ReadinessProbes = {},
): Promise<DomainReadiness> {
  validateDomain(domain);
  const resolveDns = probes.dns ?? verifyDns;
  const resolveCert = probes.certificate ?? probeCertificate;
  const resolveHttps = probes.https ?? probeHttps;

  const dnsResult = await resolveDns(domain, expectedIp);
  const dns: DomainReadiness['dns'] = dnsResult.verified
    ? { state: 'ok', detail: `Указывает на ${expectedIp}`, actualIp: dnsResult.actualIp }
    : {
        state: dnsResult.actualIp ? 'failed' : 'pending',
        actualIp: dnsResult.actualIp,
        detail: dnsResult.actualIp
          ? `Указывает на ${dnsResult.actualIp}, а нужно на ${expectedIp}`
          : `A-записи пока нет. Нужна запись на ${expectedIp}`,
      };

  if (!dnsResult.verified) {
    return {
      domain,
      expectedIp,
      dns,
      certificate: { state: 'skipped', detail: SKIPPED_UNTIL_DNS },
      https: { state: 'skipped', detail: SKIPPED_UNTIL_DNS },
      ready: false,
    };
  }

  const [cert, http] = await Promise.all([resolveCert(domain), resolveHttps(domain)]);

  const certificate: DomainReadiness['certificate'] = cert.ok
    ? {
        state: 'ok',
        detail: cert.issuer ? `Выпущен, издатель ${cert.issuer}` : 'Выпущен',
        issuer: cert.issuer,
        expiresAt: cert.expiresAt,
      }
    : {
        // Сертификат выпускается автоматически и не мгновенно, поэтому это
        // «ещё не готово», а не «сломалось»: разница в том, надо ли что-то
        // делать владельцу.
        state: 'pending',
        detail: `Пока не выпущен: ${cert.error ?? 'рукопожатие не прошло'}. Обычно занимает до минуты после того, как DNS разойдётся`,
      };

  const https: DomainReadiness['https'] = http.ok
    ? {
        state: 'ok',
        status: http.status,
        location: http.location,
        detail: http.location
          ? `Отвечает ${http.status} → ${http.location}`
          : `Отвечает ${http.status}`,
      }
    : {
        state: http.status ? 'failed' : 'pending',
        status: http.status,
        detail: http.status
          ? `Отвечает ${http.status} — сайт есть, но отдаёт ошибку`
          : `Пока не отвечает: ${http.error ?? 'нет соединения'}`,
      };

  return {
    domain,
    expectedIp,
    dns,
    certificate,
    https,
    ready: dns.state === 'ok' && certificate.state === 'ok' && https.state === 'ok',
  };
}

export async function getServerIp(): Promise<string> {
  if (isMac()) {
    stub('getServerIp');
    return '127.0.0.1';
  }

  const output = execFileSync('curl', ['-s', '-4', 'https://ifconfig.me'], {
    encoding: 'utf-8',
    timeout: 10_000,
  }).trim();

  if (!isValidIpv4(output)) {
    throw new Error(`Unexpected response from ifconfig.me: "${output}"`);
  }

  return output;
}
