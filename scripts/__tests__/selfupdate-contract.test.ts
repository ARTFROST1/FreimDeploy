import { describe, it, expect } from 'vitest';
import { readFileSync, lstatSync, readlinkSync } from 'node:fs';
import path from 'node:path';
// KEEP IN SYNC: тесты под scripts/__tests__/ работают в vitest-проекте
// `build` (vitest.workspace.ts), где алиас `@fd/shared` не резолвится —
// поэтому относительный путь, как в screenshot-contract.test.ts.
import {
  SELF_UPDATE_DIST_REPO,
  SELF_UPDATE_UNIT,
} from '../../packages/shared/src/constants/self-update';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');
const unit = read('scripts/fd-selfupdate.service');
const harden = read('scripts/harden-host.sh');
const prepare = read('scripts/prepare-host.sh');
const bootstrap = read('scripts/bootstrap-server.sh');
const cli = read('scripts/dist/frostdeploy');

describe('fd-selfupdate.service — контракт юнита', () => {
  it('oneshot, зовёт ровно frostdeploy update, с потолком времени', () => {
    expect(unit).toMatch(/^Type=oneshot$/m);
    expect(unit).toMatch(/^ExecStart=\/usr\/local\/bin\/frostdeploy update$/m);
    expect(unit).toMatch(/^TimeoutStartSec=\d+$/m);
    expect(unit).toMatch(/^SyslogIdentifier=fd-selfupdate$/m);
  });
  it('root намеренно: без User=, без [Install], без @-шаблона и аргументов', () => {
    expect(unit).not.toMatch(/^User=/m);
    expect(unit).not.toMatch(/^\[Install\]/m);
    expect(SELF_UPDATE_UNIT).toBe('fd-selfupdate.service');
    expect(SELF_UPDATE_UNIT).not.toContain('@');
  });
  it('scripts/dist — симлинк на живой файл, копия одна', () => {
    const link = path.join(ROOT, 'scripts/dist', SELF_UPDATE_UNIT);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe('../fd-selfupdate.service');
  });
});

describe('harden-host.sh — ставит юнит только на хосте панели', () => {
  it('установка под гейтом PANEL_HOST, тем же install_helper, что и юниты бэкапа', () => {
    const block = harden.slice(harden.indexOf('fd-selfupdate.service'));
    expect(harden).toMatch(
      /PANEL_HOST[^\n]*\n[^\n]*install_helper "fd-selfupdate\.service" \/etc\/systemd\/system 0644/,
    );
    expect(block).not.toMatch(/systemctl enable[^\n]*fd-selfupdate/);
  });
  it('самообновление использует общий валидирующий systemctl-хелпер', () => {
    const grants = harden.split('\n').filter((l) => l.includes('NOPASSWD'));
    expect(grants).toHaveLength(7);
    expect(harden).toContain('/usr/local/lib/frostdeploy/fd-systemctl');
    expect(harden).not.toMatch(/NOPASSWD[^\n]*\/usr\/bin\/systemctl/);
    expect(harden).not.toMatch(/NOPASSWD[^\n]*selfupdate/);
    expect(harden).not.toMatch(/NOPASSWD[^\n]*frostdeploy update/);
  });
});

describe('staging и снос', () => {
  it('оба staging-списка знают юнит (иначе bootstrap печатал бы ложное «не найден»)', () => {
    expect(prepare).toContain('"fd-selfupdate.service"');
    expect(bootstrap).toContain('"fd-selfupdate.service"');
  });
  it('bootstrap-server.sh по-прежнему не передаёт --panel-host', () => {
    expect(bootstrap).not.toContain('--panel-host');
  });
  it('uninstall сносит юнит явно и называет его в списке', () => {
    expect(cli).toMatch(
      /rm -f "?\/etc\/systemd\/system\/\$\{SELFUPDATE_UNIT\}"?|rm -f \/etc\/systemd\/system\/fd-selfupdate\.service/,
    );
    expect(cli).toContain('SELFUPDATE_UNIT="fd-selfupdate.service"');
  });
  it('dist-репо у панели и у CLI один (KEEP IN SYNC)', () => {
    expect(cli).toContain(`DIST_REPO="${SELF_UPDATE_DIST_REPO}"`);
  });
});

describe('update — verified tree stays root-owned while root consumes it', () => {
  it('runs prepare-host and installs privileged files before chowning runtime code', () => {
    const prepareIndex = cli.indexOf('bash "${RELEASES_DIR}/${VERSION}/scripts/prepare-host.sh"');
    const cliInstallIndex = cli.indexOf(
      'install -m 755 "${RELEASES_DIR}/${VERSION}/scripts/frostdeploy"',
    );
    const chownIndex = cli.indexOf('chown -R frostdeploy:frostdeploy "${RELEASES_DIR}/${VERSION}"');
    const switchIndex = cli.indexOf('switch_to "${VERSION}"');

    expect(prepareIndex).toBeGreaterThan(0);
    expect(cliInstallIndex).toBeGreaterThan(prepareIndex);
    expect(chownIndex).toBeGreaterThan(cliInstallIndex);
    expect(switchIndex).toBeGreaterThan(chownIndex);
  });
});
