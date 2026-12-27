import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import type { ManagedDatabase } from '@fd/shared';
import {
  databaseCardState,
  databaseExposureWarning,
  databaseStatusView,
  formatBytes,
  manualEnsureCommand,
  maskedDatabaseUrl,
} from '../database';
import { ru } from '../../i18n';

/**
 * Подписи карточки уехали в словарь (`ui/src/i18n/components.ts`, волна 5),
 * поэтому drift-guard'ы ниже ищут в `.tsx` КЛЮЧ, а не саму фразу, и отдельно
 * сверяют, что за ключом лежит та самая фраза. Обе половины обязательны:
 * проверка одного ключа пропустила бы «перевод» строки в словаре, а проверка
 * одного текста — переезд ключа на другую кнопку.
 */
function label(key: keyof typeof ru): string {
  const value = ru[key];
  if (typeof value !== 'string') throw new Error(`ключ ${String(key)} — не строка словаря`);
  return value;
}

const row = (over: Partial<ManagedDatabase> = {}): ManagedDatabase => ({
  id: 'db1',
  projectId: 'p1',
  serverId: 'srv1',
  slug: 'shop',
  engine: 'postgres',
  dbName: 'fdb_shop',
  dbUser: 'fdb_shop',
  status: 'ready',
  createdAt: '2026-08-24T10:00:00Z',
  updatedAt: '2026-08-24T10:00:00Z',
  ...over,
});

describe('databaseStatusView', () => {
  it('reports a ready database with no live check as ready', () => {
    expect(databaseStatusView(row(), null)).toMatchObject({ label: 'Готова', tone: 'ok' });
  });

  it.each([
    ['creating', 'Создаётся'],
    ['dropping', 'Удаляется'],
    ['error', 'Ошибка'],
  ] as const)('shows the lifecycle status %s', (status, label) => {
    expect(databaseStatusView(row({ status }), null).label).toBe(label);
  });

  /**
   * The whole reason the live check exists. A restore onto a fresh host, a
   * database dropped by hand, a Postgres that never came back after a reboot —
   * all look identical in the row (`ready`) and all mean the site is down.
   */
  it('believes the HOST over the row when the two disagree', () => {
    const gone = databaseStatusView(row(), { ready: true, exists: false, listenAddresses: null });
    expect(gone).toMatchObject({ label: 'Базы нет на сервере', tone: 'error' });
    expect(gone.hint).toContain('fdb_shop');

    expect(
      databaseStatusView(row(), { ready: false, exists: false, listenAddresses: null }),
    ).toMatchObject({
      label: 'Сервер не отвечает',
      tone: 'error',
    });
  });

  it('does not turn a still-creating row into an error just because the host says no', () => {
    // The database genuinely is not there yet; "Ошибка" would be a lie the
    // owner would act on.
    expect(
      databaseStatusView(row({ status: 'creating' }), {
        ready: true,
        exists: false,
        listenAddresses: null,
      }),
    ).toMatchObject({ label: 'Создаётся', tone: 'pending' });
  });
});

/**
 * §3.19. Открытый наружу кластер — это НЕ статус базы: база при этом
 * совершенно здорова, просто доступна не тем, кому надо. Смешать одно с другим
 * значило бы либо покрасить рабочую базу в «Ошибка», либо спрятать
 * предупреждение за словом «Готова».
 */
describe('databaseExposureWarning', () => {
  it('предупреждает про кластер, слушающий не только localhost', () => {
    const text = databaseExposureWarning({ ready: true, exists: true, listenAddresses: '*' });
    expect(text).toContain('listen_addresses');
  });

  it('молчит про localhost, про «не спрашивали» и про отсутствие проверки', () => {
    expect(
      databaseExposureWarning({ ready: true, exists: true, listenAddresses: 'localhost' }),
    ).toBeNull();
    expect(
      databaseExposureWarning({ ready: true, exists: true, listenAddresses: null }),
    ).toBeNull();
    // Карточка без нажатой кнопки «Проверить на сервере» вообще не имеет
    // health — тишина, а не выдуманное «всё хорошо».
    expect(databaseExposureWarning(null)).toBeNull();
  });

  it('не трогает вердикт статуса: открытый кластер — здоровая база', () => {
    const health = { ready: true, exists: true, listenAddresses: '0.0.0.0' };
    expect(databaseStatusView(row(), health)).toMatchObject({ label: 'Готова', tone: 'ok' });
    expect(databaseExposureWarning(health)).not.toBeNull();
  });
});

