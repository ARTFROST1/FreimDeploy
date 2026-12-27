import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Линт пола размера шрифта.
 *
 * Lighthouse на живом стенде валил аудит `font-size` — «57.24 % legible
 * text», и назвал виновника: селектор `.text-\[11px\]` покрывал 42.76 %
 * текста экрана логина (скобки здесь экранированы — иначе эта же строка
 * ловится собственным линтом ниже). В самом @fd/uikit таких размеров НЕ
 * было ни одного — дизайн-система чистая, разъехались страницы приложения.
 *
 * Правило про то, КАК ПИШЕТСЯ новый код, поэтому и отвечает оно по
 * исходникам. Про поведение спрашивают другие замки волны.
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const ROOTS = ['ui/src', 'client-portal/frontend/src', 'packages/ui/src'];
/*
 * Ловит `text-\[11px\]`, но и `text-\[11.5px\]` (дробные пиксели — реально
 * встречались в портале: SchemaForm.tsx, ProductForm.tsx) и `text-\[0.6875rem\]`/
 * `text-\[0.6875em\]` (тот же 11px, записанный в rem/em — тем же путём мимо
 * проходит любой, кто спишет размер из другого места в этих единицах;
 * скобки в примерах этого комментария экранированы по той же причине, что
 * и в комментарии выше — иначе сам файл ловится собственным правилом).
 * `[\d.]+` берёт и дробную, и «безцелую» запись вида `.75`.
 */
const FORBIDDEN = /text-\[([\d.]+)(px|rem|em)\]/g;
/*
 * Перевод rem/em в px для сравнения с полом. Корневой font-size проекта не
 * переопределён (grep по packages/ui/src/styles/tokens.css не находит
 * `html { font-size: … }`), поэтому 1rem = 16px — браузерный дефолт. `em`
 * приближаем тем же множителем: точный расчёт требует родительского
 * контекста, которого линт по исходникам не видит, а не поймать реальное
 * нарушение хуже, чем изредка перестраховаться на em.
 */
const REM_EM_TO_PX = 16;

function toPx(value: string, unit: string): number {
  return unit === 'px' ? Number(value) : Number(value) * REM_EM_TO_PX;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) return entry === 'node_modules' ? [] : walk(full);
    return /\.(tsx|ts|css)$/.test(entry) ? [full] : [];
  });
}

