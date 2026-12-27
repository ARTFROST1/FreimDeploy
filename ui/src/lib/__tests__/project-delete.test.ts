import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { databaseDropWarning, projectDeletePlan } from '../project-delete';
import { ru } from '../../i18n';

const SRC = resolve(import.meta.dirname, '../..');

const base = {
  projectName: 'shop',
  typedName: 'shop',
  dbName: null as string | null,
  dropDatabase: false,
  password: '',
  busy: false,
};

describe('projectDeletePlan — проект без базы', () => {
  it('одна ступень, пароль не нужен', () => {
    const plan = projectDeletePlan(base);
    expect(plan.steps).toEqual(['project']);
    expect(plan.needsPassword).toBe(false);
    expect(plan.canConfirm).toBe(true);
    expect(plan.confirmLabel).toBe('Удалить проект');
    expect(plan.willBeRefused).toBe(false);
  });

  it('без набранного имени проекта подтвердить нельзя', () => {
    expect(projectDeletePlan({ ...base, typedName: 'sho' }).canConfirm).toBe(false);
    expect(projectDeletePlan({ ...base, typedName: '' }).canConfirm).toBe(false);
  });

  it('лишние пробелы вокруг набранного имени не мешают', () => {
    expect(projectDeletePlan({ ...base, typedName: '  shop  ' }).canConfirm).toBe(true);
  });

  it('пока запрос в полёте — кнопка заблокирована', () => {
    expect(projectDeletePlan({ ...base, busy: true }).canConfirm).toBe(false);
  });
});

describe('projectDeletePlan — у проекта есть база (QA F-20)', () => {
  const withDb = { ...base, dbName: 'fdb_shop' };

  /**
   * QA F-28 (замечание владельца на живом прогоне 30.08). Раньше здесь стояло
   * `canConfirm: true`: кнопка была активна, запрос уходил и ГАРАНТИРОВАННО
   * падал 409-м — с управляемой базой и выключенным согласием у сервера нет
   * ветки, в которой проект удаляется. Кнопка, у которой ровно один исход —
   * ошибка, нажиматься не должна.
   */
  it('без согласия на базу кнопка не нажимается — у нажатия был бы один исход', () => {
    const plan = projectDeletePlan(withDb);
    expect(plan.steps).toEqual(['project']);
    expect(plan.needsPassword).toBe(false);
    expect(plan.willBeRefused).toBe(true);
    expect(plan.canConfirm).toBe(false);
    expect(plan.confirmLabel).toBe('Удалить проект');
  });

  /**
   * QA F-32 (замечание владельца 30.08, следом за F-28). Пока кнопка была
   * активной, эта строка объясняла исход нажатия — «база останется на сервере
   * без проекта». После F-28 кнопка не нажимается, и такого исхода больше нет:
   * строка стала врать, да ещё и повторять предупреждение, которое уже стоит
   * вплотную к тумблеру. Причина обязана жить в ОДНОМ месте — у того, что надо
   * нажать.
   */
  it('про выключенное согласие внизу диалога молчит — сказано у тумблера', () => {
    expect(projectDeletePlan({ ...withDb, typedName: '' }).blockedReason).toBeNull();
    expect(projectDeletePlan(withDb).blockedReason).toBeNull();
    // Молчит именно про это, а не вообще: опечатку в имени по-прежнему называет.
    expect(
      projectDeletePlan({ ...withDb, dropDatabase: true, password: 'pw', typedName: 'sho' })
        .blockedReason,
    ).toBe('Не совпадает с именем проекта: shop');
  });

  it('согласие дали — блокировка по базе снимается', () => {
    const plan = projectDeletePlan({ ...withDb, dropDatabase: true, password: 'hunter2hunter2' });
    expect(plan.willBeRefused).toBe(false);
    expect(plan.canConfirm).toBe(true);
    expect(plan.blockedReason).toBeNull();
  });

  it('с согласием база удаляется первой, а на неё нужен пароль панели', () => {
    const plan = projectDeletePlan({ ...withDb, dropDatabase: true, password: 'hunter2hunter2' });
    expect(plan.steps).toEqual(['database', 'project']);
    expect(plan.needsPassword).toBe(true);
    expect(plan.canConfirm).toBe(true);
    expect(plan.willBeRefused).toBe(false);
    expect(plan.confirmLabel).toBe('Удалить базу и проект');
  });

  it('согласие без пароля не подтверждается — re-auth на снос данных обязателен', () => {
    const plan = projectDeletePlan({ ...withDb, dropDatabase: true, password: '' });
    expect(plan.canConfirm).toBe(false);
    expect(plan.needsPassword).toBe(true);
  });

  it('имя проекта всё равно надо набрать', () => {
    const plan = projectDeletePlan({
      ...withDb,
      typedName: 'shopp',
      dropDatabase: true,
      password: 'hunter2hunter2',
    });
    expect(plan.canConfirm).toBe(false);
  });
});

describe('databaseDropWarning', () => {
  it('называет базу и говорит, что данные не вернуть', () => {
    const text = databaseDropWarning('fdb_shop');
    expect(text).toContain('fdb_shop');
    expect(text).toMatch(/бэкап|восстанов/i);
  });
});

/**
 * Drift-guard (jsdom в проекте `ui` не поднимается, инвариант 5 карты
 * docs/map/ui.md): диалог удаления проекта обязан знать про базу, предлагать
 * дамп и спрашивать про снос базы ОТДЕЛЬНО от набранного имени проекта.
 */
