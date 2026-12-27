import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { DEFAULT_LOGIN_USERNAME } from '@fd/shared';

import { ru } from '../../i18n';

/**
 * Узел «первый вход после мастера» (PLT-F3 / PLT-F4, живой прогон 2026-08-30).
 *
 * Мастер проходится через SSH-туннель на `http://127.0.0.1:9000`, а панель
 * дальше живёт на домене. Отсюда две ловушки, обе бьют по самому аккуратному
 * пользователю — тому, кто доверил пароль менеджеру:
 *
 *  - менеджер сохраняет пару для origin `127.0.0.1:9000`, и на домене её не
 *    предлагает: владелец сгенерировал пароль, которого не знает наизусть, и
 *    остался перед формой входа (спасла случайно не закрытая вкладка);
 *  - скрытое поле-подсказка называло пользователя `admin`, хотя вход идёт под
 *    `owner` — сохранялась пара для несуществующего аккаунта.
 *
 * Drift-guard'ы по исходнику: `ui/vitest.config.ts` не поднимает jsdom, `.tsx`
 * читается как текст — та же техника, что в `confirm-wiring.test.ts`.
 */
const SRC = resolve(import.meta.dirname, '../..');
const setup = readFileSync(join(SRC, 'pages/setup.tsx'), 'utf8');
const authDict = readFileSync(join(SRC, 'i18n/auth.ts'), 'utf8');

describe('мастер настройки — первый вход', () => {
  it('подсказка менеджеру паролей называет реальный аккаунт, а не литерал', () => {
    expect(setup).toContain('value={DEFAULT_LOGIN_USERNAME}');
    // Литерал вернуться не должен: именно он разошёлся со схемой аккаунтов.
    expect(setup).not.toMatch(/value="admin"/);
  });

  it('канон имени живёт в @fd/shared и равен owner', () => {
    expect(setup).toMatch(/import \{[\s\S]*?DEFAULT_LOGIN_USERNAME[\s\S]*?\} from '@fd\/shared';/);
    expect(DEFAULT_LOGIN_USERNAME).toBe('owner');
  });

  it('итоговый экран предупреждает, что пароль сохранён для 127.0.0.1', () => {
    // Адрес туннеля остался литералом в JSX (его набирают, а не читают), а
    // сама фраза с волны 5 живёт в словаре — проверяем каждую половину там,
    // где она теперь есть. Искать текст только в `.tsx` после извлечения
    // значило бы получать «зелено» и на переезде, и на удалении.
    expect(setup).toContain('127.0.0.1:9000');
    expect(ru.authSetupPasswordOriginMid).toMatch(/на домене он его НЕ предложит/);
    expect(setup).toContain("t('authSetupPasswordOriginMid')");
    // Предупреждение бессмысленно, если показывать его без адреса панели.
    // Проверяется ГЕЙТ и тон блока, а не его радиус: прежняя версия правила
    // пиннила `rounded-lg` целиком и упала на прокатке страницы по
    // дизайн-системе (волна 4) — на правке, которая к смыслу теста отношения
    // не имеет. Тест, отвечающий по классу оформления, ловит не то, что
    // защищает.
    expect(setup).toMatch(
      /\{result\.panelUrl && \(\s*\n\s*<div className="[^"]*border-status-warning/,
    );
  });

  it('в мастере нет шага GitHub: три шага, ни одного githubPat (спека 2026-09-06)', () => {
    expect(setup).not.toMatch(/githubPat/);
    expect(setup).not.toMatch(/StepGitHub/);
    expect((setup.match(/number: \d/g) ?? []).length).toBe(3);
  });

  it('экран «Готово» говорит, что GitHub подключается на домене', () => {
    expect(authDict).toContain('authSetupDoneNextGithub');
  });
});
