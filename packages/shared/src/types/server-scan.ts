/**
 * Read-only server scan (pre-flight inventory). Produced by the panel before
 * it writes anything to a server, so it can (a) recommend an ownership profile
 * and (b) refuse `owner` mode on a machine that already runs someone else's
 * production. Every command behind this is strictly read-only.
 */

/**
 * How the panel relates to a server. See doc/V2-PLAN.md §13. 'guest' is
 * retired (2026-08-13): kept only for pre-existing rows, no new guest servers.
 */
export type ServerProfile = 'owner' | 'guest';

export type ControlPanelKind =
  | 'fastpanel'
  | 'ispmanager'
  | 'plesk'
  | 'cpanel'
  | 'aapanel'
  | 'cyberpanel'
  | 'none';

export type WebServerKind = 'nginx' | 'caddy' | 'apache' | 'none' | 'unknown';

export type FirewallKind = 'ufw' | 'firewalld' | 'iptables' | 'none' | 'unknown';

export interface PortListener {
  /** Listen address, e.g. '0.0.0.0', '*', '127.0.0.1', '[::]' */
  address: string;
  port: number;
  /** Process name if visible (needs root on the far side), else null */
  process: string | null;
}

export interface ServerScan {
  scannedAt: string;
  os: { pretty: string | null; systemd: boolean };
  /** TCP listeners found via `ss`/`netstat` */
  ports: PortListener[];
  webServer: {
    kind: WebServerKind;
    version: string | null;
    /** Something is listening on :80 / :443 (any address) */
    owns80: boolean;
    owns443: boolean;
  };
  firewall: { kind: FirewallKind; active: boolean; summary: string | null };
  controlPanel: {
    kind: ControlPanelKind;
    /** Filesystem paths / processes that gave the panel away */
    evidence: string[];
  };
  tooling: {
    node: string | null;
    npm: string | null;
    pnpm: string | null;
    git: string | null;
    rsync: string | null;
    curl: string | null;
  };
  /** Non-system login users (uid 1000..65533) with home dirs — the hoster's per-domain users */
  users: { name: string; home: string }[];
  /** Whether our SSH user can sudo without a password prompt */
  sudo: { nonInteractive: boolean };
  /**
   * True when our own footprint (/srv/frostdeploy) is present — i.e. this
   * server was bootstrapped by us, so a Caddy on :80/:443 is OURS, not a
   * foreign web server. Distinguishes our substrate from a hoster's Caddy
   * (AUDIT T3.11).
   */
  managedByUs: boolean;
  recommendation: ProfileRecommendation;
}

export interface ProfileRecommendation {
  profile: ServerProfile;
  /** True = `owner` is unsafe here and must be blocked in the UI */
  ownerBlocked: boolean;
  /** Human-readable reasons (RU), shown to the owner on the add-server screen */
  reasons: string[];
}
