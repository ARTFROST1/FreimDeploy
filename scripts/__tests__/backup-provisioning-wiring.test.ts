// How the backup agent REACHES a host, and what the systemd units promise.
//
// Two failure modes this file exists to prevent, both with precedent here:
//   * a file that is written, committed and never staged — fd-mtls was omitted
//     from prepare-host.sh's list and would have reached no server at all;
//   * two copies of a unit drifting apart (scripts/ vs scripts/dist/), which is
//     why the helpers are symlinks and why both paths are asserted below.
import { describe, expect, it } from 'vitest';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const AGENT_FILES = [
  'fd-backup',
  'fd-backup-config',
  'fd-backup@.service',
  'fd-backup@.timer',
  'fd-backup-alert@.service',
];

/** Every root helper that must exist as exactly one file with a dist symlink. */
const HELPER_FILES = [...AGENT_FILES, 'fd-restore-apply', 'fd-db'];

describe('scripts/dist — one copy, not two', () => {
  it.each(HELPER_FILES)('scripts/dist/%s is a symlink to the live file', (name) => {
    // build/assemble.sh does `cp scripts/dist/*` into the tarball and cp
    // dereferences symlinks, so the release ships real content while the repo
    // keeps exactly one editable copy. A plain second copy here would be a
    // unit that silently diverges from the one under test.
    const link = join(ROOT, 'scripts', 'dist', name);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(`../${name}`);
  });
});

describe('fd-backup@.service — contract', () => {
  it.each(['scripts/fd-backup@.service', 'scripts/dist/fd-backup@.service'])(
    '%s carries the privilege and sandbox contract',
    (path) => {
      const unit = read(path);
      const has = (line: string): void => expect(unit).toMatch(new RegExp(`^${line}$`, 'm'));

      has('Type=oneshot');
      has('User=fd-backup');
      // Read the whole tree, write nothing outside one directory. This pair is
      // the entire privilege model of the agent.
      has('AmbientCapabilities=CAP_DAC_READ_SEARCH');
      has('CapabilityBoundingSet=CAP_DAC_READ_SEARCH');
      has('NoNewPrivileges=yes');
      has('ProtectSystem=strict');
      has('ReadWritePaths=/var/lib/frostdeploy-backup');
      has('PrivateTmp=yes');
      // A nightly backup must not compete with a client's site for the disk.
      has('IOSchedulingClass=idle');
      has('Nice=10');
      // Потолок времени — в агенте (`timeout`), НЕ в юните: RuntimeMaxSec для
      // Type=oneshot systemd игнорирует, и час, который эта строка обещала,
      // был бумажным (аудит 2026-08-17). Тест запрещает вернуть мёртвую опцию.
      expect(unit).not.toMatch(/^RuntimeMaxSec=/m);
      has('TimeoutStartSec=infinity');
      has('OnFailure=fd-backup-alert@%i\\.service');
      has('EnvironmentFile=/etc/frostdeploy/backup/%i\\.env');
      has('ExecStart=/usr/local/lib/frostdeploy/fd-backup %i');
      // No [Install]: the unit is started by its timer (and by the panel on
      // demand). A WantedBy here would fire a backup at every boot.
      expect(unit).not.toMatch(/^\[Install\]$/m);
    },
  );
});

describe('fd-backup@.timer — contract', () => {
  it.each(['scripts/fd-backup@.timer', 'scripts/dist/fd-backup@.timer'])(
    '%s runs nightly, spread out, and catches up after downtime',
    (path) => {
      const unit = read(path);
      expect(unit).toMatch(/^OnCalendar=\*-\*-\* \d{2}:\d{2}:\d{2}$/m);
      // Cloud.ru's RPS limits are per TENANT, and every server in the fleet
      // would otherwise start at the same second.
      expect(unit).toMatch(/^RandomizedDelaySec=1800$/m);
      // A server that was off during its window backs up at the next chance.
      expect(unit).toMatch(/^Persistent=true$/m);
      expect(unit).toMatch(/^Unit=fd-backup@%i\.service$/m);
      expect(unit).toMatch(/^WantedBy=timers\.target$/m);
    },
  );
});

