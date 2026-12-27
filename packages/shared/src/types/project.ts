export type ProjectStatus = 'created' | 'active' | 'deploying' | 'error' | 'stopped';

/**
 * static — pure files behind Caddy file_server: no port, no systemd unit.
 * node   — any long-running process (Astro SSR/hybrid, Express, Next...).
 */
export type ProjectKind = 'static' | 'node';

/** systemd is the only implemented runtime; docker is reserved for the future. */
export type ProjectRuntime = 'systemd' | 'docker';

/**
 * Language/process runtime the project's code runs under. Distinct from
 * {@link ProjectRuntime} above (systemd|docker execution mechanism) — this is
 * the DB row's `appRuntime` column (doc/superpowers/specs/
 * 2026-07-24-multiservice-projects-design.md §5). null on rows that predate
 * the column (Task 1.7 migration); resolveDeployConfig falls back to
 * kind-derived static/node in that case.
 */
export type ProjectAppRuntime = 'static' | 'node' | 'python';

/** web = long-running server (has a port/domain); worker = background process, neither. */
export type ProjectRole = 'web' | 'worker';

export type Framework =
  | 'astro-ssr'
  | 'astro-static'
  | 'nextjs'
  | 'nuxt'
  | 'sveltekit'
  | 'remix'
  | 'express'
  | 'fastify'
  | 'koa'
  | 'nestjs'
  | 'static';

export interface Project {
  id: string;
  name: string;
  serverId: string;
  clientId: string | null;
  repoUrl: string;
  branch: string;
  domain: string | null;
  kind: ProjectKind;
  runtime: ProjectRuntime;
  /** null on rows created before Task 1.7's migration */
  appRuntime: ProjectAppRuntime | null;
  role: ProjectRole;
  /** null for kind=static */
  port: number | null;
  framework: Framework | null;
  buildCmd: string | null;
  startCmd: string | null;
  outputDir: string | null;
  rootDir: string | null;
  /** Base dir on the target server: <baseDir>/{src,releases,current,shared,logs} */
  baseDir: string;
  /**
   * GUEST only: foreign docroot the built site is rsync'd into (else null).
   * @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only.
   */
  deployTarget: string | null;
  serviceName: string;
  currentSha: string | null;
  /** Extra Caddyfile fragment (redirects, headers) merged into the site route */
  caddyExtra: string | null;
  extraPath: string | null;
  /** Per-site unix user (fd-<name>) the service runs as on owner servers; null = legacy shared user */
  unixUser: string | null;
  runUser: string | null;
  limitNofile: number | null;
  /** systemd MemoryMax (e.g. "512M"); null = unlimited */
  memMax: string | null;
  /** systemd CPUQuota (e.g. "50%"); null = unlimited */
  cpuQuota: string | null;
  /** true once an admin has issued a client-portal API key for this project */
  hasPortalAccess: boolean;
  /** Off by default — a webhook POST is rejected unless this is true (task П1). */
  autoDeploy: boolean;
  /** null = the webhook deploys pushes to `branch` (this same row); set = filter to one branch. */
  autoDeployBranch: string | null;
  /** true once an admin has issued a git-push webhook secret for this project. */
  hasWebhookSecret: boolean;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}
