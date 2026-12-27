/**
 * Tailwind-классы двухпанельной сетки каталога (каталог-UX A3, спека D2) —
 * общие для CatalogLayout.tsx (список/форма товара) и CategoriesTab.tsx
 * (дерево/карточка категории), которые повторяют ОДИН И ТОТ ЖЕ структурный
 * паттерн: список слева всегда смонтирован, справа — форма или плейсхолдер;
 * < 900px — одна колонка, скрытая панель прячется классом, а не
 * размонтированием (её состояние — поиск/фильтры/выбор — обязано пережить
 * переключение).
 *
 * UI-редизайн, поставка 3 таск 3: раньше это был `.fd-catalog__split` +
 * `[data-pane]`-атрибут с `@media (max-width: 900px)` в styles.css — здесь
 * то же самое, но брейкпоинт и переключение панели выражены классами
 * Tailwind прямо в JSX (`max-[900px]:`), тем же приёмом, что Toolbar.tsx
 * (поставка 3 таск 2) уже использовал для своего адаптива. Пустой pure-модуль
 * (без React) — оба потребителя просто подставляют строку в `className`.
 */
export const catalogSplitClassName =
  'flex items-start gap-6 max-w-[1200px] mx-auto px-4 pb-[60px] pt-5 max-[900px]:flex-col max-[900px]:gap-0';

export const catalogPaneListClassName = 'w-[400px] shrink-0 min-w-0 max-[900px]:w-full';

export const catalogPaneMainClassName = 'flex-1 min-w-0 max-[900px]:w-full';

/** `max-[900px]:hidden` — добавляется вызывающей стороной на панель, которая
 *  СЕЙЧАС не активна (по `screen`/`selectedItem`), только на мобильном
 *  брейкпоинте; на десктопе обе панели видны всегда. */
export const catalogPaneHiddenOnMobileClassName = 'max-[900px]:hidden';

/** «Удалить» inline-подтверждение (не модалка — см. SecurityPage.tsx,
 *  таск 2: тот же приём confirm/cancel-пары взамен триггера). Общий для
 *  ProductForm.tsx и CategoriesTab.tsx — обе формы каталога удаляют записи
 *  этим паттерном. */
export const catalogConfirmClassName = 'mt-3.5 rounded-lg border border-border bg-card p-3';