describe('пол размера шрифта', () => {
  it('произвольных размеров ниже 12px нет ни в одной SPA', () => {
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const file of walk(resolve(REPO, root))) {
        const source = readFileSync(file, 'utf8');
        for (const match of source.matchAll(FORBIDDEN)) {
          // Обе группы обязательны в самом паттерне (не `(...)? `), поэтому
          // при совпадении `match[0]` они гарантированно есть — `!` тут не
          // прячет реальный undefined, а обходит noUncheckedIndexedAccess.
          if (toPx(match[1]!, match[2]!) < 12) {
            offenders.push(`${file.slice(REPO.length + 1)}: ${match[0]}`);
          }
        }
      }
    }
    expect(offenders, `используйте text-micro вместо:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('утилита text-micro объявлена и растёт под пальцем', () => {
    const tokens = readFileSync(resolve(REPO, 'packages/ui/src/styles/tokens.css'), 'utf8');
    expect(tokens).toContain('--fd-text-micro');
    const coarse = tokens.slice(tokens.search(/@media\s*\(\s*pointer\s*:\s*coarse\s*\)/));
    expect(coarse).toContain('--fd-text-micro');
  });
});

/*
 * Второе правило: запрет зашитых высот интерактивных контролов в портале.
 *
 * Высота контролов волны «Скорость и палец» ушла в CSS-токены
 * (packages/ui/src/styles/tokens.css: --fd-control-h, --fd-control-sm-h,
 * --fd-control-lg-h) — под `pointer: coarse` они дают 44px и больше.
 * Примитивы @fd/uikit (Button, Input…) читают токен, обе SPA наследуют
 * через эти примитивы.
 *
 * Портал — исключение из наследования: для нативных `<select>` он держит
 * РУЧНЫЕ КОПИИ классов (`SchemaForm.tsx` → `fieldControlClassName`,
 * `Toolbar.tsx` → пикер страниц), потому что Radix `Select` не даёт
 * `value=""` (структурное ограничение) — атрибут нужен порталу для «не
 * выбрано»/«все категории». Копия классов — вынужденная и допустимая: она
 * читает тот же токен через `h-[var(--fd-control-h)]`, значит высота всё
 * равно одна на всё приложение и растёт под пальцем вместе с остальными
 * контролами.
 *
 * А вот копия ЧИСЛА — нет. Если кто-то однажды заменит
 * `h-[var(--fd-control-h)]` на буквальное `h-9` (например, скопировав
 * старый пример из истории), высота этого контрола отвяжется от токена:
 * `pointer: coarse` перестанет на него действовать, и мелкая тач-цель
 * вернётся в портал никем не замеченной — ровно то, что уже случилось
 * однажды и было исправлено вручную. Замок ловит именно это: он не против
 * ручных копий классов, он против чисел в них.
 *
 * Простейшая честная форма правила — запретить `h-8`/`h-9`/`h-10`/`h-11`
 * в файлах портала вовсе: на сегодня таких классов там не осталось ни
 * одного (проверено грепом). Легитимных неинтерактивных исключений сейчас
 * нет — список ниже пуст; если такое найдётся, добавлять сюда путь с
 * комментарием, а не менять правило молча.
 *
 * Дыра, которую тем не менее закрываем отдельно: тот же дефект можно
 * записать в bracket-нотации, `h-[38px]` вместо `h-[var(--fd-control-h)]`
 * — например, скопировав вычисленное значение токена вместо самого токена.
 * Числовая Tailwind-шкала (h-8…h-11) это не ловит вовсе, поэтому для
 * произвольных значений — второй регэксп, `h-\[Npx\]`, но не безусловно:
 * `h-[52px]` в App.tsx — высота шапки (не контрола, а полосы), `h-[32vh]` —
 * вьюпорт, `h-[calc(...)]` — вычисление. Ни `var()`, ни `calc()`, ни
 * вьюпортные единицы не содержат буквального `Npx]`, поэтому уже
 * отфильтрованы самим регэкспом; остаётся отсечь высоты контейнеров вроде
 * шапки — для этого числовой диапазон, характерный именно для контролов:
 * от нижней кромки `--fd-control-sm-h` (34px) до верхней кромки
 * `--fd-control-lg-h` под пальцем (48px), с небольшим запасом по обе
 * стороны. 52px шапки в диапазон не попадает — и не должен.
 */
const FORBIDDEN_CONTROL_HEIGHT_CLASS = /\bh-(8|9|10|11)\b/g;
const FORBIDDEN_CONTROL_HEIGHT_BRACKET = /\bh-\[(\d+(?:\.\d+)?)px\]/g;
/** Диапазон значений bracket-высоты, который считается «похожим на контрол». */
const CONTROL_HEIGHT_BRACKET_RANGE: readonly [number, number] = [28, 48];
const PORTAL_ROOT = 'client-portal/frontend/src';
/** Файлы с легитимным неинтерактивным `h-N`, которым правило не мешает. Пусто. */
const CONTROL_HEIGHT_EXCEPTIONS: readonly string[] = [];

describe('портал: без зашитых высот интерактивных контролов', () => {
  it('h-8/h-9/h-10/h-11 и h-[Npx] в диапазоне контролов не встречаются в исходниках портала', () => {
    const offenders: string[] = [];
    for (const file of walk(resolve(REPO, PORTAL_ROOT))) {
      const relative = file.slice(REPO.length + 1);
      if (CONTROL_HEIGHT_EXCEPTIONS.includes(relative)) continue;
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(FORBIDDEN_CONTROL_HEIGHT_CLASS)) {
        offenders.push(`${relative}: ${match[0]}`);
      }
      for (const match of source.matchAll(FORBIDDEN_CONTROL_HEIGHT_BRACKET)) {
        const value = Number(match[1]);
        const [min, max] = CONTROL_HEIGHT_BRACKET_RANGE;
        if (value >= min && value <= max) {
          offenders.push(`${relative}: ${match[0]}`);
        }
      }
    }
    expect(
      offenders,
      `высота контрола должна читать CSS-токен (h-[var(--fd-control-h)]), а не число:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});