describe('fd-backup-alert@.service — contract', () => {
  it.each(['scripts/fd-backup-alert@.service', 'scripts/dist/fd-backup-alert@.service'])(
    '%s leaves a findable record in the journal',
    (path) => {
      const unit = read(path);
      expect(unit).toMatch(/^Type=oneshot$/m);
      // Stage 6 replaces the transport; the UNIT NAME is what fd-backup@.service
      // references in OnFailure=, so it stays.
      expect(unit).toMatch(/ExecStart=\/usr\/bin\/logger .*-t fd-backup-alert/);
      expect(unit).toMatch(/-p daemon\.err/);
      expect(unit).toMatch(/%i/);
    },
  );
});

describe('harden-host.sh — installs the subsystem, enables nothing', () => {
  const harden = read('scripts/harden-host.sh');

  it('creates the fd-backup account with the same fixed flags as fd-create-user', () => {
    expect(harden).toMatch(
      /useradd --system --no-create-home --shell \/usr\/sbin\/nologin "\$\{BACKUP_USER\}"/,
    );
  });

  /**
   * BKP-F11: access(2) считает права по РЕАЛЬНОМУ uid и обнуляет capabilities
   * при неroot'овом реальном uid. Библиотека `bindings` (через неё
   * better-sqlite3 ищет свой нативный модуль) проверяет пути именно access(2),
   * поэтому CAP_DAC_READ_SEARCH агенту там не помогает и снимок панели падает
   * с «Could not find module root». Лечится членством в группе панели.
   */
  /**
   * BKP-F15: staged-дерево для восстановления живёт в `~<панель>/.fd-restore`,
   * дом берётся из passwd (= каталог установки), а создать его панель не может
   * — родитель read-only в её namespace, и открыт ровно подкаталог. Значит
   * каталог обязан появиться здесь, root'ом, иначе гранулярное восстановление
   * падает при первом же `mkdir`.
   */
  it('создаёт staging-каталог восстановления в доме панели', () => {
    expect(harden).toMatch(/fd_home="\$\(getent passwd "\$\{FD_USER\}" \| cut -d: -f6\)"/);
    expect(harden).toMatch(/install -d -m 0700 -o "\$\{FD_USER\}".*"\$\{fd_home\}\/\.fd-restore"/);
  });

  it('добавляет агента в группу панели — иначе снимок панели не снимется', () => {
    expect(harden).toMatch(/usermod -aG "\$\{fd_group\}" "\$\{BACKUP_USER\}"/);
    expect(harden).toMatch(/fd_group="\$\(id -gn "\$\{FD_USER\}"\)"/);
  });

  it('creates both directories with the modes from spec §8.4', () => {
    // 0700 root:root on the credentials; the agent reads them only thanks to
    // CAP_DAC_READ_SEARCH, and the panel cannot read them at all.
    expect(harden).toMatch(/install -d -m 0700 -o root -g root "\$\{BACKUP_CONF_DIR\}"/);
    // BKP-F8: каталог состояния — привратник. Группа ПАНЕЛИ, а не агента:
    // иначе панель не может прочитать last-<instance>.json и рисует провал на
    // успешном прогоне. Владелец по-прежнему агент, режим прежний.
    expect(harden).toMatch(/backup_state_group="\$\(id -gn "\$\{FD_USER\}"/);
    expect(harden).toMatch(
      /install -d -m 0750 -o "\$\{BACKUP_USER\}" -g "\$\{backup_state_group\}" "\$\{BACKUP_STATE_DIR\}"/,
    );
    expect(harden).toMatch(/for sub in cache staging restore/);
    // …а вот подкаталоги остаются закрытыми группой агента: в staging лежат
    // незашифрованные копии чужих баз, панели там делать нечего.
    expect(harden).toMatch(
      /install -d -m 0750 -o "\$\{BACKUP_USER\}" -g "\$\{BACKUP_USER\}" "\$\{BACKUP_STATE_DIR\}\/\$\{sub\}"/,
    );
  });

  it('installs the agent, the helper, the vendored binaries and all three units', () => {
    expect(harden).toMatch(/install_helper fd-backup\b/);
    expect(harden).toMatch(/install_helper fd-backup-config/);
    expect(harden).toMatch(/for vendored in restic sqlite3/);
    for (const unit of ['fd-backup@.service', 'fd-backup@.timer', 'fd-backup-alert@.service']) {
      expect(harden).toContain(`"${unit}"`);
    }
    // Units are 0644 in /etc/systemd/system, not 0755 next to the helpers.
    expect(harden).toMatch(/install_helper "\$\{unit\}" \/etc\/systemd\/system 0644/);
    expect(harden).toMatch(/systemctl daemon-reload/);
  });

  it('never downloads the vendored binaries, whatever else it may fetch', () => {
    // Scripts can legitimately be re-fetched from the repo over the same TLS
    // channel that delivered the installer. A BINARY cannot: it exists only in
    // the signed tarball with a pinned SHA256, so a 200 from any URL would mean
    // an executable of unknown origin walking every client tree as fd-backup.
    const block = harden.slice(harden.indexOf('for vendored in restic sqlite3'));
    expect(harden).toMatch(/FD_ASSET_NO_FETCH=true\nfor vendored in restic sqlite3/);
    expect(block.slice(0, block.indexOf('FD_ASSET_NO_FETCH=false'))).not.toMatch(/curl/);
    // …and the switch is put back, so later assets keep their fallback.
    expect(block).toMatch(/FD_ASSET_NO_FETCH=false/);
  });

  it('does NOT enable the timers', () => {
    // Without credentials the unit would fail every night and train the owner
    // to ignore backup alerts. The panel enables the timer after provisioning.
    expect(harden).not.toMatch(/systemctl enable[^\n]*fd-backup/);
  });

  it('whitelists fd-backup-config in sudoers next to the other three helpers', () => {
    const sudoers = harden.slice(harden.indexOf('SUDOERS_TMP'), harden.indexOf('visudo -c'));
    for (const helper of [
      'fd-install-unit',
      'fd-create-user',
      'fd-run-build',
      'fd-backup-config',
    ]) {
      expect(sudoers).toContain(`NOPASSWD: /usr/local/lib/frostdeploy/${helper}\n`);
    }
    // No argument specification, deliberately: sudo matches globs with
    // fnmatch() over the joined argv and without FNM_PATHNAME, so a glob here
    // would be weaker than the validation inside the helper (audit C-3).
    expect(sudoers).not.toMatch(/fd-backup-config [^\n]*\*/);
  });

  /**
   * §6.23 (после BKP-F24). Панель получает `fd-db` целиком; у бэкап-агента
   * гранта НЕТ ВОВСЕ — и это не сужение прав, а признание факта.
   *
   * Прежняя строка `${BACKUP_USER} … fd-db --dump *` была написана верно и
   * разобрана верно, но воспользоваться ею было нельзя: юнит агента держит
   * `NoNewPrivileges=yes`, а `sudo` — setuid, и под этим флагом ядро
   * повышения привилегий не даёт. Три недели она молча роняла дампы всех
   * управляемых баз при зелёном отчёте — потому что каждая половина по
   * отдельности была покрыта тестом, а достижимость гранта из юнита не
   * проверял никто. Этот тест и есть недостающая половина.
   */
  it('панель получает fd-db целиком, а у бэкап-агента гранта нет вообще', () => {
    const sudoers = harden.slice(harden.indexOf('SUDOERS_TMP'), harden.indexOf('visudo -c'));
    expect(sudoers).toContain('${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-db\n');
    const agentLines = sudoers.split('\n').filter((l) => l.startsWith('${BACKUP_USER}'));
    expect(agentLines).toEqual([]);
    // И никакого sudo-гранта на fd-db мимо переменной — ни по имени юзера,
    // ни через второй глоб.
    expect(sudoers).not.toMatch(/fd-backup\s+ALL=/);
  });

  /**
   * Контракт между двумя файлами: peer-аутентификация Postgres пускает того,
   * чьё ИМЯ ОС совпадает с именем роли. Разъедутся — агент пойдёт в Postgres
   * под именем, которого там нет, и дампы снова тихо исчезнут.
   */
  it('имя роли в fd-db совпадает с unix-юзером агента в harden-host.sh', () => {
    const fdDb = readFileSync(join(ROOT, 'scripts', 'fd-db'), 'utf8');
    const role = fdDb.match(/^BACKUP_ROLE="([^"]+)"/m)?.[1];
    const user = harden.match(/^BACKUP_USER="([^"]+)"/m)?.[1];
    expect(role, 'BACKUP_ROLE пропал из fd-db').toBeTruthy();
    expect(user, 'BACKUP_USER пропал из harden-host.sh').toBeTruthy();
    expect(role).toBe(user);
  });

  /**
   * Второй контракт той же связки: имя базы ВЫВОДИТСЯ из слага, и выводится
   * дважды — в хелпере и в агенте. Разъедутся — агент будет дампить не ту
   * базу (или ничего) с тем же зелёным отчётом.
   */
  it('агент выводит имя базы из слага так же, как fd-db', () => {
    const fdDb = readFileSync(join(ROOT, 'scripts', 'fd-db'), 'utf8');
    const agent = readFileSync(join(ROOT, 'scripts', 'fd-backup'), 'utf8');
    const prefix = fdDb.match(/^NAME_PREFIX="([^"]+)"/m)?.[1];
    expect(prefix).toBe('fdb_');
    // Хелпер: NAME="${NAME_PREFIX}${SLUG//-/_}"; агент: "fdb_${slug//-/_}".
    expect(fdDb).toContain('NAME="${NAME_PREFIX}${SLUG//-/_}"');
    expect(agent).toContain('db_name="fdb_${slug//-/_}"');
  });

  it('installs fd-db but starts no database server in the baseline', () => {
    expect(harden).toMatch(/install_helper fd-db\b/);
    // postgresql arrives only when the owner asks for it (`fd-db --ensure`
    // from the panel). A database daemon on every client host that never
    // wanted one is a port and an update obligation nobody signed up for.
    expect(harden).not.toMatch(/apt-get install[^\n]*postgresql/);
    expect(harden).not.toMatch(/systemctl (enable|start)[^\n]*postgresql/);
  });
});