/**
 * §3.32(а). `fd-db --ensure` умеет упереться в то, чего панель починить не
 * может: apt не пишет внутри mount-namespace её собственного юнита. Хелпер
 * присылает код отказа И команду, которой владелец обойдёт его по SSH —
 * панель обязана достать её из ответа, а не сочинить (путь хелпера знает
 * только хост) и не потерять (абзац в тосте — это не действие).
 */
describe('manualEnsureCommand', () => {
  it('достаёт команду из details ответа сервера', () => {
    const err = Object.assign(new Error('панель не может ставить пакеты…'), {
      code: 'ENSURE_NO_TRANSIENT_UNIT',
      details: { command: 'sudo /usr/local/lib/frostdeploy/fd-db --ensure' },
    });
    expect(manualEnsureCommand(err)).toBe('sudo /usr/local/lib/frostdeploy/fd-db --ensure');
  });

  it('молчит на обычном отказе, на сетевой ошибке и на мусоре', () => {
    expect(manualEnsureCommand(new Error('нет связи'))).toBeNull();
    expect(manualEnsureCommand(Object.assign(new Error('x'), { details: {} }))).toBeNull();
    expect(manualEnsureCommand(Object.assign(new Error('x'), { details: null }))).toBeNull();
    expect(
      manualEnsureCommand(Object.assign(new Error('x'), { details: { command: '' } })),
    ).toBeNull();
    expect(manualEnsureCommand(null)).toBeNull();
    expect(manualEnsureCommand('строка')).toBeNull();
  });
});

describe('maskedDatabaseUrl', () => {
  it('shows the shape without the credential', () => {
    const url = maskedDatabaseUrl(row());
    expect(url).toBe('postgres://fdb_shop:••••••••@127.0.0.1:5432/fdb_shop');
    // The masked form is built from the ROW, which never carries the password —
    // there is nothing here to leak by accident.
    expect(url).not.toMatch(/[0-9a-f]{48}/);
  });
});

/**
 * QA F-18: раскрытый `DATABASE_URL` раскрывают ровно затем, чтобы ЗАБРАТЬ —
 * вставить в `psql`, в GUI-клиент, в локальный `.env`. Он рисовался обычным
 * текстом с `truncate`: длинную строку не прокрутить, не выделить целиком и
 * нечем скопировать. Кнопка копирования — та же идиома, что у URL вебхука и
 * секрета автодеплоя (`navigator.clipboard.writeText` + тост «Скопировано»).
 *
 * Drift-guard: `.tsx` читается как текст, jsdom в проекте `ui` не поднимается
 * (инвариант 5 карты docs/map/ui.md).
 */
describe('QA F-18: раскрытый DATABASE_URL можно забрать', () => {
  const src = readFileSync(
    resolve(import.meta.dirname, '../../components/database-card.tsx'),
    'utf8',
  );

  it('есть кнопка копирования с тостом — через общий copyWithToast (§6.20б)', () => {
    // Тост теперь рисует сам `copyWithToast`, и рисует его ЧЕСТНО: в
    // незащищённом контексте (панель по plain HTTP на IP — обычное состояние
    // до домена) прямой `navigator.clipboard.writeText` бросал, а
    // «Скопировано» печаталось следующей строкой безусловно.
    expect(src).toContain('copyWithToast');
    expect(src).not.toContain('navigator.clipboard.writeText');
  });

  it('копируется раскрытое значение, а не маска', () => {
    expect(src).toMatch(/copyWithToast\(\s*revealed\s*\)/);
  });

  it('значение прокручивается, а не обрезается многоточием', () => {
    const marker = 'revealed ?? maskedDatabaseUrl';
    expect(src).toContain(marker);
    const block = src.slice(0, src.indexOf(marker));
    const openTag = block.slice(block.lastIndexOf('<code'));
    expect(openTag).not.toContain('truncate');
    expect(openTag).toContain('overflow-x-auto');
  });
});

/**
 * §3.33(а). `DELETE /api/projects/:id/database` возвращает `warning` — и это
 * НЕ косметика: там едет «бэкап-агент не узнал, что базы больше нет» (QA F-21,
 * он будет каждую ночь пытаться снять её дамп) и «DATABASE_URL оставлена»
 * (ревью M8). Карточка показывала фиксированный «База данных удалена» и текст
 * теряла — то есть владелец читал успех там, где сервер прислал предупреждение.
 * У создания (~95) всё было правильно с самого начала, это и есть образец.
 */
