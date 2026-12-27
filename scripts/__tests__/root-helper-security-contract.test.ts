import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const installUnit = readFileSync(resolve(ROOT, 'scripts/fd-install-unit'), 'utf8');
const systemctlHelper = readFileSync(resolve(ROOT, 'scripts/fd-systemctl'), 'utf8');
const harden = readFileSync(resolve(ROOT, 'scripts/harden-host.sh'), 'utf8');

describe('fd-install-unit — fail-closed unit contract', () => {
  it('uses an allowlist rather than an incomplete directive denylist', () => {
    expect(installUnit).toContain('ALLOW_KEYS="');
    expect(installUnit).toContain('directive ${key} is not permitted');
    expect(installUnit).not.toContain('DENY_KEYS="');
  });

  it('requires ExecStart to begin with an absolute executable path', () => {
    expect(installUnit).toContain('[[ "${value}" == /* ]]');
    expect(installUnit).toContain('no systemd prefixes');
  });

  it('requires NoNewPrivileges so User=frostdeploy cannot invoke its sudo grants', () => {
    expect(installUnit).toContain('has_no_new_privileges=false');
    expect(installUnit).toContain('${has_no_new_privileges}');
    expect(installUnit).toContain('refusing access to the panel account');
  });

  it('binds User to the dedicated account derived from the project directory', () => {
    expect(installUnit).toContain('expected_user="fd-${project_rel%%/*}"');
    expect(installUnit).toContain('does not match dedicated project account');
    expect(installUnit).toContain('Group=${group_value} does not match dedicated project account');
  });

  it('accepts privilege controls only in [Service], where systemd applies them', () => {
    expect(installUnit).toContain('current_section=""');
    expect(installUnit).toContain('"[service]:user"');
    expect(installUnit).toContain('"[service]:nonewprivileges"');
    expect(installUnit).toContain('directive ${key} is not permitted in ${current_section}');
  });

  it('does not allow secondary command hooks or root-opened file outputs', () => {
    const allow = installUnit.match(/ALLOW_KEYS="([\s\S]*?)\n"/)?.[1] ?? '';
    for (const forbidden of [
      'execstartpre',
      'execstartpost',
      'execstop',
      'runtimeDirectory',
      'stateDirectory',
      'loadcredential',
    ]) {
      expect(allow.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    expect(installUnit).toContain('must be journal');
  });

  it('snapshots EnvironmentFile through O_NOFOLLOW into root-only storage', () => {
    expect(installUnit).toContain('ENV_SNAPSHOT_DIR="/etc/frostdeploy/service-env"');
    expect(installUnit).toContain('os.O_RDONLY | os.O_NOFOLLOW');
    expect(installUnit).toContain('stat.S_ISREG');
    expect(installUnit).toContain(
      'EnvironmentFile and WorkingDirectory must belong to the same project',
    );
    expect(installUnit).toContain('EnvironmentFile=${ENV_DEST}');
    expect(installUnit).toContain('rm -f -- "${ENV_SNAPSHOT_DIR}/$2.env"');
  });
});

describe('fd-systemctl — exact argv contract', () => {
  it('validates argc, verb and a single non-path fd-* unit before systemctl', () => {
    expect(systemctlHelper).toContain('[[ $# -eq 2 ]]');
    expect(systemctlHelper).toContain('start|stop|restart|enable|disable');
    expect(systemctlHelper).toContain('^fd-[a-z0-9][a-z0-9@.-]*[a-z0-9]$');
    expect(systemctlHelper).toContain('exec /usr/bin/systemctl "${args[@]}"');
  });

  it('replaces every direct sudo systemctl glob in sudoers', () => {
    expect(harden).toContain('NOPASSWD: /usr/local/lib/frostdeploy/fd-systemctl');
    expect(harden).not.toMatch(/NOPASSWD:[^\n]*\/usr\/bin\/systemctl/);
  });
});