describe('prepare-host.sh — nothing reaches a host it was not staged for', () => {
  const prepare = read('scripts/prepare-host.sh');

  it.each(HELPER_FILES)('stages %s', (name) => {
    expect(prepare).toContain(`"${name}"`);
  });

  it('stages the vendored binaries out of the signed release, with no curl fallback', () => {
    expect(prepare).toMatch(/for f in restic sqlite3/);
    expect(prepare).toMatch(/\$\{SCRIPT_DIR\}\/\.\.\/vendor\/\$\{f\}/);
    // stage_one would fall back to raw.githubusercontent.com; a binary in the
    // backup path must come from the signed tarball and nowhere else.
    const vendorBlock = prepare.slice(prepare.indexOf('for f in restic sqlite3'));
    expect(vendorBlock).not.toMatch(/curl/);
  });

  it('keeps the backup files OUT of the required list, so a missing one cannot cost the baseline', () => {
    // sshd, ufw and fail2ban must not depend on the backup subsystem being
    // complete — the same trade-off already made for fd-mtls.
    const requiredLine = prepare.match(/^for f in harden-host\.sh.*$/m)?.[0] ?? '';
    expect(requiredLine).not.toContain('fd-backup');
  });
});

/**
 * PLT-F21, живой прогон 2026-09-03. У подготовки хоста ДВА входа, и второй
 * повторил ту самую ошибку, ради которой заведён блок выше.
 *
 * `prepare-host.sh` готовит хост ПАНЕЛИ, `bootstrap-server.sh` — управляемый
 * сервер (его запускает однострочник из панели). Списки стейджинга у них были
 * разные: сервер, подключённый штатным путём, получил три хелпера из девяти —
 * без `restic`, `sqlite3`, `fd-backup`, `fd-backup-config`, `fd-restore-apply`
 * и `fd-db`. То есть на управляемом сервере были структурно невозможны бэкапы
 * сайтов, управляемый PostgreSQL и восстановление с панели, — а bootstrap
 * заканчивался словами «Server is ready for FrostDeploy».
 */
