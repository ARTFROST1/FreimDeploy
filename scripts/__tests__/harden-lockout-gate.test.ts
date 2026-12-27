// Гейт от запирания в scripts/harden-host.sh (PLT-F1, живой прогон 2026-08-30).
//
// Зачем файл существует. Скрипт снимал вход по паролю, ни разу не проверив,
// есть ли на хосте хоть один authorized_keys. На чистом сервере с парольным
// входом документированная установка (`curl … | bash`) отрезала доступ
// насовсем: авто-откат sshd вооружается только при TTY, а `curl | bash` из
// автоматизации (CI, Ansible, nohup, `| tee`) — это как раз «без TTY».
// Вернуться удалось только через VNC-консоль хостера.
//
// Проверять это на живом хосте нельзя (тест, который запирает раннер, — плохой
// тест), поэтому здесь исполняется РОВНО та функция подсчёта ключей из
// harden-host.sh — она вырезается из файла и запускается в bash против
// временного дерева каталогов. Так регрессия ловится на самой логике, а не на
// формулировке комментария рядом с ней.
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const harden = readFileSync(path.join(ROOT, 'scripts', 'harden-host.sh'), 'utf8');

/** Тело `authorized_key_lines()` — исполняем настоящее, не копию. */
function keyCounterSource(): string {
  const m = harden.match(/authorized_key_lines\(\) \{\n([\s\S]*?)\n\}\n/);
  if (!m) throw new Error('authorized_key_lines() не найдена в harden-host.sh');
  return `authorized_key_lines() {\n${m[1]}\n}`;
}

/** Считает ключи функцией из скрипта, подсунув ей поддельный корень ФС. */
function countKeys(scanRoot: string): number {
  const out = execFileSync(
    'bash',
    [
      '-c',
      `${keyCounterSource()}\nFD_KEYSCAN_ROOT=${JSON.stringify(scanRoot)} authorized_key_lines`,
    ],
    { encoding: 'utf8' },
  );
  return Number(out.trim());
}

function box(): string {
  return mkdtempSync(path.join(tmpdir(), 'fd-harden-keys-'));
}

function putKeys(root: string, relDir: string, content: string): void {
  const dir = path.join(root, relDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'authorized_keys'), content);
}

