import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { qrMatrix, qrPath, qrViewBox, QR_QUIET_ZONE } from '../qr-code';

const SRC = resolve(import.meta.dirname, '../..');
const REPO = resolve(SRC, '../..');

const OTPAUTH =
  'otpauth://totp/Freim%20Deploy:owner?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Freim%20Deploy&algorithm=SHA1&digits=6&period=30';

describe('qrMatrix', () => {
  it('матрица квадратная и достаточного размера для otpauth-ссылки', () => {
    const m = qrMatrix(OTPAUTH);
    // Версия 1 — 21 модуль, дальше по 4 на версию. Такая ссылка не влезает в
    // маленькие версии, поэтому проверяем и нижнюю границу.
    expect(m.size).toBeGreaterThanOrEqual(21);
    expect((m.size - 21) % 4).toBe(0);
    expect(m.modules).toHaveLength(m.size);
    for (const row of m.modules) expect(row).toHaveLength(m.size);
  });

  /**
   * Поисковые узоры — три угла, 7×7, рамка тёмная, внутри светлое кольцо,
   * центр 3×3 тёмный. Именно по ним сканер находит код, и именно эта проверка
   * отличает «нарисовали настоящий QR» от «нарисовали шум»: любая ошибка в
   * компоновке матрицы (перепутанные строка/столбец, сдвиг на модуль) ломает
   * их первой.
   */
  it.each([
    ['левый верхний', 0, 0],
    ['правый верхний', 0, -7],
    ['левый нижний', -7, 0],
  ])('поисковый узор на месте: %s', (_name, rowOff, colOff) => {
    const m = qrMatrix(OTPAUTH);
    const r0 = rowOff < 0 ? m.size + rowOff : rowOff;
    const c0 = colOff < 0 ? m.size + colOff : colOff;
    const at = (r: number, c: number): boolean => m.modules[r0 + r]![c0 + c]!;

    for (let i = 0; i < 7; i++) {
      expect(at(0, i), 'верхняя грань рамки').toBe(true);
      expect(at(6, i), 'нижняя грань рамки').toBe(true);
      expect(at(i, 0), 'левая грань рамки').toBe(true);
      expect(at(i, 6), 'правая грань рамки').toBe(true);
    }
    for (let i = 1; i < 6; i++) {
      expect(at(1, i), 'светлое кольцо сверху').toBe(false);
      expect(at(5, i), 'светлое кольцо снизу').toBe(false);
    }
    for (let r = 2; r <= 4; r++) {
      for (let c = 2; c <= 4; c++) expect(at(r, c), 'тёмный центр 3×3').toBe(true);
    }
  });

  it('четвёртый угол поискового узора НЕ несёт — иначе это не QR', () => {
    const m = qrMatrix(OTPAUTH);
    const r0 = m.size - 7;
    const c0 = m.size - 7;
    const frame = [0, 1, 2, 3, 4, 5, 6].map((i) => m.modules[r0]![c0 + i]!);
    expect(frame.every(Boolean)).toBe(false);
  });

  it('разные данные дают разные матрицы, одинаковые — одинаковые', () => {
    expect(qrMatrix(OTPAUTH)).toEqual(qrMatrix(OTPAUTH));
    expect(qrMatrix(OTPAUTH)).not.toEqual(qrMatrix(`${OTPAUTH}&x=1`));
  });

  it('пустые данные — отказ, а не пустая картинка', () => {
    // Молча нарисованный квадрат означал бы, что владелец отсканировал ничто.
    expect(() => qrMatrix('')).toThrow(/пустые данные/);
  });
});

describe('qrPath', () => {
  it('по одному подпути на каждый тёмный модуль', () => {
    const m = qrMatrix(OTPAUTH);
    const dark = m.modules.flat().filter(Boolean).length;
    const path = qrPath(m);
    expect(path.match(/M/g) ?? []).toHaveLength(dark);
    expect(dark).toBeGreaterThan(0);
  });

  it('первый подпуть указывает на первый тёмный модуль — левый верхний угол', () => {
    const path = qrPath(qrMatrix(OTPAUTH));
    expect(path.startsWith('M0 0h1v1h-1z')).toBe(true);
  });

  it('модули рисуются вплотную — без щелей на дробном масштабе', () => {
    // `h1v1` ровно на модуль. Любой зазор (0.9) даёт волосяные щели, и код
    // перестаёт сканироваться на части экранов.
    expect(qrPath(qrMatrix(OTPAUTH))).not.toMatch(/h0\.|v0\./);
  });
});

describe('qrViewBox', () => {
  it('оставляет тихую зону с обеих сторон', () => {
    const m = qrMatrix(OTPAUTH);
    expect(qrViewBox(m)).toBe(`${-QR_QUIET_ZONE} ${-QR_QUIET_ZONE} ${m.size + 8} ${m.size + 8}`);
  });

  it('тихая зона — 4 модуля, как требует спецификация', () => {
    // Меньше — сканеры не находят границу кода на светлом фоне.
    expect(QR_QUIET_ZONE).toBe(4);
  });
});

describe('F-28: страница «Безопасность» показывает QR при настройке TOTP', () => {
  const page = readFileSync(join(SRC, 'pages/security.tsx'), 'utf8');

  it('рисует матрицу из чистого модуля, а не сама', () => {
    expect(page).toContain("from '@/lib/qr-code'");
    expect(page).toContain('qrMatrix(');
  });

  it('QR кодирует otpauth-URI, а не голый секрет', () => {
    // Голый секрет аутентификатор не примет: в URI ещё issuer, алгоритм,
    // число цифр и период.
    const block = page.slice(page.indexOf('function TotpQr'), page.indexOf('function TotpSection'));
    expect(block).toContain('uri');
    expect(block).not.toMatch(/qrMatrix\(\s*secret\s*\)/);
  });

  it('картинка инлайновая (svg), без внешнего запроса', () => {
    // Внешний генератор QR означал бы отправку секрета второго фактора на
    // чужой сервер, а CSP панели — `script-src \'self\'`.
    const block = page.slice(page.indexOf('function TotpQr'), page.indexOf('function TotpSection'));
    expect(block).toContain('<svg');
    expect(block).not.toMatch(/https?:\/\//);
  });

  it('ручной ввод ключа остался — QR не единственный путь', () => {
    // Аутентификаторы без камеры (1Password на десктопе) существуют.
    expect(page).toContain('setupData.secret');
  });

  it('зависимость объявлена ровно там, где используется', () => {
    const uiPkg = JSON.parse(readFileSync(join(SRC, '../package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(uiPkg.dependencies['qrcode-generator']).toBeDefined();
    // Правило AGENTS.md №8: пакет выбран за отсутствие транзитивных
    // зависимостей — если они появятся, это решение надо пересмотреть.
    const dep = JSON.parse(
      readFileSync(
        join(
          REPO,
          'node_modules/.pnpm/qrcode-generator@2.0.4/node_modules/qrcode-generator/package.json',
        ),
        'utf8',
      ),
    ) as { dependencies?: Record<string, string>; scripts?: Record<string, string> };
    expect(dep.dependencies ?? {}).toEqual({});
    // И никаких install-хуков: pnpm их блокирует, но лучше знать заранее.
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
      expect(dep.scripts?.[hook]).toBeUndefined();
    }
  });
});
