import type { CertificateInfo } from '@fd/shared';

/**
 * Live TLS certificate visibility (task П5, ROADMAP §3.3). When HTTPS does
 * not work, the panel never explained why — Caddy's own certificate store has
 * the answer, but reading it means talking to the admin API, which is a) a
 * unix socket local to the target host (docs/map/caddy-domains.md invariant
 * 5) and b) never touched for guest servers (invariant 8). A live TLS
 * handshake from the PANEL'S OWN host sidesteps both: it is exactly what a
 * visitor's browser sees, works identically for owner and guest domains (the
 * certificate is public — that is the whole point of TLS), and needs no SSH,
 * no executor, no admin-API transport at all.
 *
 * `rejectUnauthorized: false` is deliberate and easy to get backwards: the
 * point of this probe is to SHOW the certificate, including a broken one
 * (expired, wrong host, self-signed) — that is precisely the case an owner
 * needs explained. `rejectUnauthorized: true` would fail the handshake before
 * `secureConnect` fires and hand back nothing to look at.
 */

const TIMEOUT_MS = 5_000;
/** 1 hour — cheap enough to not hammer the same domain on every page load, short enough that a renewal shows up same-day. */
const SUCCESS_CACHE_TTL_MS = 60 * 60 * 1000;
/**
 * 5 minutes for a FAILED probe (review fix-wave 1, I4) — deliberately much
 * shorter than the success TTL. `ok: false` most commonly means "DNS/TLS
 * isn't ready yet" right after a domain was attached, exactly the moment an
 * owner is watching the panel closely and hitting refresh — an hour-long
 * cache would show a stale "недоступен" for up to an hour after the
 * certificate actually finished issuing, on the one screen where that lag is
 * most visible and most confusing.
 */
const ERROR_CACHE_TTL_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface PeerCertResult {
  valid_to?: string;
  issuer?: { O?: string | string[] };
}
type ProbeResult = PeerCertResult | { error: string };

/** Injectable for tests; production default performs a real TLS handshake. */
export type TlsProbe = (domain: string, timeoutMs: number) => Promise<ProbeResult>;

/**
 * Connects to `domain:443` with SNI = domain, reads whatever certificate the
 * server presents (valid or not — see the module doc), and always tears the
 * socket down. Resolves `{ error: 'unreachable' }` for anything that is not a
 * completed TLS handshake: connection refused, DNS failure, or timeout — the
 * panel cannot tell those apart from here, and an owner does not need to.
 */
async function defaultTlsProbe(domain: string, timeoutMs: number): Promise<ProbeResult> {
  const { connect } = await import('node:tls');
  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const done = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    const socket = connect(
      { host: domain, port: 443, servername: domain, rejectUnauthorized: false },
      () => {
        const cert = socket.getPeerCertificate();
        if (!cert || !cert.valid_to) {
          done({ error: 'unreachable' });
          return;
        }
        done({ valid_to: cert.valid_to, issuer: cert.issuer });
      },
    );
    socket.setTimeout(timeoutMs, () => done({ error: 'unreachable' }));
    socket.on('error', () => done({ error: 'unreachable' }));
  });
}

export interface CertificateCheckOpts {
  timeoutMs?: number;
  probe?: TlsProbe;
  /** Injectable for tests — defaults to `Date.now`. */
  now?: () => number;
}

interface CacheEntry {
  expiresAt: number;
  value: CertificateInfo;
}

/** Module-level so it survives across requests — that is the entire point (1h TTL, see module doc). */
const cache = new Map<string, CacheEntry>();

/**
 * Single-flight по домену (ROADMAP §3.3-остаток), по образцу
 * `readCollectionValue` портала (`client-portal/src/services/content-service.ts`).
 *
 * Кэш выше спасает только ПОСЛЕДОВАТЕЛЬНЫХ читателей: пока первая проба
 * летит, значения ещё нет, и каждый параллельный промах открывал свой
 * TLS-хендшейк к одному и тому же хосту. Больнее всего это ровно там, где
 * кэша по определению нет: первая минута после привязки домена и короткий
 * TTL ошибки (см. ERROR_CACHE_TTL_MS) — то есть в момент, когда владелец
 * стоит на вкладке «Домен» и жмёт «обновить», а `GET /:id/certificates`
 * зовёт `certificatesForDomains` сразу по всем адресам проекта.
 *
 * Присоединившийся читатель получает результат ПЕРВОГО полёта — с его
 * `probe`/`timeoutMs`/`now`. Для продакшена это одно и то же (опции
 * приходят из одного роута), для тестов это ровно то поведение, которое
 * проверяет describe «single-flight по домену».
 */
