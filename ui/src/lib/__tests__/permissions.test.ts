import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import type { CurrentUser } from '@fd/shared';
import {
  can,
  userLabel,
  roleLabel,
  lastLoginLabel,
  auditEventLabel,
  isAlarmingEvent,
  auditActor,
} from '../permissions';

const user = (role: string): CurrentUser =>
  ({
    id: 'u1',
    username: 'ivan',
    displayName: null,
    role,
    permissions: [],
  }) as unknown as CurrentUser;

describe('can', () => {
  it('mirrors the server map', () => {
    expect(can(user('operator'), 'deploy')).toBe(true);
    expect(can(user('operator'), 'manage_servers')).toBe(false);
    expect(can(user('admin'), 'manage_servers')).toBe(true);
    expect(can(user('admin'), 'manage_users')).toBe(false);
    expect(can(user('owner'), 'manage_users')).toBe(true);
  });

  it('treats "not loaded yet" as NO, not as yes', () => {
    // Rendering the owner's controls while /api/auth/check is in flight teaches
    // people to click things that then 403.
    expect(can(null, 'view')).toBe(false);
    expect(can(undefined, 'deploy')).toBe(false);
  });

  it('an unknown role holds nothing', () => {
    expect(can(user('superadmin'), 'view')).toBe(false);
  });
});

describe('userLabel', () => {
  it('prefers the display name, falls back to the login name', () => {
    expect(userLabel({ username: 'ivan', displayName: 'Иван Петров' })).toBe('Иван Петров');
    expect(userLabel({ username: 'ivan', displayName: null })).toBe('ivan');
    expect(userLabel({ username: 'ivan', displayName: '   ' })).toBe('ivan');
  });
});

describe('roleLabel', () => {
  it('translates known roles and passes unknown ones through', () => {
    expect(roleLabel('owner')).toBe('Владелец');
    expect(roleLabel('operator')).toBe('Оператор');
    expect(roleLabel('superadmin')).toBe('superadmin');
  });
});

describe('lastLoginLabel', () => {
  it('says «Никогда» rather than leaving a blank cell', () => {
    expect(lastLoginLabel(null)).toBe('Никогда');
    expect(lastLoginLabel('not-a-date')).toBe('Никогда');
  });

  it('formats a real timestamp', () => {
    expect(lastLoginLabel('2026-08-24T10:30:00.000Z')).toMatch(/\d{2}\.\d{2}\.\d{4}/);
  });
});

describe('audit event labels', () => {
  it('translates the known vocabulary', () => {
    expect(auditEventLabel('auth.login')).toBe('Вход');
    expect(auditEventLabel('env.revealed')).toBe('Показан секрет');
    // Автодеплой — дверь того же веса, что секрет вебхука: пуш проводит код на
    // клиентский сервер без входа в панель. В ленте это должно читаться словами,
    // а не точечной нотацией.
    expect(auditEventLabel('auto_deploy.enabled')).toBe('Включён автодеплой');
    expect(auditEventLabel('auto_deploy.disabled')).toBe('Выключен автодеплой');
  });

  it('passes an unknown event through as-is', () => {
    // A trail written by a newer panel is more readable as raw dot-notation
    // than as «Неизвестное событие».
    expect(auditEventLabel('future.thing')).toBe('future.thing');
  });

  it('flags the events worth a second look', () => {
    expect(isAlarmingEvent('auth.login_failed')).toBe(true);
    expect(isAlarmingEvent('env.revealed')).toBe(true);
    expect(isAlarmingEvent('auth.login')).toBe(false);
  });
});

/**
 * ROADMAP §3.41. Колонка «Кто» печатала `cli@<host>` тем же шрифтом, что имена
 * аккаунтов, и строка читалась как вход в панель — при том что смысл
 * противоположный: никто не входил, зато у кого-то был шелл на хосте.
 */
describe('auditActor — три природы актора', () => {
  it('обычный аккаунт остаётся обычным аккаунтом', () => {
    const actor = auditActor('ivan');
    expect(actor.kind).toBe('account');
    expect(actor.label).toBe('ivan');
    expect(actor.badge).toBeNull();
    expect(actor.hint).toBeNull();
  });

  it('cli@<host> помечен и объяснён', () => {
    const actor = auditActor('cli@vds-1');
    expect(actor.kind).toBe('shell');
    // Хост остаётся на экране: в парке «на какой машине» — первый вопрос.
    expect(actor.label).toBe('cli@vds-1');
    expect(actor.badge).toBe('из шелла');
    expect(actor.hint).toContain('vds-1');
    expect(actor.hint).toContain('в панель никто не входил');
  });

  it('cli без хоста не превращает подсказку в дыру', () => {
    // `cliActorName()` подставляет `unknown-host`, но пустой хвост возможен у
    // записи, сделанной другой версией инструмента.
    expect(auditActor('cli@').hint).toContain('неизвестный хост');
  });

  it('system — это панель сама, а не человек', () => {
    const actor = auditActor('system');
    expect(actor.kind).toBe('system');
    expect(actor.label).toBe('система');
    expect(actor.badge).toBe('без человека');
  });

  it('пустое имя не рисуется пустой ячейкой', () => {
    expect(auditActor('').label).toBe('—');
    expect(auditActor(null).kind).toBe('account');
    expect(auditActor(undefined).label).toBe('—');
  });

  it('аккаунт с похожим именем служебным не считается', () => {
    // `@` в имени аккаунта невозможен (USERNAME_RE), но «cli» как имя — легально.
    expect(auditActor('cli').kind).toBe('account');
    expect(auditActor('systemd').kind).toBe('account');
  });
});