describe('bootstrap-server.sh — управляемый сервер получает то же, что и панель', () => {
  const bootstrap = read('scripts/bootstrap-server.sh');

  it.each(HELPER_FILES)('стейджит %s', (name) => {
    expect(bootstrap).toContain(name);
  });

  it('стейджит вендоренные бинари из подписанного релиза', () => {
    expect(bootstrap).toMatch(/for f in restic sqlite3/);
    expect(bootstrap).toMatch(/vendor_dir=/);
    // Тот же запрет, что у панели: бинарь из пути бэкапа приезжает только
    // подписанным тарболом. Срез — до КОНЦА fetch_baseline, а не до конца
    // файла: ниже по скрипту curl используется законно (node, caddy).
    const from = bootstrap.indexOf('for f in restic sqlite3');
    const to = bootstrap.indexOf('cleanup_baseline', from);
    const vendorBlock = bootstrap.slice(from, to);
    expect(vendorBlock).not.toMatch(/curl/);
  });

  it('подсистема бэкапов НЕ обязательна — иначе её отсутствие уронит харднинг', () => {
    // Та же граница, что у prepare-host.sh: sshd/ufw/fail2ban не должны
    // зависеть от полноты бэкапов.
    const required = bootstrap.match(/local -a required=\(([^)]*)\)/)?.[1] ?? '';
    expect(required).toContain('harden-host.sh');
    expect(required).toContain('fd-run-build');
    expect(required).not.toContain('fd-backup');
    expect(required).not.toContain('fd-db');
  });

  it('fd-mtls остаётся ИСКЛЮЧЁННЫМ — он про домен панели, не про клиентский хост', () => {
    const stageBlock = bootstrap.slice(
      bootstrap.indexOf('fetch_baseline()'),
      bootstrap.indexOf('cleanup_baseline'),
    );
    expect(stageBlock).not.toMatch(/^\s*(local -a \w+=\([^)]*)?fd-mtls/m);
  });
});

