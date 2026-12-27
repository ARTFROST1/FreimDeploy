import { describe, it, expect, vi } from 'vitest';
import { GuardedExecutor, GuestGuardError } from '../guard';
import type { Executor } from '../types';

function fakeInner(): Executor {
  return {
    target: 'deploy@guest',
    exec: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    execShell: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    writeFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue('data'),
    fileExists: vi.fn().mockResolvedValue(true),
  };
}

describe('GuardedExecutor — blocks owner operations on guest servers', () => {
  it.each([
    ['systemctl restart nginx', (e: Executor) => e.execShell('systemctl restart nginx')],
    ['ufw allow 80', (e: Executor) => e.execShell('ufw allow 80')],
    ['caddy reload', (e: Executor) => e.exec('caddy', ['reload'])],
    ['nginx -s reload', (e: Executor) => e.execShell('nginx -s reload')],
    ['useradd', (e: Executor) => e.exec('useradd', ['-m', 'bob'])],
    ['apt-get install', (e: Executor) => e.execShell('apt-get install -y caddy')],
    ['caddy admin API', (e: Executor) => e.execShell('curl 127.0.0.1:2019/load -d @x')],
    ['write into /etc', (e: Executor) => e.execShell('echo x > /etc/nginx/x.conf')],
    ['firewall-cmd', (e: Executor) => e.execShell('firewall-cmd --add-port=80/tcp')],
  ])('blocks: %s', async (_label, run) => {
    const g = new GuardedExecutor(fakeInner());
    await expect(run(g)).rejects.toBeInstanceOf(GuestGuardError);
  });

  it('blocks writeFile to a systemd unit path', async () => {
    const g = new GuardedExecutor(fakeInner());
    await expect(g.writeFile('/etc/systemd/system/fd-x.service', 'unit')).rejects.toBeInstanceOf(
      GuestGuardError,
    );
  });
});

describe('GuardedExecutor — allows safe deploy operations', () => {
  it('allows rsync/build-style commands and file ops in user space', async () => {
    const inner = fakeInner();
    const g = new GuardedExecutor(inner);

    await g.exec('mkdir', ['-p', '/var/www/dikvi.ru/data/www']);
    await g.execShell('rsync -a ./dist/ /var/www/dikvi.ru/data/www/');
    await g.writeFile('/var/www/dikvi.ru/data/.frostdeploy-marker', 'ok');
    await g.readFile('/var/www/dikvi.ru/data/www/index.html');

    expect(inner.exec).toHaveBeenCalledOnce();
    expect(inner.execShell).toHaveBeenCalledOnce();
    expect(inner.writeFile).toHaveBeenCalledOnce();
    expect(inner.readFile).toHaveBeenCalledOnce();
  });

  it('does not mistake a docroot path containing "etc" for /etc', async () => {
    const g = new GuardedExecutor(fakeInner());
    await expect(g.writeFile('/var/www/fetch-app/data/x', 'ok')).resolves.toBeUndefined();
  });
});

describe('GuardedExecutor — ALLOWS read-only introspection (AUDIT T1.4)', () => {
  // These are exactly the commands the scanner and health-check run on guests.
  it.each([
    'caddy version',
    'systemctl is-active fd-site',
    'systemctl status fd-site',
    'ufw status',
    'firewall-cmd --state',
    'firewall-cmd --list-all',
    'nginx -v',
    'apache2 -v',
    'iptables -S',
    'ss -tlnpH',
    'pgrep -x nginx',
    'getent passwd',
    'node -v',
    'git --version',
    'curl -sf -o /dev/null http://127.0.0.1:4300/health',
    'sudo -n true',
  ])('allows: %s', async (cmd) => {
    const inner = fakeInner();
    const g = new GuardedExecutor(inner);
    await expect(g.execShell(cmd)).resolves.toBeDefined();
    expect(inner.execShell).toHaveBeenCalledWith(cmd, undefined);
  });

  it('blocks the mutating counterparts of the same tools', async () => {
    const g = new GuardedExecutor(fakeInner());
    await expect(g.execShell('systemctl daemon-reload')).rejects.toBeInstanceOf(GuestGuardError);
    await expect(g.execShell('ufw enable')).rejects.toBeInstanceOf(GuestGuardError);
    await expect(g.execShell('firewall-cmd --add-port=80/tcp')).rejects.toBeInstanceOf(
      GuestGuardError,
    );
    await expect(g.execShell('iptables -A INPUT -j DROP')).rejects.toBeInstanceOf(GuestGuardError);
    await expect(g.execShell('caddy reload')).rejects.toBeInstanceOf(GuestGuardError);
  });
});

/**
 * A guest server runs someone else's production web server. The panel must never
 * reconfigure it — over EITHER admin transport.
 */
describe('GuardedExecutor — Caddy admin API, both transports', () => {
  it.each([
    ['TCP by ip', 'curl -X POST http://127.0.0.1:2019/load -d @-'],
    ['TCP by name', 'curl -X POST http://localhost:2019/load'],
    // Matching only the port would have quietly reopened this for guest servers
    // the moment our own hosts moved off TCP onto the socket.
    ['unix socket', 'curl -sf --unix-socket /run/caddy/admin.sock http://localhost/load'],
  ])('blocks the admin API over %s', async (_label, cmd) => {
    const g = new GuardedExecutor(fakeInner());
    await expect(g.execShell(cmd)).rejects.toBeInstanceOf(GuestGuardError);
  });
});