const inflight = new Map<string, Promise<CertificateInfo>>();

/** `issuer.O` is sometimes an array (multiple values of the same RDN attribute) — join, don't stringify an object. */
function issuerOrg(issuer: PeerCertResult['issuer']): string | null {
  const org = issuer?.O;
  if (Array.isArray(org)) return org.join(', ');
  return org ?? null;
}

function buildInfo(domain: string, result: ProbeResult, now: number): CertificateInfo {
  if ('error' in result) {
    return { domain, ok: false, validTo: null, daysLeft: null, issuer: null, error: result.error };
  }
  const validToMs = Date.parse(result.valid_to ?? '');
  const daysLeft = Number.isFinite(validToMs) ? Math.floor((validToMs - now) / DAY_MS) : null;
  return {
    domain,
    // `ok` means "a certificate was actually read" — even an EXPIRED one.
    // Whether that counts as fine, a warning, or an error is a UI decision
    // (ui/src/lib/certificate-status.ts), driven by `daysLeft`, not by `ok`.
    ok: true,
    validTo: result.valid_to ?? null,
    daysLeft,
    issuer: issuerOrg(result.issuer),
  };
}

/**
 * One domain's live certificate, cached for `SUCCESS_CACHE_TTL_MS` on a
 * successful read or `ERROR_CACHE_TTL_MS` on a failed one (review fix-wave
 * 1, I4 — see that constant's doc). Never throws — every failure mode
 * collapses to `{ ok: false, error: 'unreachable' }`.
 */
export async function getCertificateInfo(
  domain: string,
  opts: CertificateCheckOpts = {},
): Promise<CertificateInfo> {
  const now = (opts.now ?? Date.now)();
  const cached = cache.get(domain);
  if (cached && cached.expiresAt > now) return cached.value;

  // Проба по этому домену уже летит — присоединяемся к ней вместо второго
  // хендшейка (см. доку `inflight`).
  const flying = inflight.get(domain);
  if (flying) return flying;

  const probe = opts.probe ?? defaultTlsProbe;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;

  // Никогда не reject'ится — весь смысл контракта «getCertificateInfo не
  // бросает» переехал сюда, чтобы присоединившийся читатель получал ровно то
  // же значение, а не унаследованное исключение.
  const flight = (async (): Promise<CertificateInfo> => {
    try {
      return buildInfo(domain, await probe(domain, timeoutMs), now);
    } catch {
      return {
        domain,
        ok: false,
        validTo: null,
        daysLeft: null,
        issuer: null,
        error: 'unreachable',
      };
    }
  })();

  inflight.set(domain, flight);
  const value = await flight;

  // Записываем результат ТОЛЬКО если полёт всё ещё «наш»: между стартом пробы
  // и её финишем домен могли привязать или отвязать, и
  // `invalidateCertificateCache` тогда выбросила эту запись из `inflight`
  // намеренно — сохранить её результат значило бы вернуть в кэш ровно то
  // устаревшее «недоступен», ради выбрасывания которого инвалидация и
  // существует (ревью fix-wave 1, I4).
  if (inflight.get(domain) === flight) {
    cache.set(domain, {
      expiresAt: now + (value.ok ? SUCCESS_CACHE_TTL_MS : ERROR_CACHE_TTL_MS),
      value,
    });
    inflight.delete(domain);
  }
  return value;
}

/** Every domain in parallel — one slow/unreachable host must not delay the rest. */
export async function certificatesForDomains(
  domains: string[],
  opts: CertificateCheckOpts = {},
): Promise<CertificateInfo[]> {
  return Promise.all(domains.map((domain) => getCertificateInfo(domain, opts)));
}

/**
 * Drops one domain's cached entry (review fix-wave 1, I4) — called from the
 * domain attach/detach write-paths in `routes/projects.ts` so the very next
 * `GET /:id/certificates` after either action does a fresh probe instead of
 * serving a stale `ERROR_CACHE_TTL_MS`-old "недоступен" (attach) or an
 * equally stale result for a domain that no longer belongs to this project
 * at all (detach). A no-op for a domain that was never probed.
 */
export function invalidateCertificateCache(domain: string): void {
  cache.delete(domain);
  // И летящую пробу тоже: она стартовала ДО привязки/отвязки, поэтому её
  // результат описывает уже не то состояние, о котором спросят дальше.
  // Выброшенный полёт свой результат в кэш не запишет (см. getCertificateInfo).
  inflight.delete(domain);
}

/** Test hook: clears the module-level cache so cases do not leak into each other. */
export function clearCertificateCache(): void {
  cache.clear();
  inflight.clear();
}
