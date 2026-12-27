/**
 * СТОРОЖ ПО ИСХОДНИКУ (волна блога, финальное ревью, пункт I-8) — по образцу
 * catalog-publish-guard.test.ts: читает .tsx как ТЕКСТ, не импортирует их —
 * фронт-тесты портала .tsx не импортируют (react на этапе тестов CI не
 * установлен, см. тот файл).
 *
 * Блог — вторая entries-коллекция, и у неё, в отличие от товаров, НЕТ
 * категорий (`itemSchema` без `ref:categories`, см. `lib/collection-caps.ts`
 * → `flatCollection`/`hasCategoriesRef`). Экран каталога (CatalogLayout,
 * CatalogList, ProductForm, Editor, SchemaForm) стал общим для обеих
 * коллекций волной блога — узлы (а)-(г) ниже это как раз места, где общий код
 * обязан разойтись по признаку «есть категории», а не молча вести себя так,
 * будто категории есть всегда (как было бы, если писать код только под
 * товары). Узлы (д)-(з) — добавлены живым прогоном 2026-09-06: три места
 * ТОГО ЖЕ класса, пропущенные первым раундом (см. их собственные комментарии
 * ниже).
 */
import { describe, it, expect } from 'vitest';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require('node:fs') as typeof import('node:fs');

const catalogLayoutSrc = fs.readFileSync(new URL('../CatalogLayout.tsx', import.meta.url), 'utf8');
const catalogListSrc = fs.readFileSync(new URL('../CatalogList.tsx', import.meta.url), 'utf8');
const productFormSrc = fs.readFileSync(new URL('../ProductForm.tsx', import.meta.url), 'utf8');
const editorSrc = fs.readFileSync(new URL('../Editor.tsx', import.meta.url), 'utf8');
const schemaFormSrc = fs.readFileSync(new URL('../SchemaForm.tsx', import.meta.url), 'utf8');

/**
 * Грубо, но достаточно для этих трёх файлов: обрезает `//`-комментарий до
 * конца строки. Нужно, чтобы негативный ассерт в тесте (б) не спотыкался об
 * исторический комментарий-коммент («раньше бралась entriesNames[0]») —
 * комментарий не код и мутацию не ловит. Ни одна проверяемая строка кода
 * здесь не содержит `//` внутри строкового литерала, так что срез безопасен.
 */
function stripLineComments(src: string): string {
  return src
    .split('\n')
    .map((line) => {
      const i = line.indexOf('//');
      return i === -1 ? line : line.slice(0, i);
    })
    .join('\n');
}