describe('§3.33(а): предупреждение при удалении базы доезжает до владельца', () => {
  const src = readFileSync(
    resolve(import.meta.dirname, '../../components/database-card.tsx'),
    'utf8',
  );

  it('предупреждение об открытом кластере (§3.19) отрисовано отдельной строкой', () => {
    // Отдельной, а не внутри `status.hint`: это не статус базы, и подмешивать
    // его туда значило бы либо красить рабочую базу в «Ошибка», либо прятать
    // предупреждение за словом «Готова».
    expect(src).toContain('databaseExposureWarning');
    expect(src).toMatch(/\{exposure && </);
  });

  it('§3.32(а): команда отказа остаётся на странице с кнопкой копирования', () => {
    // Не только тостом: тост исчезает через пару секунд, а команду из него
    // надо выделять мышью — это и есть «недейственный отказ».
    expect(src).toContain('manualEnsureCommand');
    expect(src).toMatch(/\{manualFix && \(/);
    // §6.20б: копирование идёт через общий `copyWithToast`, а не через
    // `navigator.clipboard.writeText` напрямую — в незащищённом контексте
    // прямой вызов бросал, а тост «Скопировано» рисовался всё равно.
    expect(src).toMatch(/copyWithToast\(manualFix\.command\)/);
    expect(src).toContain("t('componentsDbCopyCommand')");
    expect(label('componentsDbCopyCommand')).toBe('Скопировать команду');
  });

  it('тост удаления получает description из ответа сервера', () => {
    expect(src).toMatch(
      /toast\.success\(\s*t\('componentsDbDeleted'\),\s*\{\s*description:\s*result\.warning/,
    );
    expect(label('componentsDbDeleted')).toBe('База данных удалена');
  });

  it('onSuccess удаления действительно принимает ответ, а не игнорирует его', () => {
    const at = src.indexOf('const remove = useMutation');
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 900)).toMatch(/onSuccess:\s*\(result\)\s*=>/);
  });
});

/**
 * §3.17. Ротация пароля базы из UI. Действие тихое: креды меняются под
 * работающим сайтом, а он до следующего деплоя продолжает жить на уже открытом
 * соединении. Значит подтверждение паролем панели (как у удаления) и честный
 * текст про «применится со следующим деплоем» — не украшения.
 */
describe('§3.17: смена пароля базы из карточки', () => {
  const src = readFileSync(
    resolve(import.meta.dirname, '../../components/database-card.tsx'),
    'utf8',
  );

  it('есть кнопка и диалог, а мутация зовёт свой маршрут', () => {
    expect(src).toContain('rotateProjectDatabasePassword');
    expect(src).toContain("t('componentsDbRotateTitle')");
    expect(label('componentsDbRotateTitle')).toBe('Сменить пароль базы данных?');
    expect(src).toMatch(/onClick=\{\(\) => setRotateOpen\(true\)\}/);
  });

  it('перед ротацией спрашивается пароль от панели', () => {
    const at = src.indexOf("t('componentsDbRotateTitle')");
    const dialog = src.slice(at, at + 1800);
    expect(dialog).toContain('type="password"');
    expect(dialog).toContain("t('componentsDbPanelPasswordPlaceholder')");
    expect(label('componentsDbPanelPasswordPlaceholder')).toBe('Ваш пароль от панели');
    // Кнопка недоступна, пока поле пустое — иначе 401 вместо подсказки.
    expect(dialog).toMatch(/disabled=\{!rotatePassword \|\| rotate\.isPending\}/);
  });

  it('успех показывает warning сервера и прячет раскрытую строку подключения', () => {
    const at = src.indexOf('const rotate = useMutation');
    const block = src.slice(at, at + 900);
    expect(block).toMatch(/description:\s*result\.warning/);
    // Раскрытое значение в этот момент стало неверным: оставить его на экране
    // значит дать владельцу скопировать строку, которая уже не подключается.
    expect(block).toContain('setRevealed(null)');
  });
});

describe('formatBytes', () => {
  it('называет размер так, чтобы «дамп на 12 байт» было видно без калькулятора', () => {
    expect(formatBytes(0)).toBe('0 Б');
    expect(formatBytes(12)).toBe('12 Б');
    expect(formatBytes(4096)).toBe('4.0 КБ');
    expect(formatBytes(52 * 1024 * 1024)).toBe('52 МБ');
  });

  it('не выдумывает число из мусора', () => {
    expect(formatBytes(Number.NaN)).toBe('—');
    expect(formatBytes(-1)).toBe('—');
  });
});

/**
 * §3.18. Восстановление управляемой базы из ночного снимка. Диалог обязан
 * вести владельца в том же порядке, что и сервис: снимок → ПРОВЕРКА → пароль,
 * — потому что снимок, снятый раньше базы, дампа не содержит, и узнать это
 * после `pg_restore --clean` значит получить пустую базу и нечем её наполнить.
 */
describe('§3.18: восстановление базы из карточки', () => {
  const src = readFileSync(
    resolve(import.meta.dirname, '../../components/database-card.tsx'),
    'utf8',
  );

  it('есть кнопка, диалог и все три вызова API', () => {
    expect(src).toContain("t('componentsDbRestoreFromBackup')");
    expect(label('componentsDbRestoreFromBackup')).toBe('Восстановить из бэкапа');
    expect(src).toContain('fetchProjectDatabaseSnapshots');
    expect(src).toContain('dryRunProjectDatabaseRestore');
    expect(src).toContain('restoreProjectDatabase');
  });

  it('кнопка «Восстановить» ждёт УСПЕШНОЙ проверки и пароля', () => {
    // Без найденного дампа это `--clean` впустую: база пуста, наполнить нечем.
    expect(src).toMatch(/disabled=\{\s*!restorePassword \|\| !restorePlan\?\.found/);
  });

  it('снимки слоя ПЛАТФОРМЫ в списке не предлагаются (BKP-F14)', () => {
    // Данных проектов в них нет по определению — предложить такой снимок
    // значит привести владельца к отказу «в снимке нет дампа».
    expect(src).toMatch(/filter\(\(s\) => s\.instance !== 'platform'\)/);
  });

  it('список снимков запрашивается только при открытом диалоге', () => {
    // Это restic по бакету через SSH — платить за него на каждой отрисовке
    // страницы проекта незачем.
    const at = src.indexOf("queryKey: ['project-database-snapshots'");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 200)).toContain('enabled: restoreOpen');
  });

  it('успех показывает warning сервера — «Восстановлено» его не накрывает', () => {
    const at = src.indexOf('const restore = useMutation');
    expect(src.slice(at, at + 900)).toMatch(/description:\s*result\.warning/);
  });
});

/**
 * Дефект B2 живого деплоя InstaSlider (2026-09-01): карточка предлагала
 * «Создать PostgreSQL» в момент, когда база уже создана и работает
 * (`GET /api/projects/:id/database` отвечал `status: "ready"`).
 *
 * Причина — не инвалидация кэша (она как раз верная), а условие рендера:
 * карточка судила по одному лишь `data?.database ?? null`, то есть НЕ отличала
 * «сервер ответил: базы нет» от «ответа нет вовсе». Любой неудавшийся или ещё
 * не пришедший GET рисовался как пустая карточка с кнопкой создания — и кнопка
 * эта возвращала 409 ALREADY_EXISTS. Отдельный вход в то же состояние:
 * переключатель «Проверить на сервере» меняет ключ react-query, и на новом
 * ключе `data` пуста, пока запрос летит.
 */
describe('databaseCardState', () => {
  it('нет данных и запрос в полёте — это загрузка, а не «базы нет»', () => {
    expect(databaseCardState({ isPending: true, isError: false })).toEqual({ kind: 'loading' });
  });

  it('нет данных и запрос упал — это ошибка, а не «базы нет»', () => {
    expect(
      databaseCardState({ isPending: false, isError: true, error: new Error('502 Bad Gateway') }),
    ).toEqual({ kind: 'error', message: '502 Bad Gateway' });
  });

  it('упавший запрос без внятного текста всё равно остаётся ошибкой', () => {
    expect(databaseCardState({ isPending: false, isError: true })).toMatchObject({ kind: 'error' });
  });

  it('сервер ответил «базы нет» — только тогда пустая карточка с кнопкой', () => {
    expect(
      databaseCardState({ isPending: false, isError: false, data: { database: null } }),
    ).toEqual({ kind: 'empty' });
  });

  it('сервер ответил строкой — карточка базы', () => {
    const database = row();
    expect(databaseCardState({ isPending: false, isError: false, data: { database } })).toEqual({
      kind: 'ready',
      database,
    });
  });

  it('уже известная база переживает фоновый отказ обновления', () => {
    const database = row();
    // Ровно случай кнопки «Проверить на сервере»: сервер недоступен, но строку
    // мы знаем — предлагать «создать» её второй раз нельзя.
    expect(
      databaseCardState({
        isPending: false,
        isError: true,
        error: new Error('нет связи'),
        data: { database },
      }),
    ).toEqual({ kind: 'ready', database });
  });
});
