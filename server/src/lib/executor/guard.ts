import type { Executor, ExecOpts, ExecResult } from './types';

/**
 * ⛔ RETIRED (owner decision 2026-08-13): guest mode will never be used. The
 * guard is kept only so existing guest rows keep working — do NOT extend it
 * and do NOT adapt new features to it. Candidate for full removal.
 *
 * Layer-3 safety guard for GUEST servers (doc/V2-PLAN.md §13.2).
 *
 * A guest server runs someone else's production (e.g. FASTPANEL). The panel
 * must NEVER touch its web server, firewall, users, or system config. The real
 * protections are operational (least-privilege SSH user — layer 1) and
 * structural (the guest pipeline simply never calls owner code — layer 2).
 * This wrapper is the belt-and-suspenders: if any errant code path tries an
 * owner operation against a guest executor, it throws instead of running.
 *
 * It blocks only MUTATING operations. Read-only introspection (the scanner and
 * health-check: systemctl is-active, ufw status, caddy version, nginx -v, ss,
 * pgrep, getent) must pass — an earlier version matched the bare binary names
 * and bricked scan/check for every guest server (AUDIT T1.4).
 *
 * The guest deploy write path (build on control plane → rsyncPush into the
 * docroot) does not run commands on the guest at all; it is hardened
 * separately (rsync -s + validateDocroot), so it intentionally sits outside
 * this command guard.
 */

/** @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only. */
export class GuestGuardError extends Error {
  constructor(operation: string) {
    super(
      `Blocked on a guest server: "${operation}". In guest mode the panel only ` +
        `places files — it must not touch the web server, firewall, or system config.`,
    );
    this.name = 'GuestGuardError';
  }
}

// Commands that MUTATE shared/system state. Only mutating subcommands are
// listed — read-only introspection (systemctl is-active, ufw status, caddy
// version, nginx -v, iptables -S, ss, pgrep, getent) must pass, because the
// scanner and health-check run exactly those on guest servers (AUDIT T1.4).
const FORBIDDEN_COMMAND = [
  // systemd lifecycle/config (NOT is-active/status/show/cat/list-*)
  /\bsystemctl\s+(start|stop|restart|reload|reload-or-restart|try-restart|enable|disable|mask|unmask|daemon-reload|daemon-reexec|set-property|edit|link|preset|isolate)\b/,
  /\bservice\s+\S+\s+(start|stop|restart|reload)\b/,
  // firewall changes (NOT ufw status / firewall-cmd --state|--list-*)
  /\bufw\s+(allow|deny|reject|limit|delete|insert|enable|disable|reset|default|reload)\b/,
  /\bfirewall-cmd\s+[^\n]*--(add|remove|set|change|new|delete|reload|runtime-to-permanent)/,
  /\biptables\s+(-A|-D|-I|-R|-F|-P|-N|-X|-Z|--append|--delete|--insert|--replace|--flush|--policy|--new-chain|--delete-chain)\b/,
  // web servers: reload/stop (NOT -v / version / -t)
  /\bnginx\s+-s\b/,
  /\b(apache2?ctl|apachectl)\s+(start|stop|restart|graceful|graceful-stop|reload)\b/,
  /\bcaddy\s+(run|start|stop|reload|adapt|upgrade|add-package|remove-package)\b/,
  // package install/remove
  /\bapt(-get)?\s+[\s\S]*\b(install|remove|purge|upgrade|dist-upgrade|autoremove)\b/,
  /\byum\s+[\s\S]*\b(install|remove|erase|update|upgrade)\b/,
  /\b(dnf|apk|pacman|zypper)\s+[\s\S]*\b(install|remove|add|erase)\b/,
  // user/group changes
  /\buser(add|del|mod)\b/,
  /\bgroup(add|del|mod)\b/,
  /\bvisudo\b/,
  // Caddy admin API — both transports. A guest server runs someone else's web
  // server; the panel must never reconfigure it, whichever way the admin API is
  // reachable. The socket form was added when the panel's own hosts moved off the
  // TCP port; matching only the port would have quietly reopened this for guests.
  /\b(curl|wget)\b[^\n]*(127\.0\.0\.1|localhost):2019/,
  /\bcurl\b[^\n]*--unix-socket[^\n]*caddy/,
  // writes into system dirs
  /\b(tee|dd|cp|mv|install|chmod|chown|chgrp|rm|mkdir|ln|truncate)\b[^\n]*\s\/(etc|usr|lib|lib64|bin|sbin|boot)\//,
  /(^|\s)>\s*\/(etc|usr|lib|lib64|bin|sbin|boot)\//, // redirect into system dirs
];

// writeFile() targets that are off-limits on a guest.
const FORBIDDEN_WRITE_PREFIX = [
  '/etc/',
  '/usr/',
  '/lib/',
  '/lib64/',
  '/bin/',
  '/sbin/',
  '/boot/',
  '/run/systemd/',
];

function assertCommandSafe(command: string): void {
  for (const re of FORBIDDEN_COMMAND) {
    if (re.test(command)) throw new GuestGuardError(command.slice(0, 120));
  }
}

function assertWritePathSafe(path: string): void {
  const p = path.trim();
  if (
    FORBIDDEN_WRITE_PREFIX.some((prefix) => p === prefix.replace(/\/$/, '') || p.startsWith(prefix))
  ) {
    throw new GuestGuardError(`write ${p}`);
  }
}

/**
 * Wrap an executor so every mutating call is checked against the guest denylist
 * first. Reads (readFile/fileExists) pass through untouched.
 * @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only.
 */
export class GuardedExecutor implements Executor {
  constructor(private readonly inner: Executor) {}

  get target(): string {
    return this.inner.target;
  }

  async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
    assertCommandSafe([cmd, ...args].join(' '));
    return this.inner.exec(cmd, args, opts);
  }

  async execShell(script: string, opts?: ExecOpts): Promise<ExecResult> {
    assertCommandSafe(script);
    return this.inner.execShell(script, opts);
  }

  async writeFile(path: string, content: string, opts?: { mode?: number }): Promise<void> {
    assertWritePathSafe(path);
    return this.inner.writeFile(path, content, opts);
  }

  readFile(path: string): Promise<string> {
    return this.inner.readFile(path);
  }

  fileExists(path: string): Promise<boolean> {
    return this.inner.fileExists(path);
  }
}

/** @deprecated Guest mode retired 2026-08-13 — kept for existing guest rows only. */
export function guardExecutor(inner: Executor): Executor {
  return new GuardedExecutor(inner);
}