describe('flatCollection: экран каталога без категорий (блог) — сторожа по коду', () => {
  it('(а) CatalogLayout: вкладки Товары/Категории рендерятся только у НЕ-плоской коллекции', () => {
    // Ловит: кто-то уберёт условие — и полоса вкладок «Товары | Категории»
    // (которым у блога взяться неоткуда) вернётся на экран блога.
    expect(catalogLayoutSrc).toContain('{flatCollection ? null : paneTabs}');
  });

  it('(б) Editor: редирект «Категории» ищет entries-коллекцию ПО ПРИЗНАКУ, не по порядку схемы', () => {
    // Позитив: редирект на вкладку категорий стоит на firstCollectionWithCategories.
    expect(editorSrc).toContain('firstCollectionWithCategories(schema!.entries ?? {})');
    // Негатив: старый код брал entriesNames[0] — первую entries-коллекцию по
    // порядку, без проверки, есть ли у неё вообще категории. Если блог (без
    // категорий) идёт в schema.entries раньше каталога, клик «Категории» увёл
    // бы на несуществующую вкладку категорий блога вместо настоящего
    // каталога. Сравниваем код БЕЗ комментариев — иначе споткнёмся об
    // историческую строку «раньше бралась entriesNames[0]» чуть выше в файле.
    expect(stripLineComments(editorSrc)).not.toContain('entriesNames[0]');
  });

  it('(в) SchemaForm.blankItem пропускает поле с format "date"', () => {
    // Ловит: убери `continue` — у новой (ещё не сохранённой) записи появится
    // мусорный `date: ''`, который провалит pattern-валидацию на публикации
    // даже если клиент дату не трогал (см. doc-comment blankItem).
    expect(schemaFormSrc).toContain(
      "if (def.type === 'string' && def.format === 'date') continue;",
    );
  });

  it('(г) CatalogLayout.setByDotPath удаляет ключ при value === undefined', () => {
    // Ловит: замени `delete` на запись `undefined` в объект — ключ доживёт до
    // сохранения как `{ date: undefined }`; JSON.stringify тихо его уронит
    // ПОЗЖЕ, в другом месте и незаметнее (см. doc-comment setByDotPath).
    expect(catalogLayoutSrc).toContain('delete next[dotPath];');
  });

  // Живой прогон 2026-09-06: три пропущенных места ТОГО ЖЕ класса — экран
  // блога (плоская коллекция) показывал категории САЙТА и товарную подпись,
  // потому что признак «нет категорий» проверялся не там или не проверялся
  // вовсе. Тесты (д)-(з) — сторожа по коду для round 2.

  it('(д) CatalogLayout: CatalogList получает groupCategoryOptions с учётом flatCollection', () => {
    // Ловит: кто-то вернёт `groupCategoryOptions={groupCategoryOptions}` без
    // условия — комбобокс и группировка списка блога снова возьмут дерево
    // категорий САЙТА (например, товарных «Окна»/«Двери»), которых у этой
    // (плоской) коллекции нет и быть не может.
    expect(catalogLayoutSrc).toContain(
      'groupCategoryOptions={flatCollection ? [] : groupCategoryOptions}',
    );
  });

  it('(е) CatalogList: комбобокс фильтра по категории не рендерится при пустых groupCategoryOptions', () => {
    // Ловит: уберут условие рендера — на экране без категорий вернётся
    // бессмысленный дропдаун с одним «Все категории» и без единого пункта.
    expect(catalogListSrc).toContain('{groupCategoryOptions.length > 0 && (');
  });

  it('(ж) CatalogList: плейсхолдер поиска про «бренд» — только когда поле есть в схеме', () => {
    // Ловит: вернут безусловный t('catalogSearchPlaceholder') — плейсхолдер
    // снова обещает поле «бренд», которого нет в itemSchema плоской
    // коллекции (блог).
    expect(catalogListSrc).toContain(
      "hasBrands ? t('catalogSearchPlaceholder') : t('catalogSearchPlaceholderNoBrand')",
    );
  });

  it('(з) ProductForm: sticky-хедер формы использует generic «← К списку», не товарную подпись', () => {
    // Ловит: вернут catalogBackToProducts («← Товары») — товарная подпись
    // поверх формы статьи блога.
    expect(productFormSrc).not.toContain('catalogBackToProducts');
    expect(productFormSrc.match(/catalogBackToList/g) ?? []).toHaveLength(
      // Sticky-хедер (эта правка) + recovery-кнопка «запись удалена в другом
      // месте» (была и раньше) — ровно два места.
      2,
    );
  });

  // ─── Кнопки формы записи (находка владельца 06.09.2026) ──────────────────
  // Логика — в react-free `lib/entry-form-actions.ts` и покрыта своим
  // юнит-тестом; здесь сторожим ПРОВОДКУ: без неё логика есть, а кнопки её
  // не спрашивают — ровно так и жил дефект («Сохранить черновиком» активна на
  // пустой новой записи → слаг навсегда `item`).

  it('(и) CatalogLayout: состояние кнопок считается и уезжает в форму', () => {
    // Ловит: убрали вызов или перестали пробрасывать проп — кнопки снова
    // всегда активны.
    expect(catalogLayoutSrc).toContain('const formActions = entryFormActions({');
    expect(catalogLayoutSrc).toContain('isCreate: editingSlug === null');
    expect(catalogLayoutSrc).toContain('formActions={formActions}');
  });

  /**
   * (л) Живой прогон 2026-09-07. Чипы списка расходятся НЕ все сразу.
   *
   * Тест-план требовал у плоской коллекции прятать «Черновики/Хиты/Новинки»
   * целиком — и был неправ в первой трети. `draft` есть у КАЖДОЙ
   * entries-коллекции, включая блог, поэтому «Черновики» остаются безусловно,
   * а по признаку схемы уезжают только товарные «Хит» и «Новинка»: фильтр по
   * полю, которого в схеме нет, спрятал бы весь список.
   *
   * Живьём на блоге видно ровно это: чип «Черновики» есть, двух других нет.
   * Замок держит обе стороны — и что товарные под условием, и что черновики
   * БЕЗ условия, иначе «починка» плана превратилась бы в потерю рабочего
   * фильтра.
   */
  it('(л) CatalogList: «Черновики» безусловны, «Хит»/«Новинка» — по схеме', () => {
    const src = stripLineComments(catalogListSrc);
    const chips = src.slice(src.indexOf('const chips'), src.indexOf('.filter((c)'));

    expect(chips).toContain('hasHitChip && {');
    expect(chips).toContain('hasNewChip && {');
    // Черновики идут первым элементом массива, без условия перед объектом.
    expect(chips).toMatch(/\[\s*\{\s*label: t\('catalogChipDrafts'\)/);
    expect(chips).not.toMatch(/\w+ && \{\s*label: t\('catalogChipDrafts'\)/);
  });

  /**
   * (м) Признаки чипов берутся из СХЕМЫ, а не из имени коллекции: «блог» и
   * «товары» — не список зашитых имён, а наличие полей.
   */
  it('(м) CatalogLayout: hasHitChip/hasNewChip выводятся из itemSchema', () => {
    const src = stripLineComments(catalogLayoutSrc);
    // Только положительные ассерты: негативный «не по имени коллекции»
    // пришлось снять — `[^;]*` перескакивал через переводы строк и цеплял
    // JSX-пропсы (`hasHitChip={hasHitChip}` … `collectionName={…}`), где
    // точек с запятой нет вовсе. Сторож, падающий не по той причине, хуже
    // отсутствующего: он врёт о том, что охраняет.
    expect(src).toMatch(/const hasHitChip = hasProperty\(itemSchema, 'isHit'\);/);
    expect(src).toMatch(/const hasNewChip = hasProperty\(itemSchema, 'isNew'\);/);
  });

  it('(к) ProductForm: обе кнопки спрашивают formActions', () => {
    // Ловит: сняли условие с одной из кнопок — например, оставили публикацию
    // активной на пустой новой записи.
    expect(productFormSrc).toContain('!formActions.canSaveDraft');
    expect(productFormSrc).toContain('!formActions.canPublish');
  });
});
