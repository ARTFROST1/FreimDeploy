// Подготовка хоста идёт ДВУМЯ входами, и они обязаны обещать одно и то же.
//
// `scripts/bootstrap-server.sh` готовит УПРАВЛЯЕМЫЙ сервер, `scripts/prepare-host.sh`
// — хост самой панели, когда на него же деплоят проекты (owner-режим, GUIDE §3
// называет это «допустимо для старта»). Списки того, что они ставят, живут
// порознь, и расхождение между ними — известный повторяющийся дефект: сперва
// `fd-mtls` не попал в prepare-host, потом ШЕСТЬ файлов бэкапов и вендоренные
// restic/sqlite3 не попали в bootstrap (PLT-F21). Файлы-хелперы с тех пор
// заперты тестом `backup-provisioning-wiring.test.ts`.
//
// А вот APT-ПАКЕТЫ заперты не были — и разошлись третий раз. bootstrap ставил
// `python3-venv`/`python3-pip`, prepare-host не ставил ничего, поэтому на хосте
// панели питон-сервис падал на `python3 -m venv` в середине деплоя: репозиторий
// уже склонирован, сборка идёт. Поймано на живом переезде FNO 2026-09-06.
//
// Тест держит именно те пакеты, без которых ДЕПЛОЙ не работает. Всё, что нужно
// только удалённому серверу (fail2ban, unattended-upgrades — их ставит
// harden-host.sh, а на хосте панели база уже своя), сюда не входит осознанно.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/**
 * Пакеты, без которых деплой на хост НЕВОЗМОЖЕН — обе точки подготовки обязаны
 * их обеспечивать. Добавляешь сюда — добавь в оба скрипта, иначе тест упадёт.
 */
const DEPLOY_CRITICAL_PACKAGES = ['python3-venv', 'python3-pip'];

describe('подготовка хоста: пакеты не расходятся между двумя входами', () => {
  it.each(DEPLOY_CRITICAL_PACKAGES)('bootstrap-server.sh обеспечивает %s', (pkg) => {
    expect(read('scripts/bootstrap-server.sh')).toContain(pkg);
  });

  it.each(DEPLOY_CRITICAL_PACKAGES)('prepare-host.sh обеспечивает %s', (pkg) => {
    expect(read('scripts/prepare-host.sh')).toContain(pkg);
  });

  it('prepare-host.sh не зовёт apt вслепую — сначала проверяет ensurepip', () => {
    // Установка требует блокировки apt и сетевого раунда, а prepare-host
    // выполняется на КАЖДОМ `frostdeploy update`. Безусловный apt-get сделал бы
    // каждое обновление платформы дороже без причины: `ensurepip --version`
    // ничего не устанавливает и отвечает мгновенно.
    const src = read('scripts/prepare-host.sh');
    const check = src.indexOf('ensurepip');
    const install = src.indexOf('apt-get install -y -qq python3-venv');
    expect(check).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(-1);
    expect(check).toBeLessThan(install);
  });

  it('неудача apt не роняет подготовку хоста', () => {
    // Панель и node-проекты от питона не зависят: упасть здесь значило бы
    // сломать `frostdeploy update` всему парку из-за пакета, который нужен
    // меньшинству. Питон-деплой и без того упрётся в свой preflight
    // (pipeline/python.ts) с внятным текстом.
    const src = read('scripts/prepare-host.sh');
    const block = src.slice(src.indexOf('# ── Python:'), src.indexOf('# ── Client-portal'));
    expect(block).toContain('НЕ УДАЛОСЬ');
    expect(block).not.toMatch(/\|\|\s*(exit|fail)\b/);
  });
});
