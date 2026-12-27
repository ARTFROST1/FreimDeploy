/**
 * API-facing types for site observability (task П5, ROADMAP §3.3/§3.5):
 * live TLS certificate checks and the daily Caddy access-log aggregate.
 * Keep this file in lockstep with `packages/db/src/schema/traffic-stats.ts`
 * by hand — no codegen (docs/map/db.md invariant 4).
 */

export interface TopPath {
  path: string;
  count: number;
}

/** One row from `traffic_stats`, as returned by the API. */
export interface TrafficStats {
  day: string;
  projectId: string;
  serviceId: string | null;
  requests: number;
  bytesOut: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  topPaths: TopPath[];
}

/**
 * Live TLS handshake result for one bound domain (`node:tls.connect`,
 * `server/src/services/cert-service.ts`). `ok: false` covers both an
 * unreachable host (`error: 'unreachable'`) and a reachable one whose
 * certificate could not be read.
 */
export interface CertificateInfo {
  domain: string;
  ok: boolean;
  /** Certificate's `notAfter`, ISO-ish string as reported by the peer cert. */
  validTo: string | null;
  /** `Math.floor((validTo - now) / day)`; negative once expired. */
  daysLeft: number | null;
  issuer: string | null;
  error?: string;
}
