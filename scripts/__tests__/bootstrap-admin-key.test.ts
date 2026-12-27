/**
 * `--admin-key` — страховка владельца от «запереть себя» (§1.4).
 *
 * Что именно страхуется. `bootstrap-server.sh` отключает вход по ПАРОЛЮ, и
 * ключ, который он к этому моменту уже положил, — ПАНЕЛЬНЫЙ: приватная
 * половина лежит в базе панели, строка помечена `restrict,pty`, и владельцу с
 * его ноутбука она не даёт ничего. Гейт `authorized_key_lines` в
 * `harden-host.sh` при этом считает хост «с ключами» и честно снимает пароли —
 * он проверяет, что вход останется У КОГО-ТО, а не у человека.
 *
 * Дальше остаётся ровно один путь — VNC-консоль хостера, и он остаётся
 * основным по-прежнему: этот флаг его не заменяет, а даёт второй.
 *
 * Валидация здесь не косметика. Строка уезжает в `/root/.ssh/authorized_keys`,
 * который читает sshd от root: опции (`command=`, `from=`) в формате
 * authorized_keys стоят ПЕРЕД типом ключа, поэтому требование «строка
 * начинается известным типом ключа» — это и есть запрет на их подмешивание.
 * Второе требование, однострочность, закрывает подмешивание целых лишних
 * строк.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const bootstrapSh = read('scripts/bootstrap-server.sh');
const installSh = read('scripts/dist/install.sh');

const ED25519 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwnerLaptopKeyMaterialHere owner@laptop';

/**
 * Вырезает функцию `validate_admin_key` из скрипта и прогоняет её в настоящем
 * bash. Проверяется НАСТОЯЩИЙ код, а не его пересказ, — иначе тест разъедется
 * со скриптом молча.
 */
function acceptsAdminKey(value: string): boolean {
  const m = bootstrapSh.match(/^validate_admin_key\(\) \{[\s\S]*?^\}/m);
  if (!m) throw new Error('validate_admin_key не найден в bootstrap-server.sh');
  const script = [
    'export LC_ALL=C',
    'fail() { echo "REJECT"; exit 1; }',
    m[0],
    'validate_admin_key "$1" && echo ACCEPT',
  ].join('\n');
  try {
    const out = execFileSync('bash', ['-c', script, 'probe', value], { encoding: 'utf8' });
    return out.includes('ACCEPT');
  } catch {
    return false;
  }
}