describe('QA F-20: диалог удаления проекта решает судьбу базы', () => {
  const src = readFileSync(resolve(SRC, 'pages/project-settings.tsx'), 'utf8');

  it('страница спрашивает у сервера, есть ли у проекта база', () => {
    expect(src).toContain('fetchProjectDatabase(');
  });

  it('план сноса считает чистый хелпер', () => {
    expect(src).toContain("from '@/lib/project-delete'");
    expect(src).toContain('projectDeletePlan(');
  });

  /**
   * Волна 5 унесла подписи страниц проекта в `ui/src/i18n/projects.ts`, и
   * искать их текстом в `.tsx` больше нельзя: тест ответил бы «строки нет»
   * там, где она просто переехала. Проверяются ОБЕ половины — страница зовёт
   * ключ, ключ держит подпись; порвётся любая, тест упадёт.
   */
  it('дамп предлагается прямо в диалоге', () => {
    expect(src).toContain('databaseDumpUrl(');
    expect(src).toContain("t('projectsSettingsDownloadDump')");
    expect(ru.projectsSettingsDownloadDump).toBe('Скачать дамп');
  });

  it('снос базы идёт отдельным согласием и существующим re-auth-роутом', () => {
    expect(src).toContain('deleteProjectDatabase(');
    expect(src).toContain('dropDatabase');
  });
});

/**
 * Ручной вебхук остаётся запасным путём (координация волны: тумблер
 * автодеплоя уезжает на страницу обзора). Без пояснения владелец снова решит,
 * что секрет обязателен, — на живой панели это уже случилось.
 */
describe('QA: ручной вебхук объяснён как запасной путь', () => {
  const src = readFileSync(resolve(SRC, 'pages/project-settings.tsx'), 'utf8');

  it('названы случаи, для которых он нужен', () => {
    expect(src).toContain("t('projectsSettingsManualWebhookNote')");
    expect(ru.projectsSettingsManualWebhookNote).toContain('GitLab');
    expect(ru.projectsSettingsManualWebhookNote).toContain('Gitea');
  });
});

/**
 * QA F-23 (живой прогон 2026-08-29): кнопка «Удалить базу и проект» осталась
 * серой при верном пароле и, как казалось тестировщику, верном имени. Набрано
 * было `fd_test_node_pg` вместо `fd-test-node-pg` — списано с имени БАЗЫ
 * (`fdb_fd_test_node_pg`), которое диалог показывает трижды и постоянно, тогда
 * как имя ПРОЕКТА жило в placeholder'е и исчезло с первым символом.
 */
describe('projectDeletePlan — почему кнопка неактивна (F-23)', () => {
  const withDb = { ...base, dbName: 'fdb_shop', dropDatabase: true, password: 'pw' };

  it('пустому полю ничего не выговаривает', () => {
    expect(projectDeletePlan({ ...base, typedName: '' }).blockedReason).toBeNull();
    expect(projectDeletePlan({ ...base, typedName: '   ' }).blockedReason).toBeNull();
  });

  it('на опечатке называет нужное имя целиком', () => {
    const plan = projectDeletePlan({ ...withDb, typedName: 'fdb_shop' });
    expect(plan.canConfirm).toBe(false);
    expect(plan.blockedReason).toBe('Не совпадает с именем проекта: shop');
  });

  it('имя верное, пароля нет — говорит про пароль, а не про имя', () => {
    const plan = projectDeletePlan({ ...withDb, password: '' });
    expect(plan.blockedReason).toBe('Введите пароль от панели — без него база не удаляется');
  });

  it('имя с опечаткой И пароля нет — сначала имя: оно выше по форме', () => {
    const plan = projectDeletePlan({ ...withDb, typedName: 'sho', password: '' });
    expect(plan.blockedReason).toBe('Не совпадает с именем проекта: shop');
  });

  it('всё заполнено — молчит', () => {
    const plan = projectDeletePlan(withDb);
    expect(plan.canConfirm).toBe(true);
    expect(plan.blockedReason).toBeNull();
  });

  it('в полёте молчит: спиннер на кнопке уже всё сказал', () => {
    expect(projectDeletePlan({ ...withDb, typedName: 'sho', busy: true }).blockedReason).toBeNull();
  });
});

/**
 * Дрейф-страж на разметку: имя проекта обязано быть в ПОДПИСИ поля, а не
 * только в placeholder'е. Файл читается как текст — в этом тест-проекте нет
 * react (ловушка CI, docs/map/testing.md).
 */
describe('QA F-23: имя проекта показано постоянно', () => {
  const src = readFileSync(resolve(SRC, 'pages/project-settings.tsx'), 'utf8');

  it('имя стоит в подписи к полю, а не только в placeholder', () => {
    // Подпись разрезана словарём вокруг `<code>{project.name}</code>` —
    // проверяем, что имя стоит МЕЖДУ половинами, то есть в самой подписи.
    expect(src).toContain("t('projectsSettingsTypeNamePrefix')");
    expect(src).toContain("t('projectsSettingsTypeNameSuffix')");
    expect(ru.projectsSettingsTypeNameSuffix).toContain('чтобы подтвердить');
    expect(src).not.toContain('placeholder={`Введите "${project.name}" для подтверждения`}');
  });

  it('причина неактивности кнопки выводится под полем', () => {
    expect(src).toContain('deletePlan.blockedReason');
  });

  /**
   * F-32: текст про выключенное согласие — ровно один на диалог, и стоит он
   * рядом с тумблером. Дубль внизу владелец на живом прогоне попросил убрать.
   */
  it('про согласие сказано один раз, у тумблера', () => {
    // Считаем вхождения КЛЮЧА: сам текст живёт в словаре в одном экземпляре,
    // а «сколько раз показан» решает страница.
    const matches = src.match(/projectsSettingsDropRefused/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(ru.projectsSettingsDropRefused).toContain('Пока согласие выключено');
    expect(src).not.toContain('останется на сервере без проекта');
  });
});
