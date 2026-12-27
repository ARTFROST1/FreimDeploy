import { describe, it, expect, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { LocalExecutor } from '../local';
import { SshExecutor } from '../ssh';
import { getSshTarget, knownHostsHostToken } from '../index';
import { shellQuote } from '../spawn';

const local = new LocalExecutor();

function tmpPath(): string {
  return join(tmpdir(), `fd-test-${randomBytes(6).toString('hex')}`);
}

describe('shellQuote', () => {
  it('quotes plain strings', () => {
    expect(shellQuote('hello')).toBe(`'hello'`);
  });

  it('escapes single quotes', () => {
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
  });

  it('neutralizes shell metacharacters', async () => {
    const evil = `$(touch /tmp/pwned); rm -rf $HOME; \`id\``;
    const result = await local.execShell(`echo ${shellQuote(evil)}`);
    expect(result.stdout.trim()).toBe(evil);
  });
});

describe('LocalExecutor', () => {
  it('exec runs argv-style without shell interpretation', async () => {
    const result = await local.exec('echo', ['$HOME && ls']);
    expect(result.stdout.trim()).toBe('$HOME && ls');
  });

  it('execShell supports && chains', async () => {
    const result = await local.execShell('echo one && echo two');
    expect(result.stdout).toContain('one');
    expect(result.stdout).toContain('two');
  });

  it('rejects on non-zero exit by default', async () => {
    await expect(local.exec('false', [])).rejects.toThrow(/exit 1/);
  });

  it('resolves non-zero exit with allowNonZero', async () => {
    const result = await local.exec('false', [], { allowNonZero: true });
    expect(result.exitCode).toBe(1);
  });

  it('passes env and cwd', async () => {
    const dir = tmpPath();
    await fs.mkdir(dir, { recursive: true });
    const result = await local.execShell('echo "$FOO in $(pwd)"', {
      cwd: dir,
      env: { FOO: 'bar' },
    });
    // macOS tmpdir may resolve through /private symlink
    expect(result.stdout.trim()).toMatch(/^bar in .*fd-test-/);
  });

  it('writeFile creates parent dirs and applies mode', async () => {
    const file = join(tmpPath(), 'nested', 'secret.env');
    await local.writeFile(file, 'KEY=value\n', { mode: 0o600 });
    const stat = await fs.stat(file);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await local.readFile(file)).toBe('KEY=value\n');
  });

  it('writeFile replaces a planted destination symlink without following it', async () => {
    const dir = tmpPath();
    const victim = join(dir, 'victim');
    const file = join(dir, 'secret.env');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(victim, 'do not overwrite');
    await fs.symlink(victim, file);

    await local.writeFile(file, 'KEY=value\n', { mode: 0o600 });

    expect(await fs.readFile(victim, 'utf8')).toBe('do not overwrite');
    expect(await fs.readFile(file, 'utf8')).toBe('KEY=value\n');
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(false);
  });

  it('fileExists', async () => {
    const file = tmpPath();
    expect(await local.fileExists(file)).toBe(false);
    await fs.writeFile(file, 'x');
    expect(await local.fileExists(file)).toBe(true);
  });

  it('streams output line by line via onLog', async () => {
    const lines: string[] = [];
    await local.execShell('echo a; echo b; echo c', { onLog: (l) => lines.push(l) });
    expect(lines).toEqual(['a', 'b', 'c']);
  });
});

describe('SshExecutor (unit)', () => {
  const ssh = new SshExecutor({
    host: '203.0.113.7',
    port: 2222,
    user: 'deploy',
    privateKeyPath: '/tmp/fake.key',
    knownHostsPath: '/tmp/server.known_hosts',
    controlId: 'srv-fingerprint',
  });

  it('builds multiplexed ssh args', () => {
    const args = ssh.buildSshArgs();
    expect(args).toContain('ControlMaster=auto');
    expect(args.join(' ')).toContain('ControlPersist=300s');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('-i');
    expect(args).toContain('/tmp/fake.key');
    expect(args).toContain('-p');
    expect(args).toContain('2222');
    expect(args.at(-1)).toBe('deploy@203.0.113.7');
  });

  it('exposes a readable target', () => {
    expect(ssh.target).toBe('deploy@203.0.113.7');
  });

  it('uses only the dedicated owner-confirmed known_hosts file after pinning', () => {
    const pinned = new SshExecutor({
      host: '203.0.113.7',
      port: 2222,
      user: 'deploy',
      privateKeyPath: '/tmp/fake.key',
      knownHostsPath: '/tmp/server.known_hosts',
      controlId: 'srv-fingerprint',
    });
    const args = pinned.buildSshArgs();
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('UserKnownHostsFile=/tmp/server.known_hosts');
    expect(args).toContain('GlobalKnownHostsFile=/dev/null');
    expect(args.some((arg) => arg.includes('srv-fingerprint-%C'))).toBe(true);
    expect(args).not.toContain('StrictHostKeyChecking=accept-new');
  });

  it('refuses a manually constructed unverified target instead of using TOFU', () => {
    const unverified = new SshExecutor({
      host: '203.0.113.7',
      port: 2222,
      user: 'deploy',
      privateKeyPath: '/tmp/fake.key',
      // @ts-expect-error - exercise the runtime boundary for legacy callers/data
      knownHostsPath: undefined,
    });
    expect(() => unverified.buildSshArgs()).toThrow(/host key is not verified/i);
  });

  it('rejects invalid env variable names', () => {
    expect(() =>
      // @ts-expect-error - accessing private method for the safety-critical check
      ssh.buildRemoteCommand('echo', ['hi'], { env: { 'PATH; rm -rf /': 'x' } }),
    ).toThrow(/Invalid environment variable name/);
  });

  it('quotes every argument of exec()', () => {
    // @ts-expect-error - private method
    const cmd = ssh.buildRemoteCommand('systemctl', ['restart', 'fd-my site; rm -rf /'], {
      cwd: '/srv/app',
    });
    expect(cmd).toBe(`cd '/srv/app' && 'systemctl' 'restart' 'fd-my site; rm -rf /'`);
  });
});

describe('getSshTarget host-key boundary', () => {
  it.each([
    [null, null],
    ['ssh-ed25519 AAAAexample', null],
    [null, 'SHA256:example'],
  ])(
    'rejects an unverified or incomplete pin before decrypting the private key',
    async (publicKey, fingerprint) => {
      const resolvePrivateKey = vi.fn(async () => 'private-key');
      await expect(
        getSshTarget(
          {
            id: 'legacy',
            host: '203.0.113.8',
            sshPort: 22,
            sshUser: 'root',
            sshKeyId: 'key-1',
            sshHostPublicKey: publicKey,
            sshHostFingerprint: fingerprint,
          },
          resolvePrivateKey,
        ),
      ).rejects.toThrow(/not verified/i);
      expect(resolvePrivateKey).not.toHaveBeenCalled();
    },
  );
});

describe('dedicated known_hosts host token', () => {
  it('uses the plain host on the standard port', () => {
    expect(knownHostsHostToken('example.test', 22)).toBe('example.test');
    expect(knownHostsHostToken('2001:db8::7', 22)).toBe('2001:db8::7');
  });

  it('uses OpenSSH bracket notation for non-standard ports and IPv6', () => {
    expect(knownHostsHostToken('example.test', 2222)).toBe('[example.test]:2222');
    expect(knownHostsHostToken('2001:db8::7', 2222)).toBe('[2001:db8::7]:2222');
    expect(knownHostsHostToken('[2001:db8::7]', 2222)).toBe('[2001:db8::7]:2222');
  });
});