/**
 * ROADMAP §6.20а, инвариант 8 карты docs/map/ui.md: «скрытая кнопка =
 * отвергнутый запрос». Страница «Платформа» была видна оператору целиком, хотя
 * сервер закрыл `PUT /settings`, `/ip-whitelist`, `/dns-verify` и раскрытие PAT
 * правом `manage_settings`, — оператор видел формы и получал 403 на
 * «Сохранить», а список доступа по IP встречал его ошибкой загрузки.
 *
 * Drift-guard, а не рендер-тест: jsdom в проекте `ui` не поднимается
 * (инвариант 5), `.tsx` читается как текст.
 */
describe('§6.20а: /settings прячет платформенные блоки без manage_settings', () => {
  const src = readFileSync(
    resolve(import.meta.dirname, '..', '..', 'pages/platform-settings.tsx'),
    'utf8',
  );

  it('гейт считается тем же can(), что и на /settings/security', () => {
    expect(src).toContain("from '@/lib/permissions'");
    expect(src).toContain("can(user, 'manage_settings')");
  });

  it('платформенные секции стоят за гейтом', () => {
    for (const section of [
      'GitHubSection',
      'DomainSection',
      'AdminDomainSection',
      'NotifySection',
    ]) {
      // Секция рендерится только внутри условия — голого `<Section />` в
      // разметке страницы остаться не должно.
      expect(src, section).not.toMatch(new RegExp(`\\n\\s{6}<${section} />`));
    }
    // Все шесть платформенных секций — один фрагмент за одним гейтом, а не
    // `IpWhitelistSection` отдельным условием: два гейта на одной странице
    // легко разъезжаются на следующей правке, а этот шов молча остаётся.
    expect(src).toContain(
      [
        '{platformWide && (',
        '        <>',
        '          <GitHubSection />',
        '          <DomainSection />',
        '          <AdminDomainSection />',
        '          <NotifySection />',
        '        </>',
        '      )}',
      ].join('\n'),
    );
  });

  it('/settings/backups прячет настройку без manage_servers (§6.20-остаток)', () => {
    // Тот же дефект, что был на `/settings`: сервер закрыл `manage_servers`
    // ВСЁ, что здесь меняет состояние (провижининг, запуск снимка, prune,
    // restore, ключ владельца, каналы алертов, токен здоровья), а раскрытие
    // секретов — ещё уже, `manage_settings`. Оператор видел вкладку
    // «Настройка» целиком и получал 403 на «Сохранить».
    const backups = readFileSync(
      resolve(import.meta.dirname, '..', '..', 'pages/backups.tsx'),
      'utf8',
    );
    expect(backups).toContain("from '@/lib/permissions'");
    expect(backups).toContain("can(user, 'manage_servers')");
    // Волна 5 (словарь): подпись вкладки уехала в `t()`, строка перестала
    // влезать в 100 колонок, и prettier развернул её в три. Проверяем ту же
    // связь — гейт `canManage` вокруг вкладки «Настройка», — но регекспом,
    // который переживает перенос.
    expect(backups).toMatch(/\{canManage && \(?\s*<TabsTrigger value="settings">/);
    // Чтение остаётся всем: вкладка «Состояние» идёт по `view`, и прятать её
    // было бы вторым дефектом — оператор дежурит именно по ней.
    expect(backups).toMatch(/<TabsTrigger value="state">/);
    expect(backups).toMatch(/<StateTab canManage=\{canManage\} \/>/);
  });

  it('матрица бэкапов: строка сервера тоже за manage_servers (задача 4.1-4.2)', () => {
    // Провижининг (диалог «Настроить») переехал с /servers в строку матрицы
    // (спека 2026-09-06-panel-ia, решение 5). Меню действий строки — то же
    // самое `{canManage && (<DropdownMenu>...` из теста выше, «Настроить»
    // в его составе не заводит себе отдельный гейт. Триггер меню больше не
    // гасится по `!configured` целиком (там теперь всегда есть хотя бы
    // «Настроить»); ненастроенному серверу без прав показывают текст, а не
    // кнопку — скрытая кнопка обещала бы право, которого нет.
    const backups = readFileSync(
      resolve(import.meta.dirname, '..', '..', 'pages/backups.tsx'),
      'utf8',
    );
    expect(backups).not.toContain('disabled={!configured}');
    expect(backups).toContain("t('platformBackupsConfigureMenu')");
    expect(backups).toMatch(/canManage \? \(\s*<Button[\s\S]{0,200}setProvisionFor\(server\)/);
    expect(backups).toContain("t('platformBackupsEnableNeedsRights')");
  });

  it('свой пароль живёт на /account и открыт всем', () => {
    // Спека 2026-09-06-panel-ia, §2: `PUT /api/settings/password` не гейтится
    // вовсе, а `security.tsx` — единственная страница, открытая всем ролям.
    // Пароль лежал на `/settings`, где всё остальное под `manage_settings`, —
    // переезд чинит эту несогласованность.
    const account = readFileSync(
      resolve(import.meta.dirname, '..', '..', 'pages/account.tsx'),
      'utf8',
    );
    expect(account).toContain('<PasswordSection />');
    expect(src).not.toContain('<PasswordSection');
  });

  it('сведения о сервере остаются на /settings и доступны всем', () => {
    expect(src).toMatch(/\n\s{6}<ServerSection \/>/);
  });
});
