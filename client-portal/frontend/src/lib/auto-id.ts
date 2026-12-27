/**
 * Кандидат в id новой записи — транслит от её ИМЕНИ, а не машинный
 * `categories-4`. Чистый модуль без React (CI-ловушка фронт-тестов).
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * У товара slug считает сервер — от заголовка, транслитом (entries-service,
 * `uniqueSlug`), и клиент получает `stul-venskiy`. У категории id выбирается в
 * браузере, и до §5.3 предлагался машинный `categories-<rand6>`. Поле
 * редактируемое, но предлагать клиенту-мебельщику придумать латинский
 * идентификатор — значит почти гарантированно получить `categories-4` во всех
 * ссылках сайта: id уходит в маршруты Astro и в поле `parent` других
 * категорий, то есть живёт дольше всего остального.
 *
 * ─── Когда id ПОДХВАТЫВАЕТ имя, а когда нет ─────────────────────────────────
 *
 * Только пока запись новая И её id никто не трогал руками. «Не трогал»
 * проверяется двумя независимыми способами, и оба должны быть за: экран
 * помнит, редактировалось ли поле id (`idTouched`), а `isMachineId` смотрит,
 * выглядит ли текущее значение как то, что выдал `nextId` для этой коллекции.
 * Второй нужен на случай, если запись пересоздали/перевыбрали и флаг сбросился;
 * первый — на случай, если клиент СВОИМИ руками ввёл строку, которая случайно
 * похожа на машинную. Сохранённую запись это не касается вовсе: её id
 * неизменяем (SchemaForm, ветка `id`).
 */
import { slugify, uniqueSlug } from './translit';

/** Имена полей, которые в схемах стартера играют роль «названия»: у категорий
 *  это `name`, у большинства прочих коллекций — `title`. Порядок = приоритет. */
const TITLE_FIELDS = ['name', 'title', 'label'] as const;

/** Первое из TITLE_FIELDS, реально объявленное в схеме элемента; null — схема
 *  без названия (тогда подхватывать нечего). */
export function titleFieldOf(properties: Record<string, unknown> | undefined): string | null {
  if (!properties) return null;
  return TITLE_FIELDS.find((field) => field in properties) ?? null;
}

/** Похоже ли значение на то, что выдаёт `nextId(collection, …)`:
 *  `<collection>-<число>` или `<collection>-<6 символов base36>`. */
export function isMachineId(collection: string, id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return new RegExp(`^${collection}-(?:[0-9]+|[a-z0-9]{6})$`).test(id);
}

/**
 * Новый id для НОВОЙ записи, у которой только что поправили название, или
 * null — «оставить как есть». Возвращаемое значение всегда проходит паттерн
 * поля id (`^[a-z0-9-]+$`) и не занято: `uniqueSlug` тот же, что у товаров на
 * сервере (пришпилен `__tests__/translit-pin.test.ts`).
 *
 * Имя, из которого не остаётся ни одного пригодного символа (одни знаки
 * препинания, иероглифы), дало бы фолбэк `item` — такой id ничем не лучше
 * машинного и хуже тем, что притворяется осмысленным. В этом случае —  null,
 * и остаётся `categories-N`.
 */
export function nextIdFromTitle(params: {
  isNew: boolean;
  idTouched: boolean;
  collection: string;
  currentId: unknown;
  title: unknown;
  /** Id всех ОСТАЛЬНЫХ записей коллекции. */
  takenIds: Set<string>;
}): string | null {
  const { isNew, idTouched, collection, currentId, title, takenIds } = params;
  if (!isNew || idTouched) return null;
  if (!isMachineId(collection, currentId)) return null;
  if (typeof title !== 'string' || slugify(title) === '') return null;

  const candidate = uniqueSlug(title, takenIds);
  return candidate === currentId ? null : candidate;
}
