import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readAppVersion, DEV_VERSION } from '../app-version.js';

/** Каталог-однодневка в роли корня релиза (`FD_ASSET_DIR`). */
function stageRelease(contents?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fd-version-'));
  if (contents !== undefined) writeFileSync(join(dir, 'VERSION'), contents);
  return dir;
}

const staged: string[] = [];
function stage(contents?: string): string {
  const dir = stageRelease(contents);
  staged.push(dir);
  process.env.FD_ASSET_DIR = dir;
  return dir;
}

describe('readAppVersion', () => {
  afterEach(() => {
    delete process.env.FD_ASSET_DIR;
    for (const dir of staged.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('читает VERSION из корня релиза — тот же файл, что и CLI', () => {
    stage('0.15.0\n');
    expect(readAppVersion()).toBe('0.15.0');
  });

  it('rc-версия доезжает целиком', () => {
    stage('0.16.0-rc.7\n');
    expect(readAppVersion()).toBe('0.16.0-rc.7');
  });

  it('без файла — это разработка, а не «неизвестно»', () => {
    // Так выглядит запуск из исходников (tsx) и прогон тестов: файл VERSION
    // кладёт только assemble.sh, в репозитории его нет и быть не должно.
    stage();
    expect(readAppVersion()).toBe(DEV_VERSION);
  });

  it('нечитаемый VERSION (каталог вместо файла) не роняет панель', () => {
    const dir = stage();
    mkdirSync(join(dir, 'VERSION'));
    expect(readAppVersion()).toBe(DEV_VERSION);
  });

  it('пустой или пробельный файл считается отсутствующим', () => {
    stage('   \n');
    expect(readAppVersion()).toBe(DEV_VERSION);
  });

  it('мусор в файле не попадает в интерфейс', () => {
    // VERSION пишет наша же сборка, но файл лежит на чужом диске: его может
    // испортить оборванная распаковка или правка руками. Показать панели
    // произвольную строку с диска — это и мусор в углу экрана, и лишний
    // путь для чужого текста, поэтому форма проверяется, а не доверяется.
    stage('<script>alert(1)</script>');
    expect(readAppVersion()).toBe(DEV_VERSION);
  });

  it('слишком длинная строка отбрасывается целиком', () => {
    stage('1'.repeat(200));
    expect(readAppVersion()).toBe(DEV_VERSION);
  });

  it('берётся только первая строка — хвост файла игнорируется', () => {
    stage('0.15.0\nчто-то ещё\n');
    expect(readAppVersion()).toBe('0.15.0');
  });
});