/*
 * Третье правило: то же самое (запрет зашитых высот интерактивных
 * контролов) — теперь и для `ui/src`, не только для портала.
 *
 * Финальное ревью волны «Скорость и палец» (I2, 08.09.2026) нашло ровно эту
 * дыру: панель ввела токен высоты контрола (--fd-control-h и соседи), но
 * несколько карточек той же волны задавали высоту классом ПОВЕРХ него
 * (`size-7`, `h-7 w-7`, `h-6` на `<Button size="sm"|"icon">`) — токен
 * `pointer: coarse` до них не доходил; при чистке заодно нашлось ещё
 * 12 таких же мест по всему `ui/src` (не только в коде самой волны) —
 * все исправлены в этом же коммите. Правило портала выше (запрет
 * h-8..h-11 файлам целиком) для `ui/src` не годится буквально: в отличие от
 * портала, здесь легитимных `h-N` СОТНИ — иконки (`h-8 w-8` у `Terminal`,
 * `Search` и т.п.), скелетоны-плейсхолдеры, спиннеры, аватары/фавиконы
 * проекта, спарклайны графиков, декоративные контейнеры-подложки под
 * иконку. Блокировать файл целиком, как в портале, значило бы упасть на
 * первом же `<Loader2 className="h-8 w-8 animate-spin" />` — ложное
 * срабатывание, не находка.
 *
 * Чистый автоматический критерий «интерактивный» здесь есть: ближайший
 * ОТКРЫВАЮЩИЙ JSX-тег перед найденной зашитой высотой — компонентный
 * (`<Button`) ИЛИ хостовый (`<div`, `<span`…), потому что декоративная
 * разметка (спиннер-`<span>`, обёртка-иконка) часто вложена ПРЯМО внутрь
 * `<Button>`, и её className принадлежит ЕЙ, а не кнопке вокруг —
 * `JSX_OPEN_TAG` ниже потому матчит любой identifier после `<`, не только
 * капитализированный. Если ближайший тег — `<Button`, это контрол, замок
 * обязан красить; если что угодно другое (`<div>`, `<span>`, `<Terminal>`,
 * `<Skeleton>`, `<Sparkline>`…) — декоративный элемент, замок молчит. Это не
 * эвристика на удачу: JSX корректно вложен, и className элемента физически
 * ближе по тексту к ЕГО СОБСТВЕННОМУ открывающему тегу, чем к тегу любого
 * предка/соседа — `findNearestOpeningTag` берёт последний тег, начавшийся
 * до найденного совпадения.
 *
 * Диапазон значений шире, чем у правила портала (`8..11`): реальные
 * найденные дефекты — `h-6`, `h-7`, `size-7`, ни один не входит в 8..11.
 * Портал бьёт по диапазону токена контрола (34-44px ⇒ Tailwind 8-11); здесь
 * берём весь разумный диапазон интерактивной высоты — `4..12` (16-48px) для
 * И `h-*`, И `size-*` (утилита Tailwind 4, задаёт обе стороны разом — ровно
 * то, что было в `size-7` дефекте, `h-*`-регэксп его бы не поймал).
 *
 * Область — только `Button`, не весь список примитивов из карты (Input,
 * SelectTrigger, Switch, Tabs). Причина не идеология, а честность: на
 * момент этой записи в `log-viewer.tsx` уже есть `<Input className="h-8
 * w-48 …">` и `<SelectTrigger className="h-8 w-44 …">` — та же болезнь, но
 * ДРУГАЯ находка ревью (сюда не входила), и включение Input/Select в
 * область немедленно покрасило бы замок на чужом долге, который эта правка
 * не чинит. Область сузили до Button — единственного тега во всех найденных
 * дефектах, и он же ноль ложных срабатываний на сегодня (Button без
 * зашитой высоты нигде в ui/src не осталось — проверено этим же замком).
 * Расширение на Input/Select/Switch — отдельная запись ROADMAP §8.19
 * (после этого пункта, «доп. находка финального ревью»).
 *
 * Границы эвристики (ре-ревью, 08.09.2026, синтетические случаи — не
 * находки в реальном коде; см. ROADMAP §8.19 п.20). Правило честно ловит
 * прямые случаи и этим уже окупилось (16 реальных нарушений), но не
 * является доказательством отсутствия проблемы — зелёный прогон НЕ значит
 * «зашитых высот нет», значит «эвристика их не увидела»:
 *  - ложное срабатывание: правило матчит текст по всему исходнику, включая
 *    КОММЕНТАРИИ — комментарий, упоминающий запрещённый класс рядом с
 *    `<Button>` (например, в примере кода), красит тест без единой реальной
 *    строки с этим классом;
 *  - пропуск: обёрточный компонент, не названный литерально `Button`
 *    (`<IconButton className="h-7 w-7" />`, где `IconButton` внутри сам
 *    рендерит `Button`), проходит мимо — `findNearestOpeningTag` видит
 *    только буквальное имя тега;
 *  - пропуск: высота через переменную (`const cls = 'h-7 w-7'; <Button
 *    className={cls} />`) проходит мимо — литерал класса далёк по тексту от
 *    тега `<Button>`, до которого эвристика измеряет расстояние;
 *  - пропуск: bracket-нотация в rem/em на кнопке (`h-[2.75rem]`) не ловится
 *    — `FORBIDDEN_BUTTON_HEIGHT_BRACKET` жёстко требует суффикс `px`.
 *
 * Решение — не чинить: честная эвристика на JSX-тегах здесь дешевле
 * полноценного AST-парсера, а её границы должны быть названы, а не скрыты
 * зелёным цветом. Следующая сессия, читающая этот файл: не принимай зелёный
 * прогон за гарантию — это фильтр прямых случаев, не доказательство.
 */
