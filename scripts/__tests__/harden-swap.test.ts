// Swap на малопамятных хостах (PLT-F6, ROADMAP §1.8; секция 3d в
// scripts/harden-host.sh).
//
// Зачем файл существует. Тариф «1 ГБ» даёт `MemTotal` ~960 МиБ, панель занимает
// ~400 МБ ДО первой сборки, а сборка Astro со ~120 МБ картинок на такой машине
// проходит только за счёт swap (живой прогон 2026-08-30). В коде проверки
// памяти не было нигде — ни в установщике, ни в хардненинге, ни в сканере, —
// поэтому «почему деплой убит OOM» каждый раз выяснялось руками.
//
// Заводить файл подкачки на ЧУЖОМ сервере — вмешательство, поэтому здесь
// проверяется не только «завёл», но и «не завёл»: при достаточной памяти, при
// уже существующем swap, при нехватке места на диске и по флагу отказа. Все
// решения принимает одна чистая функция, её и гоняем настоящей.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HARDEN = path.join(ROOT, 'scripts', 'harden-host.sh');
const harden = readFileSync(HARDEN, 'utf8');
/** Только исполняемые строки: комментарии объясняют в том числе то, чего в коде нет. */
const code = harden
  .split('\n')
  .filter((l) => !l.trim().startsWith('#'))
  .join('\n');

function fn(name: string): string {
  const m = harden.match(new RegExp(`\\n${name}\\(\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`));
  if (!m) throw new Error(`${name}() не найдена в harden-host.sh`);
  return `${name}() {\n${m[1]}\n}`;
}

/** Константа-порог из самого скрипта — не копия. */
function constant(name: string): string {
  const m = harden.match(new RegExp(`^${name}=(\\S+)`, 'm'));
  if (!m) throw new Error(`${name} не найдена в harden-host.sh`);
  return m[1];
}

function bash(body: string): { status: number; out: string } {
  const r = spawnSync('bash', ['-c', body], { encoding: 'utf8' });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

/** Настоящая функция решения: сколько МиБ swap заводить (0 — не заводить). */
function targetMib(memKib: number, availMib: number): number {
  const r = bash(
    [
      'set -euo pipefail',
      `SWAP_LOW_MEM_KIB=${constant('SWAP_LOW_MEM_KIB')}`,
      fn('swap_target_mib'),
      `swap_target_mib ${memKib} ${availMib}`,
    ].join('\n'),
  );
  if (r.status !== 0) throw new Error(`swap_target_mib упал:\n${r.out}`);
  return Number(r.out.trim());
}

/** Настоящая проверка «swap уже есть» против поддельного /proc/swaps. */
function hasSwap(content: string | null): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), 'fd-swaps-'));
  try {
    let env = `FD_SWAPS_FILE=${JSON.stringify(path.join(dir, 'nope'))}`;
    if (content !== null) {
      const f = path.join(dir, 'swaps');
      writeFileSync(f, content);
      env = `FD_SWAPS_FILE=${JSON.stringify(f)}`;
    }
    return bash([fn('has_swap'), `${env} has_swap`].join('\n')).status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GIB_KIB = 1024 * 1024;

describe('harden-host.sh 3d — когда заводить swap (PLT-F6)', () => {
  it('тариф «1 ГБ» (960 МиБ) с местом на диске получает 2 ГиБ swap', () => {
    expect(targetMib(960 * 1024, 8000)).toBe(2048);
  });

  it('места впритык — 1 ГиБ вместо двух, а не отказ', () => {
    expect(targetMib(960 * 1024, 5000)).toBe(1024);
  });

  // Забить диск на чужом сервере хуже, чем оставить его без swap: без swap
  // упадёт сборка, а с полным диском ляжет всё, включая уже живые сайты.
  it('места мало — не заводим вовсе', () => {
    expect(targetMib(960 * 1024, 3000)).toBe(0);
  });

  it('памяти достаточно — не заводим, сколько бы места ни было', () => {
    expect(targetMib(2 * GIB_KIB, 50000)).toBe(0);
    expect(targetMib(4 * GIB_KIB, 50000)).toBe(0);
  });

  it('порог 1.5 ГиБ — строгий: ровно 1.5 уже достаточно', () => {
    expect(targetMib(1536 * 1024, 8000)).toBe(0);
    expect(targetMib(1536 * 1024 - 1, 8000)).toBe(2048);
  });
});

describe('harden-host.sh 3d — has_swap', () => {
  it('пустой /proc/swaps (один заголовок) — swap нет', () => {
    expect(hasSwap('Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n')).toBe(false);
  });

  it('строка под заголовком — swap есть', () => {
    expect(
      hasSwap(
        'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/swapfile\tfile\t\t2097148\t\t0\t\t-2\n',
      ),
    ).toBe(true);
  });

  it('нечитаемый /proc/swaps — считаем, что swap нет (не падаем)', () => {
    expect(hasSwap(null)).toBe(false);
  });
});

describe('harden-host.sh 3d — проводка секции', () => {
  it('от файла подкачки можно отказаться флагом', () => {
    expect(harden).toMatch(/--no-swap\)\s+MAKE_SWAP=false/);
    expect(harden).toMatch(/MAKE_SWAP="\$\{FD_NO_SWAP:\+false\}"|MAKE_SWAP=true/);
  });

  // fallocate на btrfs и на XFS оставляет дыры, и `swapon` отказывает или,
  // что хуже, файл оказывается непригоден позже. dd работает везде одинаково.
  // Смотрим на КОД, а не на весь файл: слово fallocate есть в комментарии,
  // который объясняет, почему его тут нет.
  it('файл создаётся dd, а не fallocate', () => {
    expect(code).toMatch(/dd if=\/dev\/zero of="\$\{SWAP_FILE\}"/);
    expect(code).not.toMatch(/fallocate/);
  });

  it('права 600 выставляются ДО mkswap', () => {
    const i = code.indexOf('chmod 600 "${SWAP_FILE}"');
    const j = code.indexOf('mkswap');
    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(i);
  });

  // Контейнер (OpenVZ/LXC) не даёт swapon вовсе. Это не повод ронять
  // провижининг: остальная базовая линия применима и полезна.
  it('неудачный swapon — предупреждение и уборка за собой, не выход', () => {
    expect(harden).toMatch(/swapon .*\|\|/);
    expect(harden).toMatch(/не удалось включить swap/i);
  });

  it('запись в fstab идемпотентна — по grep, а не безусловным дописыванием', () => {
    expect(harden).toMatch(/grep -q[^\n]*\/etc\/fstab/);
  });
});