describe('§1.4: --admin-key принимает только настоящий однострочный публичный ключ', () => {
  it.each([
    ['ed25519', ED25519],
    ['rsa', 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQ owner@laptop'],
    ['ecdsa', 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY owner@laptop'],
    ['аппаратный ключ (FIDO)', 'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5 owner@yubikey'],
    ['без комментария', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwnerLaptopKeyMaterialHere'],
  ])('принимает %s', (_name, key) => {
    expect(acceptsAdminKey(key)).toBe(true);
  });

  it('отвергает опции перед типом ключа — это подмешивание директив sshd', () => {
    // `command="…"` перед ключом превращает вход в запуск чужой команды.
    expect(acceptsAdminKey(`command="/bin/sh" ${ED25519}`)).toBe(false);
    expect(acceptsAdminKey(`from="1.2.3.4" ${ED25519}`)).toBe(false);
  });

  it('отвергает многострочное значение — это подмешивание лишних ключей', () => {
    expect(acceptsAdminKey(`${ED25519}\nssh-ed25519 AAAAsomeoneelse attacker@host`)).toBe(false);
  });

  it.each([
    ['пустое', ''],
    ['мусор', 'not-a-key'],
    ['путь к файлу вместо ключа', '/root/.ssh/id_ed25519.pub'],
    ['приватный ключ по ошибке', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ['тип без материала', 'ssh-ed25519'],
    ['неизвестный тип', 'ssh-magic AAAAB3Nz owner@laptop'],
  ])('отвергает %s', (_name, key) => {
    expect(acceptsAdminKey(key)).toBe(false);
  });
});

describe('§1.4: ключ владельца кладётся root, а не панельному юзеру', () => {
  it('строка идёт в /root/.ssh/authorized_keys', () => {
    expect(bootstrapSh).toContain('ADMIN_KEYS="/root/.ssh/authorized_keys"');
  });

  it('без restrict,pty — это путь восстановления, а не канал панели', () => {
    // Панельный ключ намеренно ограничен (`restrict,pty`); ограничить ЭТОТ
    // значило бы выдать ключ, которым нельзя починить сервер.
    const block = bootstrapSh.slice(bootstrapSh.indexOf('ADMIN_KEYS='));
    const line = block.match(/^\s*printf '%s\\n' "\$\{key\}" >> "\$\{ADMIN_KEYS\}"/m);
    expect(line, 'ключ владельца пишется не дословно').not.toBeNull();
  });

  it('добавление идемпотентно — повторный bootstrap не плодит дублей', () => {
    const block = bootstrapSh.slice(bootstrapSh.indexOf('ADMIN_KEYS='));
    expect(block).toMatch(/grep -qF/);
  });

  it('панельный ключ по-прежнему ограничен restrict,pty', () => {
    expect(bootstrapSh).toContain('KEY_LINE="restrict,pty ${PUBKEY}"');
  });

  it('dry-run говорит про ключ владельца прямым текстом', () => {
    const dry = bootstrapSh.slice(
      bootstrapSh.indexOf('DRY RUN: что сделает bootstrap'),
      bootstrapSh.indexOf('Ничего не изменено'),
    );
    expect(dry).toMatch(/ADMIN_KEYS_COUNT|admin-key|ключ владельца/i);
  });
});

describe('§1.4: флаг доезжает через установщик, а не только при прямом запуске', () => {
  it('install.sh разбирает --admin-key и передаёт его в bootstrap', () => {
    expect(installSh, 'install.sh не разбирает --admin-key').toContain('--admin-key)');
    expect(installSh).toMatch(/BOOT_ARGS\+=\(--admin-key/);
  });
});

describe('§1.4: боевой прогон записи ключа (настоящий bash)', () => {
  it('кладёт ключ в authorized_keys один раз и с правами 600', () => {
    const m = bootstrapSh.match(/^install_admin_keys\(\) \{[\s\S]*?^\}/m);
    expect(m, 'install_admin_keys не найден').not.toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'fd-adminkey-'));
    try {
      mkdirSync(join(dir, 'root'), { recursive: true });
      const chownLog = join(dir, 'chown.log');
      const script = [
        'set -euo pipefail',
        'export LC_ALL=C',
        `ADMIN_KEYS="${join(dir, 'root', '.ssh', 'authorized_keys')}"`,
        'ADMIN_KEYS_LIST=("$1")',
        'log() { :; }',
        'warn() { :; }',
        // `chown` требует root — подменяем и ПРОВЕРЯЕМ ЖУРНАЛОМ, что намерение
        // осталось: файл мог существовать до нас и принадлежать другому.
        `chown() { printf '%s\\n' "$*" >> "${chownLog}"; }`,
        (m as RegExpMatchArray)[0],
        // Дважды: страховка обязана переживать повторный bootstrap.
        'install_admin_keys',
        'install_admin_keys',
      ].join('\n');
      execFileSync('bash', ['-c', script, 'probe', ED25519], { encoding: 'utf8' });
      expect(readFileSync(chownLog, 'utf8')).toContain('root:root');

      const path = join(dir, 'root', '.ssh', 'authorized_keys');
      const lines = readFileSync(path, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '');
      expect(lines).toEqual([ED25519]);

      // Через node, а не `stat`: у BSD и GNU разные флаги, и тест обязан
      // одинаково работать на macOS разработчика и на Linux в CI.
      expect((statSync(path).mode & 0o777).toString(8)).toBe('600');
      expect((statSync(join(dir, 'root', '.ssh')).mode & 0o777).toString(8)).toBe('700');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('не трогает чужие строки, которые уже лежали в файле', () => {
    const m = bootstrapSh.match(/^install_admin_keys\(\) \{[\s\S]*?^\}/m);
    const dir = mkdtempSync(join(tmpdir(), 'fd-adminkey-'));
    try {
      mkdirSync(join(dir, '.ssh'), { recursive: true });
      const path = join(dir, '.ssh', 'authorized_keys');
      writeFileSync(path, 'ssh-ed25519 AAAAexisting someone@else\n');
      const script = [
        'set -euo pipefail',
        `ADMIN_KEYS="${path}"`,
        'ADMIN_KEYS_LIST=("$1")',
        'log() { :; }',
        'warn() { :; }',
        'chown() { :; }',
        (m as RegExpMatchArray)[0],
        'install_admin_keys',
      ].join('\n');
      execFileSync('bash', ['-c', script, 'probe', ED25519], { encoding: 'utf8' });
      const lines = readFileSync(path, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '');
      expect(lines).toEqual(['ssh-ed25519 AAAAexisting someone@else', ED25519]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