/**
 * Запасной канал `FD_SCRIPTS_URL` (PLT-F21, вторая половина). Адрес
 * `raw.githubusercontent.com/artfrost/frostdeploy` отдаёт 404 — репозитория с
 * таким именем нет, — а dist-репозиторий публикует только `install.sh`, без
 * каталога `scripts/`. Канал не работал никогда, зато печатался в
 * предупреждениях вместо настоящей причины.
 */
describe('FD_SCRIPTS_URL — мёртвый адрес не подставляется по умолчанию', () => {
  it.each(['scripts/harden-host.sh', 'scripts/prepare-host.sh', 'scripts/bootstrap-server.sh'])(
    '%s не зашивает несуществующий репозиторий',
    (rel) => {
      const src = read(rel);
      // Именно как ЗНАЧЕНИЕ по умолчанию: в объяснении рядом адрес назван
      // намеренно, и запрещать само упоминание значило бы запретить разбор.
      expect(src).not.toMatch(/FD_SCRIPTS_URL:-\s*https?:/);
      expect(src).toMatch(/FD_SCRIPTS_URL="\$\{FD_SCRIPTS_URL:-\}"/);
    },
  );

  it.each(['scripts/harden-host.sh', 'scripts/prepare-host.sh', 'scripts/bootstrap-server.sh'])(
    '%s не ходит curl-ом с пустым адресом',
    (rel) => {
      const src = read(rel);
      const calls = src.split('\n').filter((l) => l.includes('${FD_SCRIPTS_URL}/'));
      expect(calls.length).toBeGreaterThan(0);
      for (const line of calls) {
        const idx = src.indexOf(line);
        const window = src.slice(Math.max(0, idx - 200), idx + line.length);
        expect(window).toMatch(/-n "\$\{FD_SCRIPTS_URL\}"/);
      }
    },
  );
});
