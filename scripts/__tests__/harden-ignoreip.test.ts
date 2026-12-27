// Флаг `--owner-ip` в scripts/harden-host.sh (ROADMAP §3.40).
//
// Зачем файл существует. `ignoreip` — это список источников, которые fail2ban
// не банит НИКОГДА. Владельцу он нужен: собственная панель уже выписывала ему
// бан (QA F-27), и второй машины под рукой может не быть. Но включённым по
// умолчанию он быть не должен: у домашнего провайдера адрес динамический, а
// протухшая запись в `ignoreip` — это дыра, про которую через месяц никто не
// помнит. Адрес уедет к другому абоненту, и перебор с него перестанут банить
// ровно тогда, когда это нужнее всего.
//
// Отсюда три вещи, которые проверяются здесь: по умолчанию список не меняется,
// значение флага валидируется НАСТОЯЩЕЙ функцией скрипта (оно уезжает строкой
// в конфиг, который читает root-демон), и справка флага честно называет цену.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HARDEN = path.join(ROOT, 'scripts', 'harden-host.sh');
const harden = readFileSync(HARDEN, 'utf8');

function fn(name: string): string {
  const m = harden.match(new RegExp(`\\n${name}\\(\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`));
  if (!m) throw new Error(`${name}() не найдена в harden-host.sh`);
  return `${name}() {\n${m[1]}\n}`;
}

/** Прогоняет настоящий валидатор из скрипта. */
function accepts(value: string): boolean {
  const r = spawnSync(
    'bash',
    ['-c', `${fn('valid_ignoreip')}\nvalid_ignoreip "$1"`, 'probe', value],
    { encoding: 'utf8' },
  );
  return r.status === 0;
}

/** Собирает строку `ignoreip` настоящей функцией скрипта. */
function ignoreipFor(owners: string[]): string {
  const decl = owners.length
    ? `OWNER_IPS=(${owners.map((o) => JSON.stringify(o)).join(' ')})`
    : 'OWNER_IPS=()';
  const r = spawnSync(
    'bash',
    [
      '-c',
      [
        'set -euo pipefail',
        'TRUSTED_NET="10.10.0.0/24"',
        decl,
        fn('compose_ignoreip'),
        'compose_ignoreip',
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(`compose_ignoreip упал:\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

describe('harden-host.sh --owner-ip — состав ignoreip', () => {
  it('по умолчанию — только свои сети, ни одного адреса владельца', () => {
    expect(ignoreipFor([])).toBe('127.0.0.1/8 ::1 10.10.0.0/24');
  });

  it('названный адрес добавляется в конец, не вытесняя своих', () => {
    expect(ignoreipFor(['203.0.113.7'])).toBe('127.0.0.1/8 ::1 10.10.0.0/24 203.0.113.7');
  });

  it('флаг повторяемый — например IPv4 и IPv6 разом', () => {
    expect(ignoreipFor(['203.0.113.7', '2001:db8::1'])).toBe(
      '127.0.0.1/8 ::1 10.10.0.0/24 203.0.113.7 2001:db8::1',
    );
  });
});

describe('harden-host.sh --owner-ip — валидация значения', () => {
  it('принимает адреса и подсети обеих версий', () => {
    for (const ok of ['203.0.113.7', '203.0.113.0/24', '2001:db8::1', '2001:db8::/32', '::1']) {
      expect(accepts(ok), `${ok} должен приниматься`).toBe(true);
    }
  });

  // Значение уезжает СТРОКОЙ в /etc/fail2ban/jail.d/*.local, который читает
  // root-демон. Пробел или перевод строки внутри — это уже вторая директива
  // в чужом файле, поэтому проверка идёт белым списком форм.
  it('отвергает всё, чем можно дописать конфигу вторую строку', () => {
    for (const bad of [
      '',
      '1.2.3.4 5.6.7.8',
      '1.2.3.4\nbantime = 0',
      '1.2.3.4;rm -rf /',
      'example.com',
      '$(id)',
      '../../etc/passwd',
    ]) {
      expect(accepts(bad), `${JSON.stringify(bad)} должен отвергаться`).toBe(false);
    }
  });
});

describe('harden-host.sh --owner-ip — проводка и справка', () => {
  it('флаг разбирается и накапливается, а не перезаписывается', () => {
    expect(harden).toMatch(/--owner-ip\)\s+OWNER_IPS\+=\("\$2"\); shift 2/);
  });

  it('значение проверяется валидатором ДО того, как попадёт в конфиг', () => {
    expect(harden).toMatch(/valid_ignoreip "\$\{ip\}" \|\| log_err/);
  });

  it('конфиг fail2ban берёт список из compose_ignoreip, а не собирает свой', () => {
    expect(harden).toMatch(/^ignoreip = \$\(compose_ignoreip\)$/m);
  });

  // Справка обязана называть цену: флаг, про который забыли, — это дыра.
  it('справка предупреждает про динамический адрес', () => {
    const help = spawnSync('bash', [HARDEN, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/--owner-ip/);
    expect(help.stdout).toMatch(/динамическ/i);
    expect(help.stdout).toMatch(/по умолчанию/i);
  });
});