const INTERACTIVE_HEIGHT_TAGS = new Set(['Button']);
const UI_ROOT = 'ui/src';
const UI_TEST_DIR_MARKER = `${UI_ROOT}/lib/__tests__`;
/** JSX-открывающие теги: и хостовые (`div`, `span`), и компонентные (`Button`) — нужны оба, чтобы вложенный декор не приписывался родителю. */
const JSX_OPEN_TAG = /<([A-Za-z][A-Za-z0-9.]*)\b/g;
/** `h-N`/`size-N` зашитым числом Tailwind-шкалы, N от 4 до 12 (16-48px) — весь разумный диапазон высоты контрола. */
const FORBIDDEN_BUTTON_HEIGHT_CLASS = /\b(?:h|size)-(4|5|6|7|8|9|10|11|12)\b/g;
/** Та же дыра bracket-нотацией: `h-[Npx]`/`size-[Npx]`, N — тот же диапазон в px. */
const FORBIDDEN_BUTTON_HEIGHT_BRACKET = /\b(?:h|size)-\[(\d+(?:\.\d+)?)px\]/g;
const BUTTON_HEIGHT_BRACKET_RANGE: readonly [number, number] = [16, 48];

/** Ближайший JSX-тег (любой), открытый ДО позиции `matchIndex` в `source`. */
function findNearestOpeningTag(source: string, matchIndex: number): string | null {
  let nearest: string | null = null;
  for (const tagMatch of source.matchAll(JSX_OPEN_TAG)) {
    if (tagMatch.index === undefined || tagMatch.index >= matchIndex) break;
    nearest = tagMatch[1]!;
  }
  return nearest;
}

describe('панель: без зашитых высот интерактивных Button (ui/src)', () => {
  it('h-4..h-12/size-4..size-12 (класс и bracket-нотация) не встречаются на <Button> в ui/src', () => {
    const offenders: string[] = [];
    for (const file of walk(resolve(REPO, UI_ROOT))) {
      if (file.includes(UI_TEST_DIR_MARKER)) continue;
      const relative = file.slice(REPO.length + 1);
      const source = readFileSync(file, 'utf8');

      for (const match of source.matchAll(FORBIDDEN_BUTTON_HEIGHT_CLASS)) {
        if (match.index === undefined) continue;
        const tag = findNearestOpeningTag(source, match.index);
        if (tag && INTERACTIVE_HEIGHT_TAGS.has(tag)) {
          offenders.push(`${relative}: ${match[0]} (на <${tag}>)`);
        }
      }
      for (const match of source.matchAll(FORBIDDEN_BUTTON_HEIGHT_BRACKET)) {
        if (match.index === undefined) continue;
        const value = Number(match[1]);
        const [min, max] = BUTTON_HEIGHT_BRACKET_RANGE;
        if (value < min || value > max) continue;
        const tag = findNearestOpeningTag(source, match.index);
        if (tag && INTERACTIVE_HEIGHT_TAGS.has(tag)) {
          offenders.push(`${relative}: ${match[0]} (на <${tag}>)`);
        }
      }
    }
    expect(
      offenders,
      `высота <Button> должна читать CSS-токен (size="sm"/"default"/"lg"/"icon" через buttonVariants), а не зашитый класс:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});