describe('authorized_key_lines — считает ли хост «есть куда войти по ключу»', () => {
  it('пустой хост: ключей нет', () => {
    const root = box();
    try {
      expect(countKeys(root)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ключ root учитывается', () => {
    const root = box();
    try {
      putKeys(root, 'root/.ssh', 'ssh-ed25519 AAAAC3Nza key@host\n');
      expect(countKeys(root)).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ключи обычных пользователей тоже считаются', () => {
    const root = box();
    try {
      putKeys(root, 'home/deploy/.ssh', 'ssh-ed25519 AAAAC3Nza deploy@host\n');
      putKeys(root, 'home/ops/.ssh', 'ssh-rsa AAAAB3Nza ops@host\n');
      expect(countKeys(root)).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Ровно тот случай, ради которого гейт и написан: файл есть, ключей в нём
  // нет. Проверка «файл существует» пропустила бы такой хост в запирание.
  it('пустой файл и одни комментарии — это ноль ключей, а не «файл есть»', () => {
    const root = box();
    try {
      putKeys(root, 'root/.ssh', '\n# ключ временно убран\n   \n');
      expect(countKeys(root)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Тело проверки эффективного конфига из секции 5e — от `eff="$(sshd_effective)"`
 * до закрывающего `fi` того же уровня. Исполняем НАСТОЯЩЕЕ: именно здесь гейт
 * «не запирать» ронял весь прогон (PLT-F1, вторая половина, 2026-09-03).
 */
function effectiveCheckSource(): string {
  const m = harden.match(/\n {2}eff="\$\(sshd_effective\)"\n([\s\S]*?)\n {2}fi\n/);
  if (!m) throw new Error('проверка эффективного конфига (5e) не найдена в harden-host.sh');
  return `  eff="$(sshd_effective)"\n${m[1]}\n  fi`;
}

/**
 * Гоняет этот блок в bash с подставленным выводом `sshd -T`.
 * Возвращает код выхода и то, дошло ли исполнение до конца блока.
 */
function runEffectiveCheck(opts: { keepPassword: boolean; effective: string }): {
  code: number;
  reachedEnd: boolean;
  out: string;
} {
  const script = [
    'set -euo pipefail',
    'log_warn() { echo "WARN: $*"; }',
    'log_info() { echo "INFO: $*"; }',
    'log_err()  { echo "ERR: $*" >&2; exit 1; }',
    `sshd_effective() { printf '%s\\n' "\${FD_FAKE_EFF}"; }`,
    `KEEP_PASSWORD_LOGIN=${opts.keepPassword ? 'true' : 'false'}`,
    effectiveCheckSource(),
    'echo REACHED_END',
  ].join('\n');
  const res = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, FD_FAKE_EFF: opts.effective },
  });
  const out = `${res.stdout}${res.stderr}`;
  return { code: res.status ?? -1, reachedEnd: out.includes('REACHED_END'), out };
}

/** Что печатает `sshd -T` после нашего drop-in'а в ветке «ключей нет». */
const EFF_PASSWORDS_KEPT = [
  'permitrootlogin yes',
  'passwordauthentication yes',
  'kbdinteractiveauthentication no',
  'pubkeyauthentication yes',
].join('\n');

/** …и в обычной, захардненной ветке. */
const EFF_HARDENED = [
  'permitrootlogin prohibit-password',
  'passwordauthentication no',
  'kbdinteractiveauthentication no',
  'pubkeyauthentication yes',
].join('\n');

describe('harden-host.sh 5e — проверка эффективного конфига не спорит с гейтом', () => {
  // Регресс на вторую половину PLT-F1. Гейт 5c-bis честно оставлял пароли
  // включёнными, drop-in уезжал с `PasswordAuthentication yes`, а следующая же
  // проверка требовала `no` БЕЗУСЛОВНО — log_err выходил кодом 1 ДО reload,
  // до установки root-хелперов и sudoers. То есть на хосте без ключей гейт
  // не «оставлял пароли», а отменял хардненинг целиком, молча.
  it('ключей нет: пароли включены, а прогон доходит до конца', () => {
    const r = runEffectiveCheck({ keepPassword: true, effective: EFF_PASSWORDS_KEPT });
    expect(r.code, `блок вышел с ошибкой:\n${r.out}`).toBe(0);
    expect(r.reachedEnd).toBe(true);
  });

  it('обычная ветка: захардненный конфиг проходит молча', () => {
    const r = runEffectiveCheck({ keepPassword: false, effective: EFF_HARDENED });
    expect(r.code, r.out).toBe(0);
    expect(r.reachedEnd).toBe(true);
  });

  // Вторая половина того же инварианта: смягчение не должно стать дырой.
  it('без гейта пароли в эффективном конфиге — по-прежнему стоп до reload', () => {
    const r = runEffectiveCheck({ keepPassword: false, effective: EFF_PASSWORDS_KEPT });
    expect(r.code).toBe(1);
    expect(r.reachedEnd).toBe(false);
  });

  it('пустой вывод sshd -T не роняет ни одну из веток', () => {
    for (const keepPassword of [true, false]) {
      const r = runEffectiveCheck({ keepPassword, effective: '' });
      expect(r.code, r.out).toBe(0);
      expect(r.reachedEnd).toBe(true);
    }
  });

  // Ключей нет, пароли мы просили оставить, а эффективный конфиг их всё-таки
  // не показывает — значит нас перекрывает чужой drop-in. Реального ухудшения
  // тут нет (reload оставит вход таким же, каким он был), но человек обязан
  // это увидеть: сказать вслух и продолжить.
  it('ключей нет, но пароли перекрыты чужим конфигом — громкое предупреждение, не отказ', () => {
    const r = runEffectiveCheck({ keepPassword: true, effective: EFF_HARDENED });
    expect(r.code, r.out).toBe(0);
    expect(r.reachedEnd).toBe(true);
    expect(r.out).toMatch(/WARN:/);
  });
});

describe('harden-host.sh — проводка гейта', () => {
  it('пароли снимаются только когда KEEP_PASSWORD_LOGIN не выставлен', () => {
    // Блок аутентификации собирается ветвлением ДО heredoc'а; в ветке
    // «ключей нет» вход по паролю обязан остаться включённым.
    const m = harden.match(
      /if \[\[ "\$\{KEEP_PASSWORD_LOGIN\}" == "true" \]\]; then\n\s*SSHD_AUTH_BLOCK="([\s\S]*?)"\nelse\n\s*SSHD_AUTH_BLOCK="([\s\S]*?)"\nfi/,
    );
    expect(m, 'ветвление SSHD_AUTH_BLOCK не найдено').toBeTruthy();
    const [, keptBranch, hardenedBranch] = m!;
    expect(keptBranch).toMatch(/^PasswordAuthentication yes$/m);
    expect(keptBranch).toMatch(/^PermitRootLogin yes$/m);
    expect(hardenedBranch).toMatch(/^PasswordAuthentication no$/m);
    expect(hardenedBranch).toMatch(/^PermitRootLogin prohibit-password$/m);
    expect(hardenedBranch).toMatch(/^AuthenticationMethods publickey$/m);
  });

  it('оставленный пароль не проваливает verification gate, но и не выдаётся за PASS', () => {
    expect(harden).toMatch(/warn_check "sshd: вход по паролю оставлен/);
    // Тот же участок в ветке без гейта обязан остаться критическим провалом.
    expect(harden).toMatch(/fail "sshd: вход по паролю НЕ отключён" crit/);
  });

  it('осознанное запирание возможно только явным флагом', () => {
    expect(harden).toMatch(/--allow-password-lockout\) ALLOW_PASSWORD_LOCKOUT=true/);
    expect(harden).toMatch(/ALLOW_PASSWORD_LOCKOUT="\$\{FD_ALLOW_PASSWORD_LOCKOUT:-false\}"/);
  });
});
