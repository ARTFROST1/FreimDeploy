import { describe, it, expect } from 'vitest';
import { DEFAULT_REDIRECT_STATUS, isPermanentRedirect } from '@fd/shared';
import {
  applyCaddyConfig,
  isApexDomain,
  renderCaddyConfig,
  type CaddySite,
} from '../caddy-config.js';

// AUDIT T4.6 — apex detection must handle multi-part TLDs, not just "2 labels".
describe('isApexDomain', () => {
  it('treats a bare .com/.ru domain as apex', () => {
    expect(isApexDomain('example.com')).toBe(true);
    expect(isApexDomain('obrazz.ru')).toBe(true);
  });

  it('treats a subdomain as NOT apex', () => {
    expect(isApexDomain('app.example.com')).toBe(false);
    expect(isApexDomain('deep.app.example.com')).toBe(false);
  });

  it('handles multi-part TLDs (the bug): example.co.uk is apex', () => {
    expect(isApexDomain('example.co.uk')).toBe(true);
    expect(isApexDomain('shop.com.br')).toBe(true);
    expect(isApexDomain('app.example.co.uk')).toBe(false); // subdomain under a multi-part TLD
  });

  it('a www host is not itself an apex to redirect', () => {
    expect(isApexDomain('www.example.com')).toBe(false);
  });

  it('is case-insensitive and rejects single-label input', () => {
    expect(isApexDomain('Example.COM')).toBe(true);
    expect(isApexDomain('localhost')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Redirects between a project's own domains
// ---------------------------------------------------------------------------

function site(domain: string, extra: Partial<CaddySite> = {}): CaddySite {
  return {
    domain,
    kind: 'static',
    port: null,
    staticRoot: '/srv/frostdeploy/site/current/dist',
    extraRoutes: null,
    ...extra,
  };
}

/** Routes matching a host, in config order. */
function routesFor(config: Record<string, unknown>, host: string): Record<string, unknown>[] {
  const servers = (
    config as never as {
      apps: { http: { servers: { main: { routes: Record<string, unknown>[] } } } };
    }
  ).apps.http.servers.main.routes;
  return servers.filter((route) => {
    const match = route.match as { host?: string[] }[] | undefined;
    return match?.[0]?.host?.includes(host);
  });
}

function redirectOf(route: Record<string, unknown>) {
  const handle = route.handle as Record<string, unknown>[];
  const first = handle[0] as {
    handler: string;
    status_code?: number;
    headers?: Record<string, string[]>;
  };
  return first.handler === 'static_response'
    ? { status: first.status_code, location: first.headers?.Location?.[0] }
    : null;
}

describe('renderCaddyConfig — redirecting domains', () => {
  it('serves nothing from a redirecting host and preserves the path', () => {
    const config = renderCaddyConfig([
      site('example.com'),
      site('old.example.com', { redirectTo: 'example.com', redirectStatus: 308 }),
    ]);
    const [route] = routesFor(config, 'old.example.com');
    expect(redirectOf(route!)).toEqual({
      status: 308,
      location: 'https://example.com{http.request.uri}',
    });
    // no file_server / reverse_proxy anywhere on that host
    expect(JSON.stringify(route)).not.toContain('file_server');
  });

  it('uses the status the owner chose', () => {
    const config = renderCaddyConfig([
      site('example.com'),
      site('old.example.com', { redirectTo: 'example.com', redirectStatus: 302 }),
    ]);
    expect(redirectOf(routesFor(config, 'old.example.com')[0]!)?.status).toBe(302);
  });

  /**
   * QA F-43. The implicit hop is TEMPORARY: nobody chose it — we invent it — and
   * the owner revokes it simply by attaching `www` in its own right. A permanent
   * one would outlive that revocation inside every browser that already saw it.
   */
  it('still auto-redirects www when it is not a domain of its own, and temporarily', () => {
    const config = renderCaddyConfig([site('example.com')]);
    expect(redirectOf(routesFor(config, 'www.example.com')[0]!)).toEqual({
      status: DEFAULT_REDIRECT_STATUS,
      location: 'https://example.com{http.request.uri}',
    });
    expect(isPermanentRedirect(DEFAULT_REDIRECT_STATUS)).toBe(false);
  });

  it('falls back to the shared default when a redirecting host carries no status', () => {
    const config = renderCaddyConfig([
      site('example.com'),
      site('old.example', { redirectTo: 'example.com', redirectStatus: null }),
    ]);
    expect(redirectOf(routesFor(config, 'old.example')[0]!)?.status).toBe(DEFAULT_REDIRECT_STATUS);
    // …and the implicit www of that host inherits the same fallback.
    expect(redirectOf(routesFor(config, 'www.old.example')[0]!)?.status).toBe(
      DEFAULT_REDIRECT_STATUS,
    );
  });

  // The implicit www route is terminal and rendered first, so without this it
  // would swallow an explicitly attached www host and make it unreachable.
  it('does not auto-redirect www when www is attached in its own right', () => {
    const config = renderCaddyConfig([site('example.com'), site('www.example.com')]);
    const routes = routesFor(config, 'www.example.com');
    expect(routes).toHaveLength(1);
    expect(redirectOf(routes[0]!)).toBeNull();
  });

  it('lets an attached www redirect to the apex explicitly', () => {
    const config = renderCaddyConfig([
      site('example.com'),
      site('www.example.com', { redirectTo: 'example.com', redirectStatus: 301 }),
    ]);
    const routes = routesFor(config, 'www.example.com');
    expect(routes).toHaveLength(1);
    expect(redirectOf(routes[0]!)?.status).toBe(301);
  });

  /**
   * QA F-40. The implicit www route used to be rendered BELOW the early return
   * for a redirecting host, so an apex configured as a redirect got no www
   * route at all: `www.sfotk-ai.online` was not served anywhere on the live
   * host while the apex itself redirected correctly.
   */
  it('gives an apex that redirects a www route too', () => {
    const config = renderCaddyConfig([
      site('target.example.com'),
      site('old.example', { redirectTo: 'target.example.com', redirectStatus: 308 }),
    ]);
    expect(routesFor(config, 'www.old.example')).toHaveLength(1);
  });

  it('sends that www straight to the apex’s target, not through the apex', () => {
    // www → apex → target would be two hops and two round trips for no gain.
    const config = renderCaddyConfig([
      site('target.example.com'),
      site('old.example', { redirectTo: 'target.example.com', redirectStatus: 301 }),
    ]);
    expect(redirectOf(routesFor(config, 'www.old.example')[0]!)).toEqual({
      status: 301,
      location: 'https://target.example.com{http.request.uri}',
    });
  });

  it('still lets an explicitly attached www win over the implicit one on a redirecting apex', () => {
    const config = renderCaddyConfig([
      site('target.example.com'),
      site('old.example', { redirectTo: 'target.example.com', redirectStatus: 308 }),
      site('www.old.example', { redirectTo: 'target.example.com', redirectStatus: 302 }),
    ]);
    const routes = routesFor(config, 'www.old.example');
    expect(routes).toHaveLength(1);
    expect(redirectOf(routes[0]!)?.status).toBe(302);
  });
});

describe('renderCaddyConfig — authenticated panel proxy', () => {
  it('overwrites the internal credential only on the opted-in reverse proxy', () => {
    const token = 'a'.repeat(64);
    const config = renderCaddyConfig([
      site('panel.example.com', {
        kind: 'node',
        port: 9000,
        staticRoot: null,
        proxyAuthToken: token,
      }),
      site('app.example.com', { kind: 'node', port: 3000, staticRoot: null }),
    ]);

    expect(JSON.stringify(routesFor(config, 'panel.example.com'))).toContain(
      `\"X-Freim-Proxy-Auth\":[\"${token}\"]`,
    );
    expect(JSON.stringify(routesFor(config, 'app.example.com'))).not.toContain(
      'X-Freim-Proxy-Auth',
    );
  });
});

/**
 * Client-certificate policies.
 *
 * These assertions pin the exact JSON shape Caddy 2.11.4 accepts, verified
 * against a live instance. They are not stylistic: an earlier version emitted
 * `trusted_ca_certs_pem_files`, which Caddy rejects with `json: unknown field`,
 * and that failure aborts the load of the ENTIRE config — so switching mTLS on
 * would have taken down routing for every site on the host, not just the panel.
 */
describe('renderCaddyConfig — mTLS connection policies', () => {
  function policiesOf(config: Record<string, unknown>): Record<string, unknown>[] {
    const servers = (
      config as never as {
        apps: {
          http: { servers: { main: { tls_connection_policies?: Record<string, unknown>[] } } };
        };
      }
    ).apps.http.servers.main;
    return servers.tls_connection_policies ?? [];
  }

  it('emits no connection policies when no site requires a client cert', () => {
    expect(policiesOf(renderCaddyConfig([site('example.com')]))).toEqual([]);
  });

  it('uses `pem_files` for the CA pool, not `trusted_ca_certs_pem_files`', () => {
    const config = renderCaddyConfig([site('panel.example.com', { requireClientCert: true })]);
    const ca = (policiesOf(config)[0]!.client_authentication as { ca: Record<string, unknown> }).ca;

    expect(ca.provider).toBe('file');
    expect(ca).toHaveProperty('pem_files');
    expect(ca).not.toHaveProperty('trusted_ca_certs_pem_files');
  });

  it('adds the leaf verifier — without it revocation is impossible', () => {
    // The CA pool only proves a certificate was signed by us, and it keeps
    // proving that forever. The leaf allowlist is the only thing that can end a
    // stolen device's access.
    const config = renderCaddyConfig([site('panel.example.com', { requireClientCert: true })]);
    const auth = policiesOf(config)[0]!.client_authentication as {
      mode: string;
      verifiers: Array<{ verifier: string; leaf_certs_loaders: Array<{ loader: string }> }>;
    };

    expect(auth.mode).toBe('require_and_verify');
    expect(auth.verifiers[0]!.verifier).toBe('leaf');
    expect(auth.verifiers[0]!.leaf_certs_loaders[0]!.loader).toBe('file');
  });

  it('matches only the requesting host, and keeps a default policy for the rest', () => {
    // Omitting the trailing empty policy would apply require_and_verify to EVERY
    // SNI, taking the public sites down with the panel.
    const config = renderCaddyConfig([
      site('panel.example.com', { requireClientCert: true }),
      site('public.example.com'),
    ]);
    const policies = policiesOf(config);

    expect(policies).toHaveLength(2);
    expect(policies[0]!.match).toEqual({ sni: ['panel.example.com'] });
    expect(policies[1]).toEqual({});
  });
});

/**
 * Forced reload.
 *
 * Caddy skips a reload whose config it considers unchanged. The trust bundle is
 * referenced BY PATH from the config, so revoking a device changes the file while
 * leaving the JSON byte-identical — and the revoked certificate keeps working.
 * Confirmed against Caddy 2.11.4: a plain reload after revocation was logged as
 * "config is unchanged" and the revoked cert still authenticated.
 */
describe('applyCaddyConfig — cache revalidation', () => {
  function recordingExecutor() {
    const calls: string[] = [];
    return {
      calls,
      executor: {
        target: 'test-host',
        execShell: (cmd: string) => {
          calls.push(cmd);
          return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
        },
      } as never,
    };
  }

  it('forces a re-read when client certificates are configured', async () => {
    const { calls, executor } = recordingExecutor();
    const config = renderCaddyConfig([site('panel.example.com', { requireClientCert: true })]);

    await applyCaddyConfig(executor, config);

    expect(calls[0]).toContain('Cache-Control: must-revalidate');
  });

  it('does not force a re-read for ordinary config changes', async () => {
    // Every other change is fully described by the JSON, so the cheap no-op path
    // is correct there and avoids needless reload churn on each deploy.
    const { calls, executor } = recordingExecutor();

    await applyCaddyConfig(executor, renderCaddyConfig([site('example.com')]));

    expect(calls[0]).not.toContain('must-revalidate');
  });
});

/**
 * Caddy's admin API is a unix socket, not a TCP port.
 *
 * On localhost:2019 the admin API was reachable by any local process, and every
 * deployed customer app IS a local process. Demonstrated on the live host: an
 * `fd-*` service account read the entire production Caddy config over that port,
 * so it could equally have replaced it and taken over routing, TLS and
 * file_server roots for every site on the machine.
 */
describe('renderCaddyConfig — admin endpoint', () => {
  it('binds the admin API to a unix socket with an explicit mode', () => {
    // The |0660 suffix is load-bearing: without it Caddy creates the socket 0200
    // and even the panel cannot reach it (verified against Caddy 2.11.4).
    const admin = renderCaddyConfig([site('example.com')]).admin as { listen: string };

    expect(admin.listen).toMatch(/^unix\//);
    expect(admin.listen).toContain('|0660');
  });

  it('no longer exposes the admin API on a TCP port', () => {
    const admin = renderCaddyConfig([site('example.com')]).admin as { listen: string };
    expect(admin.listen).not.toContain('2019');
  });
});

/**
 * Detaching a domain must actually detach it.
 *
 * The config is a pure function of the site list and is applied with a whole-
 * config `POST /load`, so a domain the panel no longer knows about cannot
 * survive anywhere: not as a route, not as a TLS-managed name, not as an access
 * log. That is the property these tests pin down — it is what stops a renamed
 * or moved panel from being answered by the machine it used to live on.
 *
 * Caddy keeps the old certificate on disk, which is fine and deliberate: with no
 * route naming it, the handshake for that SNI fails outright (verified on the
 * live host after a domain switch) and the cached cert makes moving back cheap.
 */
describe('renderCaddyConfig — detaching a domain', () => {
  it('leaves no trace of a domain that is no longer in the site list', () => {
    const before = renderCaddyConfig([site('panel.old.example'), site('keep.example')]);
    expect(JSON.stringify(before)).toContain('panel.old.example');

    const after = renderCaddyConfig([site('keep.example')]);

    // Route, TLS-managed name, logger name and log file all go together.
    expect(JSON.stringify(after)).not.toContain('panel.old.example');
    expect(routesFor(after, 'panel.old.example')).toHaveLength(0);
    expect(JSON.stringify(after)).toContain('keep.example');
  });

  it('drops the implicit www redirect along with its apex', () => {
    // www.old.example exists only because old.example did. Detaching the apex
    // must not strand a route that still answers for the old world.
    const after = renderCaddyConfig([site('keep.example')]);

    expect(routesFor(after, 'www.old.example')).toHaveLength(0);
  });

  it('stops requiring a client certificate for a detached panel host', () => {
    // Stale SNI in a connection policy is worse than a stale route: it fails the
    // handshake for a name this server no longer owns.
    const after = renderCaddyConfig([site('keep.example')]);
    const server = (
      after as never as {
        apps: { http: { servers: { main: { tls_connection_policies?: unknown[] } } } };
      }
    ).apps.http.servers.main;

    expect(server.tls_connection_policies).toBeUndefined();
  });

  it('renders nothing but the scaffolding when every domain is detached', () => {
    const empty = renderCaddyConfig([]);
    const server = (
      empty as never as {
        apps: { http: { servers: { main: { routes: unknown[]; logs: unknown } } } };
      }
    ).apps.http.servers.main;

    expect(server.routes).toEqual([]);
    expect(server.logs).toEqual({ logger_names: {} });
  });
});

// ---------------------------------------------------------------------------
// Access-log per site (task П5, ROADMAP §3.5) — the daily traffic job reads
// this exact file by SSH tail (server/src/services/traffic-service.ts), so
// the path/roll values here are a contract, not cosmetics.
// ---------------------------------------------------------------------------
describe('renderCaddyConfig — access log per site', () => {
  function loggerFor(config: Record<string, unknown>, domain: string) {
    const logs = (
      config as never as {
        logging: {
          logs: Record<string, { writer: Record<string, unknown>; encoder: unknown }>;
        };
        apps: { http: { servers: { main: { logs: { logger_names: Record<string, string> } } } } };
      }
    ).logging.logs;
    const server = (
      config as never as {
        apps: { http: { servers: { main: { logs: { logger_names: Record<string, string> } } } } };
      }
    ).apps.http.servers.main;
    const key = server.logs.logger_names[domain]!;
    return logs[key]!;
  }

  it('writes each site to /var/log/caddy/access-<slug>.log, rolled 10mb/3, mode 0640, JSON-encoded', () => {
    const config = renderCaddyConfig([site('example.com')]);
    const logger = loggerFor(config, 'example.com');

    expect(logger.writer).toEqual({
      output: 'file',
      filename: '/var/log/caddy/access-example-com.log',
      roll_size_mb: 10,
      roll_keep: 3,
      mode: '0640',
    });
    expect(logger.encoder).toEqual({ format: 'json' });
  });

  it('gives every site its own logger, keyed by sanitized domain', () => {
    const config = renderCaddyConfig([site('a.example'), site('b.example')]);

    expect(loggerFor(config, 'a.example').writer).toMatchObject({
      filename: '/var/log/caddy/access-a-example.log',
    });
    expect(loggerFor(config, 'b.example').writer).toMatchObject({
      filename: '/var/log/caddy/access-b-example.log',
    });
  });
});

/**
 * Every managed host must be reachable over TLS only.
 *
 * The server used to listen on `:80` alongside `:443`. Caddy still logged
 * "enabling automatic HTTP->HTTPS redirects" — but its redirect routes are
 * appended AFTER ours, and every site route matches on host alone and is
 * `terminal: true`. So on port 80 the site route won and Caddy served the site
 * in the clear: the panel's login form, session cookies and every customer site
 * went out unencrypted to anyone who spoke plain HTTP. Only hosts that were NOT
 * in the config got the 308, which is why the hole never showed up in casual
 * testing.
 *
 * Measured against Caddy 2.11.4 (the deployed version), same routes, only the
 * listen list differing:
 *   listen [":80", ":443"] → GET http://host = 200, site body in the clear
 *   listen [":443"]        → GET http://host = 308 → https://host
 *
 * Dropping the HTTP port does not lose anything: Caddy binds it itself for the
 * redirect server, and that server also answers ACME HTTP-01 challenges.
 */
describe('renderCaddyConfig — no plaintext HTTP', () => {
  function listenOf(config: Record<string, unknown>): string[] {
    return (config as never as { apps: { http: { servers: { main: { listen: string[] } } } } }).apps
      .http.servers.main.listen;
  }

  it('never listens on the plain HTTP port', () => {
    expect(listenOf(renderCaddyConfig([site('example.com')]))).toEqual([':443']);
  });

  it('keeps HTTPS-only even with many sites, redirects and mTLS in play', () => {
    const config = renderCaddyConfig([
      site('example.com'),
      site('old.example.com', { redirectTo: 'example.com' }),
      site('panel.example.com', { requireClientCert: true }),
      site('app.example.com', { kind: 'node', port: 9000, staticRoot: null }),
    ]);

    expect(listenOf(config)).not.toContain(':80');
  });

  it('leaves no route able to answer on port 80', () => {
    // Belt and braces: a future `listen` regression is caught above, but an
    // explicit `:80` inside a route matcher would reopen the same hole.
    const config = renderCaddyConfig([site('example.com'), site('app.example.com')]);
    const routes = (
      config as never as {
        apps: { http: { servers: { main: { routes: { match?: { host?: string[] }[] }[] } } } };
      }
    ).apps.http.servers.main.routes;

    for (const route of routes) {
      for (const host of route.match?.[0]?.host ?? []) {
        expect(host).not.toContain(':80');
      }
    }
  });
});

describe('applyCaddyConfig — transport', () => {
  function recordingExecutor() {
    const calls: string[] = [];
    return {
      calls,
      executor: {
        target: 'test-host',
        execShell: (cmd: string) => {
          calls.push(cmd);
          return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
        },
      } as never,
    };
  }

  it('prefers the socket but keeps a TCP fallback, decided on the target', () => {
    // A fleet migrates one host at a time and this code drives all of them: a
    // host still on :2019 has no socket, a migrated host has no :2019. Testing on
    // the target is the only check correct for both, so rollout order stops
    // mattering.
    const { calls, executor } = recordingExecutor();
    void applyCaddyConfig(executor, renderCaddyConfig([site('example.com')]));

    expect(calls[0]).toContain('if [ -S /run/caddy/admin.sock ]');
    expect(calls[0]).toContain('--unix-socket /run/caddy/admin.sock');
    expect(calls[0]).toContain('http://localhost:2019/load');
  });

  /**
   * QA E-6/F-30 (живой прогон 30.08.2026). Caddy отвергает конфиг ЦЕЛИКОМ,
   * если хоть один лог-файл не открывается, и называет точную причину:
   * «open /var/log/caddy/access-<slug>.log: permission denied». Стоявший здесь
   * `curl -sf` выбрасывал и тело (`-f`), и свой stderr (`-s`) — измерено на
   * стенде: exit 22, обе трубы пусты. Владелец получал «Caddy config load
   * failed on <host>: » — двоеточие, за которым ничего.
   */
  it('доносит причину отказа, а не только код выхода (E-6/F-30)', () => {
    const { calls, executor } = recordingExecutor();
    void applyCaddyConfig(executor, renderCaddyConfig([site('example.com')]));

    // -f выбросил бы тело ответа — единственное место, где написана причина.
    expect(calls[0]).not.toContain('curl -sf');
    expect(calls[0]).toContain("-w '%{http_code}'");
    // Тело доезжает до stderr, откуда его читает applyCaddyConfig.
    expect(calls[0]).toContain('cat "$body" >&2');
    expect(calls[0]).toContain('exit 1');
  });

  /**
   * Локальный исполнитель зовёт `bash -c`, а удалённый уходит в login-шелл
   * root'а на ЧУЖОМ сервере — тот не обязан быть bash. Поэтому в команде не
   * должно быть башизмов: ANSI-C кавычек `$'…'` и подстрок `${x%…}`/`${x##…}`.
   */
  it('обходится без башизмов — удалённый шелл не обязан быть bash', () => {
    const { calls, executor } = recordingExecutor();
    void applyCaddyConfig(executor, renderCaddyConfig([site('example.com')]));

    expect(calls[0]).not.toMatch(/\$'/);
    expect(calls[0]).not.toMatch(/\$\{[A-Za-z_][A-Za-z0-9_]*[#%]/);
  });

  it('still forces revalidation over the socket when client certs are configured', () => {
    const { calls, executor } = recordingExecutor();
    void applyCaddyConfig(
      executor,
      renderCaddyConfig([site('panel.example.com', { requireClientCert: true })]),
    );

    expect(calls[0]).toContain('Cache-Control: must-revalidate');
    expect(calls[0]).toContain('--unix-socket');
  });
});

// ---------------------------------------------------------------------------
// assets: an SSR project's own static output, served off disk with a real
// Cache-Control instead of through Node with max-age=0.
// ---------------------------------------------------------------------------

/** The subroutes of a host's single route, in order. */
function subroutesFor(config: Record<string, unknown>, host: string) {
  const route = routesFor(config, host)[0]!;
  const handle = route.handle as Array<{ handler: string; routes?: unknown[] }>;
  expect(handle[0]!.handler).toBe('subroute');
  return handle[0]!.routes as Array<{
    match?: Array<{ path?: string[] }>;
    handle: Array<Record<string, unknown>>;
  }>;
}

const nodeSite = (extra: Partial<CaddySite> = {}): CaddySite =>
  site('les-mubles.ru', { kind: 'node', port: 4301, staticRoot: null, ...extra });

const ASSETS = {
  root: '/srv/frostdeploy/les-mubles/current/dist/client',
  paths: ['/_astro/*'],
  cacheControl: 'public, max-age=31536000, immutable',
  fallback: 'proxy' as const,
};

describe('renderCaddyConfig — assets served off disk', () => {
  it('renders the asset route BEFORE the proxy, matched on the declared paths', () => {
    const config = renderCaddyConfig([nodeSite({ assets: ASSETS })]);
    const subroutes = subroutesFor(config, 'les-mubles.ru');

    // [0] shared middleware, [1] assets, [2] the app.
    expect(subroutes).toHaveLength(3);
    // Матч не только по пути, но и по НАЛИЧИЮ файла: промах обязан не
    // совпасть с этим маршрутом и уйти приложению чистым (DOM-F2).
    expect(subroutes[1]!.match).toEqual([
      {
        path: ['/_astro/*'],
        file: {
          root: '/srv/frostdeploy/les-mubles/current/dist/client',
          try_files: ['{http.request.uri.path}'],
        },
      },
    ]);
    expect(subroutes[1]!.handle.map((h) => h.handler)).toEqual(['headers', 'file_server']);
    expect(subroutes[2]!.handle.map((h) => h.handler)).toEqual(['reverse_proxy']);
  });

  it('sets the Cache-Control header and the file_server root', () => {
    const config = renderCaddyConfig([nodeSite({ assets: ASSETS })]);
    const [headers, fileServer] = subroutesFor(config, 'les-mubles.ru')[1]!.handle as [
      { response: { set: Record<string, string[]>; deferred?: boolean } },
      { root: string; pass_thru?: boolean },
    ];

    expect(headers.response.set['Cache-Control']).toEqual(['public, max-age=31536000, immutable']);
    expect(fileServer.root).toBe('/srv/frostdeploy/les-mubles/current/dist/client');
    // `pass_thru` больше не нужен: промах отсекает матчер `file` выше (DOM-F2).
    expect(fileServer.pass_thru).toBeUndefined();
    /**
     * И этот заголовок ОБЯЗАН остаться неотложенным — в отличие от блока
     * безопасности (DOM-F1). Замер на Caddy 2.11.4: с `deferred` наш
     * `immutable` ЗАМЕНЯЕТ `no-store` приложения на ответе, который до
     * приложения всё-таки дошёл, — то есть ровно та поломка, от которой
     * маршрут и защищают, только надёжнее.
     */
    expect(headers.response.deferred).toBeUndefined();
  });

  // The reason `fallback: 'proxy'` is the default: a path the app also serves
  // must keep working when the file is not on disk.
  it("fallback '404' отвечает сам, а не пропускает дальше", () => {
    const config = renderCaddyConfig([nodeSite({ assets: { ...ASSETS, fallback: '404' } })]);
    const subroute = subroutesFor(config, 'les-mubles.ru')[1]!;
    // Матчер `file` тут НЕ ставится: промах обязан закончиться здесь 404-м, а
    // не уйти приложению, — иначе `'404'` перестало бы отличаться от `'proxy'`.
    expect(subroute.match).toEqual([{ path: ['/_astro/*'] }]);
    expect((subroute.handle[1] as { pass_thru?: boolean }).pass_thru).toBeUndefined();
  });

  // Compression and the blanket security headers are middleware — splitting the
  // subroute must not leave assets uncompressed or without HSTS/nosniff, which
  // is exactly what putting them below file_server would have done.
  it('keeps encode + security headers in front of BOTH the assets and the app', () => {
    const config = renderCaddyConfig([nodeSite({ assets: ASSETS })]);
    const middleware = subroutesFor(config, 'les-mubles.ru')[0]!;

    expect(middleware.match).toBeUndefined(); // matches everything
    expect(middleware.handle.map((h) => h.handler)).toEqual(['headers', 'request_body', 'encode']);
    const secure = middleware.handle[0] as { response: { set: Record<string, string[]> } };
    expect(secure.response.set['Strict-Transport-Security']).toBeTruthy();
  });

  // Acceptance criteria §7.4: a node project WITHOUT assets renders exactly the
  // config it rendered before this feature existed — one flat subroute.
  it('a node site without assets renders the single unchanged subroute', () => {
    const subroutes = subroutesFor(renderCaddyConfig([nodeSite()]), 'les-mubles.ru');
    expect(subroutes).toHaveLength(1);
    expect(subroutes[0]!.match).toBeUndefined();
    expect(subroutes[0]!.handle.map((h) => h.handler)).toEqual([
      'headers',
      'request_body',
      'encode',
      'reverse_proxy',
    ]);
  });

  // Acceptance criteria §7.3. A static site is already served off disk; an
  // assets block on one is meaningless and must not reshape its config.
  it('a static site ignores an assets block entirely (byte-identical config)', () => {
    const withAssets = renderCaddyConfig([site('shop.example.com', { assets: ASSETS })]);
    const without = renderCaddyConfig([site('shop.example.com')]);
    expect(JSON.stringify(withAssets)).toBe(JSON.stringify(without));
  });

  // §8.8: хешированная сборка живёт год, нехешированные картинки — недели со
  // stale-while-revalidate. До правки заголовок был один на весь блок, и
  // `/images/*` приходилось оставлять на Node с max-age=0.
  it('рендерит по субмаршруту на правило, в порядке файла', () => {
    const config = renderCaddyConfig([
      nodeSite({
        assets: {
          ...ASSETS,
          rules: [
            {
              paths: ['/images/*', '/og/*'],
              cacheControl: 'public, max-age=2592000, stale-while-revalidate=86400',
              fallback: '404',
            },
          ],
        },
      }),
    ]);
    const subroutes = subroutesFor(config, 'les-mubles.ru');

    // [0] middleware, [1] первое правило, [2] второе, [3] приложение.
    expect(subroutes).toHaveLength(4);
    // Первое правило — `proxy` по умолчанию, значит матчится по наличию файла;
    // второе объявлено `'404'` и матчится только по пути (DOM-F2).
    expect(subroutes[1]!.match).toEqual([
      {
        path: ['/_astro/*'],
        file: {
          root: '/srv/frostdeploy/les-mubles/current/dist/client',
          try_files: ['{http.request.uri.path}'],
        },
      },
    ]);
    expect(subroutes[2]!.match).toEqual([{ path: ['/images/*', '/og/*'] }]);
    expect(subroutes[3]!.handle.map((h) => h.handler)).toEqual(['reverse_proxy']);

    const [headers, fileServer] = subroutes[2]!.handle as [
      { response: { set: Record<string, string[]> } },
      { root: string; pass_thru: boolean },
    ];
    expect(headers.response.set['Cache-Control']).toEqual([
      'public, max-age=2592000, stale-while-revalidate=86400',
    ]);
    // Корень один на весь блок — правила делят каталог, различаются заголовком.
    expect(fileServer.root).toBe(ASSETS.root);
    // `'404'`: промах заканчивается здесь — ни матчера `file`, ни `pass_thru`.
    expect(fileServer.pass_thru).toBeUndefined();
  });

  // Обратная совместимость рендера: блок без `rules` обязан давать тот же JSON,
  // что и до §8.8.
  it('блок из одного правила рендерится байт-в-байт как раньше', () => {
    const withRulesKey = renderCaddyConfig([nodeSite({ assets: { ...ASSETS, rules: [] } })]);
    const plain = renderCaddyConfig([nodeSite({ assets: ASSETS })]);
    expect(JSON.stringify(withRulesKey)).toBe(JSON.stringify(plain));
  });

  // A redirecting host serves nothing of its own — including no assets.
  it('a redirecting domain renders no asset route', () => {
    const config = renderCaddyConfig([
      nodeSite({ domain: 'old.example.com', redirectTo: 'new.example.com', assets: ASSETS }),
    ]);
    const route = routesFor(config, 'old.example.com')[0]!;
    expect(JSON.stringify(route)).not.toContain('file_server');
  });
});

// CMS-F3 (2026-08-17): волна хардининга (AUDIT H-8, rc.19) поставила
// X-Frame-Options: DENY на КАЖДЫЙ хост — и молча убила iframe редактора
// CMS-портала («refused to connect»): сайт клиента отказывается рендериться
// внутри cms.<домен>. XFO не умеет allowlist, поэтому для сайтов с
// CMS-клиентом DENY заменяется на CSP frame-ancestors с origin портала —
// строго два разрешённых origin, кликджекинг-защита сохраняется.
describe('renderCaddyConfig — frameAncestors (iframe CMS-редактора)', () => {
  function headersOf(config: Record<string, unknown>, host: string) {
    const route = routesFor(config, host)[0]!;
    const handle = route.handle as Array<{ handler: string; routes?: unknown[] }>;
    const sub = handle[0]!.routes as Array<{ handle: Array<Record<string, unknown>> }>;
    const first = sub[0]!.handle[0] as {
      handler: string;
      response: { set: Record<string, string[]> };
    };
    expect(first.handler).toBe('headers');
    return first.response.set;
  }

  it('добавляет origin портала к разрешённым для сайта с CMS-клиентом', () => {
    const config = renderCaddyConfig([
      site('shop.example.com', { frameAncestors: ['https://cms.example.com'] }),
    ]);
    const headers = headersOf(config, 'shop.example.com');
    expect(headers['X-Frame-Options']).toBeUndefined();
    const csp = headers['Content-Security-Policy']![0]!;
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain('https://cms.example.com');
    // Остальной хардининг не тронут.
    expect(headers['Strict-Transport-Security']).toBeTruthy();
    expect(headers['X-Content-Type-Options']).toEqual(['nosniff']);
  });

  // Карты кликов и скроллинга открывают ЖИВОЙ сайт во фрейме интерфейса
  // Метрики. XFO DENY резал фрейм молча, и все три отчёта показывали пустоту
  // (les-mubles.pro, 24.08.2026) — поэтому домены Метрики разрешены КАЖДОМУ
  // сайту платформы, а не только тем, кто купил CMS.
  it('разрешает фрейминг Метрике даже без CMS-клиента', () => {
    const headers = headersOf(renderCaddyConfig([site('shop.example.com')]), 'shop.example.com');
    // XFO обязан быть снят: браузеры дают ему приоритет над frame-ancestors,
    // и оставленный DENY превратил бы CSP в no-op.
    expect(headers['X-Frame-Options']).toBeUndefined();
    const csp = headers['Content-Security-Policy']![0]!;
    expect(csp).toContain('https://metrika.yandex.ru');
    expect(csp).toContain('https://metrica.yandex.com');
    expect(csp).toContain('https://analytics.yandex.kz');
    // Портала в списке нет — CMS-клиент проекту не выдан.
    expect(csp).not.toContain('cms.');
  });

  it('не пускает во фрейм произвольный чужой origin', () => {
    const headers = headersOf(renderCaddyConfig([site('shop.example.com')]), 'shop.example.com');
    const csp = headers['Content-Security-Policy']![0]!;
    expect(csp).not.toContain('*');
    expect(csp).not.toContain('evil.example.com');
    // Разрешены только 'self', домены Метрики и (для CMS-проектов) портал.
    const allowed = csp.replace("frame-ancestors 'self' ", '').split(' ');
    expect(allowed.every((o) => o.startsWith('https://'))).toBe(true);
  });

  // Панель и CMS-портал — мишень кликджекинга, а не витрина: там сессия
  // оператора и клиента. Метрике их фреймить незачем, поэтому blanket DENY
  // на них остаётся.
  it('системным хостам (панель, портал) фрейминг запрещён полностью', () => {
    const headers = headersOf(
      renderCaddyConfig([site('panel.example.com', { systemHost: true })]),
      'panel.example.com',
    );
    expect(headers['X-Frame-Options']).toEqual(['DENY']);
    expect(headers['Content-Security-Policy']).toBeUndefined();
  });

  it('node-сайт с assets получает frame-ancestors в общем header-middleware', () => {
    const config = renderCaddyConfig([
      nodeSite({ assets: ASSETS, frameAncestors: ['https://cms.example.com'] }),
    ]);
    const middleware = subroutesFor(config, 'les-mubles.ru')[0]!;
    const secure = middleware.handle[0] as { response: { set: Record<string, string[]> } };
    expect(secure.response.set['X-Frame-Options']).toBeUndefined();
    const csp = secure.response.set['Content-Security-Policy']![0]!;
    expect(csp).toContain('https://cms.example.com');
    expect(csp).toContain('https://metrika.yandex.ru');
  });
});

/**
 * DOM-F1 (2026-09-05). Заголовки безопасности рендерились операцией `set`, но
 * Caddy применяет операции над ОТВЕТНЫМИ заголовками сразу — до того как ответ
 * существует, — если не сказать `deferred`. Он писал их в пустую карту, а
 * `reverse_proxy` потом ДОКЛАДЫВАЛ туда заголовки приложения: наружу уходило
 * два значения одного заголовка вместо замены.
 *
 * Замер на изолированном Caddy 2.11.4 (стенд 157): апстрим отдаёт
 * `X-Frame-Options: SAMEORIGIN`, мы ставим `DENY` — приходят ОБА; с `deferred`
 * приходит один `DENY`. Браузеры считают конфликтующий XFO недействительным,
 * то есть у панели (её CSP не несёт `frame-ancestors`) защита от кликджекинга
 * пропадала целиком.
 *
 * Проверяется на КАЖДОЙ форме сайта: дефект жил в общей цепочке обработчиков,
 * и достаточно одной ветки без флага, чтобы он вернулся ровно там.
 */
describe('renderCaddyConfig — заголовки заменяют, а не докладываются (DOM-F1)', () => {
  function headerHandlers(config: Record<string, unknown>, host: string) {
    const out: Array<Record<string, unknown>> = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      if (obj.handler === 'headers' && obj.response)
        out.push(obj.response as Record<string, unknown>);
      Object.values(obj).forEach(walk);
    };
    walk(routesFor(config, host));
    return out;
  }

  /** Блок безопасности узнаётся по HSTS: он есть только у него. */
  function securityResponses(config: Record<string, unknown>, host: string) {
    return headerHandlers(config, host).filter(
      (r) => (r.set as Record<string, unknown>)['Strict-Transport-Security'],
    );
  }

  it.each([
    ['статика', () => renderCaddyConfig([site('shop.example.com')])],
    ['node', () => renderCaddyConfig([nodeSite({ domain: 'shop.example.com' })])],
    [
      'node с assets',
      () => renderCaddyConfig([nodeSite({ domain: 'shop.example.com', assets: ASSETS })]),
    ],
    [
      'системный хост',
      () => renderCaddyConfig([nodeSite({ domain: 'shop.example.com', systemHost: true })]),
    ],
  ])('%s: блок безопасности отложен', (_name, build) => {
    const responses = securityResponses(build(), 'shop.example.com');
    expect(responses.length).toBeGreaterThan(0);
    for (const response of responses) {
      expect(response.deferred).toBe(true);
    }
  });

  /**
   * Обратная сторона того же замера. `Cache-Control` у ассетов отложенным быть
   * НЕ должен: тогда он заменил бы `Cache-Control` приложения на ответе,
   * который до приложения дошёл, — и живая страница получила бы год
   * неизменяемого кэша. Отсекать промах — работа матчера `file` (DOM-F2), а не
   * порядка применения заголовков.
   */
  it('Cache-Control ассетов, наоборот, не откладывается', () => {
    const responses = headerHandlers(
      renderCaddyConfig([nodeSite({ domain: 'shop.example.com', assets: ASSETS })]),
      'shop.example.com',
    ).filter((r) => (r.set as Record<string, unknown>)['Cache-Control']);
    expect(responses).toHaveLength(1);
    expect(responses[0]!.deferred).toBeUndefined();
  });

  /**
   * Вторая половина того же дефекта: `delete` тоже применялся к пустой карте,
   * поэтому `Server` АПСТРИМА наружу уходил (свой, каддиевский, удалялся — он
   * ставится рано). Клиентское node-приложение сообщало, на чём написано.
   */
  it('Server удаляется тем же отложенным проходом', () => {
    const [response] = headerHandlers(
      renderCaddyConfig([nodeSite({ domain: 'shop.example.com' })]),
      'shop.example.com',
    );
    expect(response!.delete).toEqual(['Server']);
    expect(response!.deferred).toBe(true);
  });
});

/**
 * Закрытие технических адресов от поиска (§3.66, боевой повод —
 * creative-solution.ru 21.09.2026).
 *
 * Заголовком, а не `robots.txt`: файл лежит в сборке чужого сайта и относится
 * к хосту целиком, а закрыть надо ровно один адрес из нескольких, которыми
 * отвечает один и тот же сайт.
 */
describe('X-Robots-Tag на технических адресах', () => {
  function headersOf(config: Record<string, unknown>, host: string) {
    const route = routesFor(config, host)[0]!;
    const sub = (route.handle as Record<string, unknown>[])[0] as {
      routes: { handle: Record<string, unknown>[] }[];
    };
    const all = sub.routes.flatMap((r) => r.handle).filter((h) => h.handler === 'headers');
    return (all[0] as { response: { set: Record<string, string[]> } }).response.set;
  }

  it('сайт с noindex получает заголовок, обычный — нет', () => {
    const config = renderCaddyConfig([
      site('shop.creative-solution.ru', { noindex: true }),
      site('shop.ru'),
    ]);

    expect(headersOf(config, 'shop.creative-solution.ru')['X-Robots-Tag']).toEqual([
      'noindex, nofollow',
    ]);
    expect(headersOf(config, 'shop.ru')['X-Robots-Tag']).toBeUndefined();
  });

  it('заголовок не вытесняет остальную защиту хоста', () => {
    const config = renderCaddyConfig([site('shop.creative-solution.ru', { noindex: true })]);
    const set = headersOf(config, 'shop.creative-solution.ru');

    expect(set['Strict-Transport-Security']).toBeDefined();
    expect(set['X-Content-Type-Options']).toEqual(['nosniff']);
  });
});
