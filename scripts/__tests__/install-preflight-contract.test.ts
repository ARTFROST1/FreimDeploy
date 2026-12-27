/**
 * Установщик панели: порядок предполётных проверок и проброс флагов харднинга.
 *
 * Оба правила ниже — про ПОРЯДОК команд в bash, а не про поведение функции,
 * поэтому обычными тестами они не видны, а цена ошибки — чужой сервер под
 * root'ом.
 *
 *   * §1.6: матрица поддерживаемых ОС обязана печататься ДО первого `apt-get`.
 *     Пока проверка `/etc/os-release` стояла ниже установки `jq`, пользователь
 *     RHEL или Arch видел `apt-get: command not found` — сообщение про пакетный
 *     менеджер вместо сообщения «эта ОС не поддерживается». Диагностика,
 *     которая называет не ту причину, хуже отсутствия диагностики.
 *   * §3.48: флаги `--owner-ip` и `--no-swap` приехали в `harden-host.sh`
 *     волной 1 и были доступны ТОЛЬКО при прямом запуске скрипта. Установщик
 *     панели — основной (и для большинства владельцев единственный) путь, по
 *     которому харднинг вообще применяется: `install.sh` → `prepare-host.sh` →
 *     `harden-host.sh`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const installSh = read('scripts/dist/install.sh');
const prepareSh = read('scripts/prepare-host.sh');
const hardenSh = read('scripts/harden-host.sh');

/**
 * Тот же текст, но строки-комментарии забиты пробелами. Смещения сохраняются,
 * поэтому индексы сравнимы с индексами по оригиналу — а слова вроде
 * `apt-get update` из пояснительного комментария больше не выдают себя за
 * команду.
 */
const codeOnly = (text: string): string =>
  text
    .split('\n')
    .map((l) => (/^\s*#/.test(l) ? ' '.repeat(l.length) : l))
    .join('\n');

const installCode = codeOnly(installSh);

describe('§1.6: неподдерживаемая ОС объявляется ДО первого apt', () => {
  it('проверка /etc/os-release стоит раньше любого вызова apt-get', () => {
    const osCheck = installCode.indexOf('/etc/os-release');
    const apt = installCode.indexOf('apt-get');
    expect(osCheck, 'проверка ОС пропала из install.sh').toBeGreaterThan(-1);
    expect(apt, 'apt-get пропал из install.sh').toBeGreaterThan(-1);
    expect(osCheck).toBeLessThan(apt);
  });

  it('вердикт «Unsupported OS» печатается раньше установки jq', () => {
    const verdict = installCode.indexOf('Unsupported OS');
    const jq = installCode.indexOf('command -v jq');
    expect(verdict).toBeGreaterThan(-1);
    expect(jq, 'установка jq пропала').toBeGreaterThan(-1);
    expect(verdict).toBeLessThan(jq);
  });

  it('проверка root по-прежнему самая первая из проверок хоста', () => {
    const root = installCode.indexOf('id -u');
    const osCheck = installCode.indexOf('/etc/os-release');
    expect(root).toBeGreaterThan(-1);
    expect(root).toBeLessThan(osCheck);
  });
});

describe('§3.48: install.sh пробрасывает --owner-ip и --no-swap в харднинг', () => {
  it('установщик разбирает оба флага', () => {
    expect(installSh, 'install.sh не разбирает --owner-ip').toContain('--owner-ip)');
    expect(installSh, 'install.sh не разбирает --no-swap').toContain('--no-swap)');
  });

  it('оба уезжают в prepare-host.sh окружением FD_OWNER_IP/FD_NO_SWAP', () => {
    // Окружением, а не argv: между install.sh и harden-host.sh стоит
    // prepare-host.sh, который зовут ещё и `frostdeploy update` и ручной
    // прогон, — argv-контракт пришлось бы держать согласованным во всех трёх.
    expect(installSh).toMatch(/FD_OWNER_IP=/);
    expect(installSh).toMatch(/FD_NO_SWAP=/);
  });

  it('harden-host.sh действительно читает эти переменные', () => {
    expect(hardenSh).toContain('${FD_OWNER_IP:-}');
    expect(hardenSh).toContain('${FD_NO_SWAP:-}');
  });

  it('prepare-host.sh не съедает окружение по дороге', () => {
    // Он зовёт `bash harden-host.sh` обычным вызовом — окружение наследуется.
    // Тест ловит появление `env -i` / `sudo` без `-E` на этом пути.
    const call = prepareSh.match(/bash "\$\{HARDEN_SH\}"[^\n]*/);
    expect(call, 'вызов harden-host.sh пропал из prepare-host.sh').not.toBeNull();
    expect((call as RegExpMatchArray)[0]).not.toMatch(/\benv -i\b/);
  });

  it('--owner-ip повторяем: несколько адресов складываются, а не затирают друг друга', () => {
    // Тот же контракт, что у harden-host.sh: флаг накопительный.
    const block = installSh.slice(installSh.indexOf('--owner-ip)'), installSh.length).slice(0, 400);
    expect(block).toMatch(/OWNER_IPS\+=\(/);
  });
});
