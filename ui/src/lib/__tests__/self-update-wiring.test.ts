import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ru } from '../../i18n';

/**
 * Замок карточки «Обновления» (спека 2026-09-07-self-update, §5.1–5.3).
 *
 * Читает `.tsx` ТЕКСТОМ по той же причине, что и `about-wiring.test.ts`:
 * `ui/vitest.config.ts` не поднимает jsdom и берёт только `*.test.ts`
 * (инвариант 5 карты docs/map/ui.md).
 *
 * Четыре шва, и каждый ломается МОЛЧА — без падения сборки и без ошибки в
 * консоли:
 *   1. карточка не смонтирована в `platformWide` — обновляться из панели
 *      попросту негде, а сервер при этом всё умеет;
 *   2. разметка зовёт ключ, которого нет в словаре, — на экране `undefined`;
 *   3. подпись осталась в JSX кириллицей — зона «платформа» разъезжается
 *      (см. `platform-i18n-extraction.test.ts`);
 *   4. витрина не знает четырёх новых маршрутов — гость видит пустую
 *      карточку вместо кнопки, ради которой всё это и делалось.
 */

const REPO = resolve(import.meta.dirname, '../../../..');

/** Комментарии не в счёт: они по-русски и объясняют, ПОЧЕМУ так сделано. */
function code(source: string): string {
  return source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

function read(rel: string): string {
  return code(readFileSync(resolve(REPO, rel), 'utf8'));
}

const section = read('ui/src/components/settings-update-section.tsx');
const page = read('ui/src/pages/platform-settings.tsx');
const sidebar = read('ui/src/components/sidebar.tsx');
const about = read('ui/src/pages/about.tsx');
const lib = read('ui/src/lib/self-update.ts');
const install = readFileSync(resolve(REPO, 'ui/src/demo/install.ts'), 'utf8');

/** Ключи словаря, которые разметка реально зовёт: `t('key')` и `ru.key(`. */
function calledKeys(source: string): Set<string> {
  return new Set<string>([
    ...[...source.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'\s*\)/g)].map((m) => m[1] as string),
    ...[...source.matchAll(/\bru\.([A-Za-z0-9_]+)\s*\(/g)].map((m) => m[1] as string),
  ]);
}

describe('карточка «Обновления» — место на странице', () => {
  it('секция — единственное место версии и закрыта manage_settings', () => {
    expect(about).toContain("import { UpdateSection } from '@/components/settings-update-section'");
    expect(about).toContain("can(user, 'manage_settings') && <UpdateSection />");
    expect(about).not.toContain('fetchSystemMetrics');
    expect(section.match(/platformSettingsUpdateInstalled/g)).toHaveLength(1);
    expect(page).not.toContain('<UpdateSection />');
  });

  it('рядом с версией одно основное действие: проверить или обновить', () => {
    expect(ru.platformSettingsUpdateCheck).toBe('Проверить обновления');
    expect(section).toContain('status.updateAvailable && latestVersion ? onStart :');
    expect(section).toContain('ru.platformSettingsUpdateButton(latestVersion)');
    expect(section).not.toContain('platformSettingsUpdateAvailable');
  });

  it('карточка спрашивает подтверждение общим диалогом панели, а не своим', () => {
    // Список подтверждений «по месту» закрыт (`confirm-wiring.test.ts`):
    // новое подтверждение по умолчанию императивное.
    expect(section).toContain("import { confirmAction } from '@/components/confirm-dialog'");
    expect(section).toContain('await confirmAction(');
  });

  it('опрос ускоряется на время прогона и не ретраится', () => {
    // 60 с в покое против 3 с в прогоне — иначе владелец смотрит на
    // «Обновляется…» минуту после того, как всё закончилось. Само правило
    // живёт в `lib/self-update.ts` (`pollIntervalMs`) и покрыто тестом там;
    // здесь стережётся то, что карточка его ЗОВЁТ, а не считает интервал сама.
    expect(lib).toContain('60_000');
    expect(lib).toContain('3_000');
    expect(section).toContain('pollIntervalMs(');
    expect(section).toContain('retry: false');
  });

  it('опрос статуса не ретраится и на уровне http-клиента', () => {
    // Иначе штатный рестарт панели сыплет тостами «Нет связи с сервером»
    // поверх собственного индикатора «Панель перезапускается…».
    const api = read('ui/src/api/system.ts');
    expect(api).toMatch(/'\/api\/system\/update',\s*\{\s*retries: 0\s*\}/);
  });

  it('после успеха страница перезагружается один раз', () => {
    // Новый релиз — новый бандл SPA; без reload владелец остаётся на старом.
    expect(section).toContain('window.location.reload()');
    expect(section).toContain('useRef');
  });

  it('перезагрузку не отменяет собственный cleanup эффекта', () => {
    // Ревью, находка 2: `return () => clearTimeout(timer)` снимал уже
    // взведённый таймер на любом перезапуске эффекта (ключ `['self-update']`
    // общий с сайдбаром), а флаг `reloaded` не давал взвести новый — вкладка
    // молча оставалась на старом бандле. Зависимость эффекта — примитив
    // `doneVersion`, а не объект статуса.
    const effect = section.slice(
      section.indexOf('const doneVersion'),
      section.indexOf('const check = useMutation'),
    );
    expect(effect, 'блок эффекта не найден').toContain('window.location.reload()');
    expect(effect).not.toContain('clearTimeout');
    expect(effect).toContain('}, [doneVersion]);');
  });

  it('причина блокировки видна и в терминальных состояниях, а не только в покое', () => {
    // Ревью: `progress === 'idle' && reason` прятал объяснение ровно там, где
    // оно нужнее всего — после `lost`/`failed`/`noop` кнопка могла остаться
    // серой (например `queue_busy` от поднявшегося воркера) без единого слова
    // почему. Отключённая кнопка без объяснения — тупик.
    const decl = section.slice(
      section.indexOf('const reasonVisible'),
      section.indexOf('async function onStart'),
    );
    expect(decl, 'объявление reasonVisible не найдено').toContain("progress === 'lost'");
    expect(decl).toContain("progress === 'failed'");
    expect(decl).toContain("progress === 'noop'");
    expect(section).toContain('{reasonVisible && reason && (');
  });

  it('тумблер автообновления читает состояние из статуса, а не из ответа настроек', () => {
    // Оба источника показывают ключ `self_update_auto_enabled`, но статус
    // приходит первым запросом карточки: с `settings` единственным источником
    // включённая автоматика моргала выключенной на первом кадре.
    expect(section).toContain('const autoEnabled = status?.auto.enabled ??');
    expect(section).toContain('checked={autoEnabled}');
  });

  it('у ожидания рестарта есть потолок', () => {
    // Спека §5.1: ждём до 3 минут. Без потолка карточка успокаивала бы
    // владельца ровно тогда, когда сервер не поднялся вовсе.
    expect(lib).toContain('RESTART_CEILING_MS');
    expect(section).toContain('restartingSince');
    expect(ru.platformSettingsUpdateLost('sudo frostdeploy status')).toContain('3 минуты');
  });
});

describe('карточка «Обновления» — подписи', () => {
  it('каждый ключ, который зовёт секция/сайдбар/about/хелперы, есть в словаре', () => {
    const missing = [
      ...calledKeys(section),
      ...calledKeys(sidebar),
      ...calledKeys(about),
      ...calledKeys(lib),
    ].filter((key) => !(key in ru));
    expect(missing).toEqual([]);
  });

  it('ключей у секции не ноль — иначе тест выше проходит на пустом месте', () => {
    expect(calledKeys(section).size).toBeGreaterThan(10);
  });

  it('в секции нет кириллицы вне комментариев', () => {
    const offenders = section
      .split('\n')
      .filter((line) => /[А-Яа-яЁё]/.test(line))
      .map((line) => line.trim());
    expect(offenders, 'подпись обязана уехать в ui/src/i18n/platform.ts').toEqual([]);
  });

  it('команда ручного обновления — литерал в коде, а не строка словаря', () => {
    expect(lib).toContain('sudo frostdeploy update');
    const frozen = Object.entries(ru)
      .filter(([, v]) => typeof v === 'string' && /sudo frostdeploy/.test(v))
      .map(([k]) => k);
    expect(frozen, 'передай команду аргументом словарной функции').toEqual([]);
  });
});

describe('индикатор новой версии', () => {
  it('сайдбар показывает индикатор доступной версии', () => {
    expect(sidebar).toContain('componentsSidebarUpdateAvailable');
    expect(ru.componentsSidebarUpdateAvailable('0.20.0')).toContain('0.20.0');
  });

  it('номер версии по-прежнему ведёт на «О программе»', () => {
    // Индикатор — добавка к ссылке, а не замена: дом версии не переезжает.
    expect(sidebar).toContain('to="/settings/about"');
  });

  it('«О программе» показывает полную карточку обновления один раз', () => {
    expect(about).toContain('<UpdateSection />');
    expect(page).not.toContain('<UpdateSection />');
  });
});

describe('витрина знает карточку', () => {
  it('демо регистрирует четыре маршрута /api/system/update*', () => {
    for (const route of [
      "on('GET', '/api/system/update',",
      "on('POST', '/api/system/update/check',",
      "on('POST', '/api/system/update',",
      "on('GET', '/api/system/update/log',",
    ]) {
      expect(install, route).toContain(route);
    }
  });

  it('витрина отдаёт статус из фикстур, а не выдумывает его в роуте', () => {
    expect(install).toContain('selfUpdateStatus()');
  });

  it('витрина никогда не предлагает даунгрейд', () => {
    // Номер витрины — последний тег репозитория. Пред-релиз (`0.20.0-rc.1`)
    // как `x.y.z` не разбирается, и запасная константа предложила бы
    // «обновиться» на `0.1.0`, то есть НАЗАД. Нет разбора — нет предложения.
    const fixtures = readFileSync(resolve(REPO, 'ui/src/demo/fixtures.ts'), 'utf8');
    const bump = fixtures.slice(
      fixtures.indexOf('function bumpMinor'),
      fixtures.indexOf('const INSTALLED_VERSION'),
    );
    expect(bump, 'блок bumpMinor не найден').toContain('return null');
    expect(bump).not.toContain("'0.1.0'");
  });
});
