/**
 * Чистая половина комбобокса с поиском (ROADMAP §3.26 + §3.28).
 *
 * Зачем он вообще: репозиторий проекта задавался строкой — владелец уходил на
 * GitHub, копировал URL, возвращался и вставлял, — притом что установленный
 * GitHub App уже видит все доступные репозитории (на живой инсталляции их 70),
 * и панель умеет их перечислять (`GET /api/github-app/repos`). Ветка при этом
 * была `<Select>`: список без поиска, в котором ветку `feature/…` из полусотни
 * ищут глазами.
 *
 * Главное правило модуля — **ручной ввод остаётся первым классом**. Список
 * приходит от установки App, а репозиторий может быть вне неё (или вовсе не на
 * GitHub); ветка может ещё не существовать в момент создания проекта. Поэтому
 * набранный текст, которого нет в списке, — не ошибка, а отдельный пункт «взять
 * как есть», и он предлагается ровно тогда, когда добавляет смысл.
 *
 * Логика живёт здесь, а не в `.tsx`, по инварианту 5 карты `docs/map/ui.md`:
 * `ui/vitest.config.ts` не поднимает jsdom, тестируется только чистый `.ts`.
 */

export interface ComboboxOption {
  /** Что уедет в форму при выборе (URL репозитория, имя ветки). */
  value: string;
  /** Что видит человек (`owner/repo`, имя ветки). Ищем и по нему, и по `value`. */
  label: string;
  /** Правая приписка строки — «приватный», «ветка по умолчанию» и т.п. */
  hint?: string;
}

/**
 * Сколько строк показываем максимум. У установки на 70 репозиториев пустой
 * запрос рисует все 70 в скроллящемся списке — это не поиск, а свалка; а сам
 * список поверх Popover ещё и виртуализации не имеет. Обрезаем и ЧЕСТНО
 * говорим, сколько осталось за кадром: «показаны первые 50» — предложение
 * уточнить запрос, а молчаливая обрезка — утверждение, что репозиториев 50.
 */
export const COMBOBOX_VISIBLE_LIMIT = 50;

export interface ComboboxFilterResult {
  /** Что рисовать, не длиннее лимита. */
  visible: ComboboxOption[];
  /** Сколько подошедших строк не поместилось (0 — поместились все). */
  hidden: number;
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * Подходящие строки по подстроке в `label` или в `value`, без регистра.
 *
 * Порядок: сперва те, у кого запрос стоит В НАЧАЛЕ подписи, затем остальные —
 * внутри каждой группы исходный порядок сохраняется. Причина не косметическая:
 * список репозиториев приходит отсортированным по владельцу, и без подъёма
 * префиксных совпадений набранное `shop` показывало сначала
 * `acme/webshop-legacy`, а `acme/shop` — десятой строкой.
 */
export function filterComboboxOptions(
  options: ComboboxOption[],
  query: string,
  limit: number = COMBOBOX_VISIBLE_LIMIT,
): ComboboxFilterResult {
  const q = norm(query);
  const matched = q
    ? options.filter((o) => norm(o.label).includes(q) || norm(o.value).includes(q))
    : options.slice();

  if (q) {
    const prefix: ComboboxOption[] = [];
    const rest: ComboboxOption[] = [];
    for (const o of matched) (norm(o.label).startsWith(q) ? prefix : rest).push(o);
    matched.length = 0;
    matched.push(...prefix, ...rest);
  }

  const visible = matched.slice(0, Math.max(0, limit));
  return { visible, hidden: matched.length - visible.length };
}

/**
 * Значение для пункта «взять как есть», или `null`, когда его показывать не за
 * что.
 *
 * Не показываем, когда:
 * - строка поиска пуста (предлагать нечего);
 * - ровно такое значение уже есть в списке — тогда пункт был бы вторым входом
 *   в ту же строку, и владелец не понял бы, чем они отличаются. Сверка идёт и
 *   по `value`, и по `label`: у репозитория в списке подпись `owner/repo`, а
 *   значение — полный URL, и набранное `owner/repo` обязано узнать себя в нём.
 */
export function manualComboboxEntry(query: string, options: ComboboxOption[]): string | null {
  const raw = query.trim();
  if (!raw) return null;
  const q = raw.toLowerCase();
  if (options.some((o) => norm(o.value) === q || norm(o.label) === q)) return null;
  return raw;
}

/**
 * Подпись выбранного значения на кнопке комбобокса.
 *
 * Значение вне списка (ручной ввод, репозиторий вне установки App) показывается
 * КАК ЕСТЬ, а не как «ничего не выбрано»: иначе кнопка утверждала бы, что поле
 * пустое, при непустой форме. `null` — выбора действительно нет.
 */
export function comboboxDisplayLabel(
  value: string,
  options: ComboboxOption[],
): { label: string; known: boolean } | null {
  if (!value) return null;
  const found = options.find((o) => o.value === value);
  return found ? { label: found.label, known: true } : { label: value, known: false };
}

/* ------------------------------------------------------------------ *
 * Репозитории установки GitHub App → строки комбобокса
 * ------------------------------------------------------------------ */

/** Ровно то, что нужно от `GithubAppRepo` (`GET /api/github-app/repos`). */
export interface RepoOptionSource {
  fullName: string;
  private: boolean;
}

/**
 * Адрес репозитория в той же форме, в какой владелец вставляет его руками, —
 * `https://github.com/<owner>/<repo>`.
 *
 * Именно эта строка едет в `createProject.repoUrl` и в `/detect`, а мастер
 * пускает дальше только URL, содержащий `github.com` (`canNext`). Отдавать
 * сюда `fullName` было бы предложением, которое собственная же форма отвергнет.
 */
export function repoUrlFromFullName(fullName: string): string {
  return `https://github.com/${fullName}`;
}

/** Список репозиториев установки в строки комбобокса. */
export function repoComboboxOptions(repos: RepoOptionSource[]): ComboboxOption[] {
  return repos.map((r) => ({
    value: repoUrlFromFullName(r.fullName),
    label: r.fullName,
    ...(r.private ? { hint: 'приватный' } : {}),
  }));
}

/** Список веток в строки комбобокса; ветка по умолчанию помечается подписью. */
export function branchComboboxOptions(
  branches: string[],
  defaultBranch?: string,
): ComboboxOption[] {
  return branches.map((b) => ({
    value: b,
    label: b,
    ...(defaultBranch && b === defaultBranch ? { hint: 'по умолчанию' } : {}),
  }));
}
