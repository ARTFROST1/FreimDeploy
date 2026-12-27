/**
 * Every string the client-portal SPA shows a user. Single language for now
 * (ru) — a second language would mean a second sibling dictionary plus a
 * pick-by-`navigator.language` switch in `t`/`ru` below; there is no such
 * switch yet, so this file is the only place UI copy lives.
 *
 * Plain strings live under `ru` and are read through `t(key)`. Strings that
 * need to interpolate a runtime value (a count, a name, a server message)
 * are functions on the same object instead — call them directly, e.g.
 * `ru.fieldsToFix(3)`. `RuKey` (and therefore `t`) only covers the plain
 * string entries; TypeScript rejects trying to `t()` a function entry.
 */
const ru = {
  // App shell
  appLoading: 'Загрузка...',
  siteEditorBrand: 'Редактор сайта',
  logout: 'Выйти',
  // A2 (каталог-UX): хлебная крошка единого хедера — см. App.tsx.
  crumbsNavLabel: 'Навигация',
  crumbEditor: 'Редактор',
  // I-2 (final review, волна блога): было «Новый товар» — экран записей
  // теперь общий для товаров и статей блога (entries-коллекции), строка
  // должна быть generic. Не трогать catalogTabProducts и другие
  // категорийные строки — они видны только у каталога, там «Товары» правда.
  crumbNewEntry: 'Новая запись',
  crumbCategories: 'Категории',
  // A2 (каталог-UX): единый dirty-guard hash-навигации (use-route.ts) и
  // logout (App.tsx) — заменил editorDiscardConfirm/catalogDiscardConfirm
  // (тот же текст, одна точка confirm'а вместо трёх).
  routeDiscardConfirm: 'Несохранённые изменения будут потеряны. Продолжить?',
  // UI-редизайн, поставка 3 таск 2: переключатель темы в хедере (useTheme
  // из @fd/uikit, тот же паттерн, что у sidebar.tsx панели).
  themeDark: 'Тёмная',
  themeLight: 'Светлая',
  themeSystem: 'Системная',

  // LoginPage
  loginTitle: 'Вход в редактор',
  loginFailedGeneric: 'Не удалось войти',
  // CMS-F32: было 'Email' — единственная английская строка во всём портале,
  // и стояла она на форме входа, рядом с «Пароль» и «Войти». Требование
  // зоны (docs/testing/cms/TEST-PLAN.md §9) — ни одной английской строки
  // на RU-сервере; замок ниже, в __tests__/i18n-ru.test.ts.
  email: 'Почта',
  password: 'Пароль',
  showPassword: 'Показать пароль',
  hidePassword: 'Скрыть пароль',
  signIn: 'Войти',
  signingIn: 'Входим...',
  // LoginPage: proof-of-work captcha + TOTP
  powPreparing: 'Проверяем, что вы не робот...',
  powFailed: 'Проверка не пройдена — попробуйте снова',
  totpLabel: 'Код из приложения',
  totpHint: 'Введите 6-значный код из приложения-аутентификатора',
  accountLocked: 'Слишком много неудачных попыток. Повторите попытку позже.',

  // ChangePasswordPage (forced first-login change and voluntary change)
  changePasswordTitle: 'Смена пароля',
  changePasswordForced:
    'Пароль, который вам выдали, нужно сменить — только после этого редактор станет доступен. Выданный пароль передавался в мессенджере, поэтому он одноразовый.',
  currentPassword: 'Текущий пароль',
  newPassword: 'Новый пароль',
  repeatNewPassword: 'Повторите новый пароль',
  passwordsDoNotMatch: 'Пароли не совпадают',
  passwordRuleHint: 'Не короче 12 символов, без очевидных слов и последовательностей.',
  savePassword: 'Сохранить пароль',
  savingPassword: 'Сохраняем...',
  passwordChanged: 'Пароль изменён.',
  changePasswordFailed: 'Не удалось сменить пароль',

  // SecurityPage — вход и второй фактор
  securityTitle: 'Безопасность входа',
  securityOpen: 'Безопасность',
  totpSectionTitle: 'Подтверждение по коду из телефона',
  totpOn: 'Включено',
  totpOff: 'Выключено',
  totpWhy:
    'Кроме пароля при входе будет спрашиваться 6-значный код из приложения на телефоне. Даже если пароль кто-то узнает, войти без вашего телефона не получится.',
  totpStart: 'Включить',
  totpStep1:
    'Установите на телефон приложение для кодов — Google Authenticator, 1Password или любое похожее. Затем добавьте новую запись и введите этот ключ:',
  totpCopyKey: 'Скопировать ключ',
  totpCopied: 'Скопировано',
  totpOpenLink: 'открыть на телефоне и добавить автоматически',
  totpStep2: 'Введите код, который показало приложение:',
  totpConfirm: 'Подтвердить',
  totpCancel: 'Отмена',
  totpEnabledOk: 'Готово. Теперь при входе будет запрашиваться код.',
  totpBadCode:
    'Код не подошёл. Проверьте, что на телефоне включено автоматическое время, и введите следующий код.',
  totpDisableTitle: 'Выключить подтверждение по коду?',
  totpDisableWhy:
    'Вход снова будет защищён только паролем. Введите текущий пароль, чтобы подтвердить, что это вы.',
  totpDisable: 'Выключить',
  totpDisabledOk: 'Подтверждение по коду выключено.',
  totpDisableFailed: 'Не удалось выключить — проверьте пароль',
  totpLostPhone:
    'Если потеряете телефон — напишите тому, кто выдал вам доступ: он выключит подтверждение по коду, и вы сможете войти по паролю.',

  // Editor: load/save/publish status line
  loadError: 'Ошибка загрузки',
  saving: 'Сохраняем...',
  draftSaved: 'Черновик сохранён.',
  publishing: 'Публикуем...',
  publishedSuccess: 'Опубликовано — сборка завершена успешно.',
  publishingQueueFallback: 'в очереди',
  stillBuilding: 'Публикуем... сборка ещё не завершилась, загляните на страницу позже.',

  // Editor: collections / items list
  siteSectionsTitle: 'Разделы сайта',
  hasChanges: 'Есть изменения',
  unsavedChanges: 'Не сохранено',
  legendUnsaved: 'не сохранено',
  legendPending: 'сохранено, не опубликовано',
  removeItem: 'Удалить запись',
  addItem: '+ Добавить запись',
  /** CMS-F7: лимит длины коллекции — показываем ДО попытки добавить. */
  itemsLimitReached: (limit: number) =>
    `Достигнут предел: ${limit} записей — так задумано на сайте`,
  newRecordBadge: 'новая запись',
  missBadge: 'видно после публикации',
  hintEdit:
    'Кликните любой выделенный рамкой элемент на сайте справа — откроется его поле здесь, в панели. Изменения сразу видны на странице, на живой сайт попадают после «Опубликовать».',
  hintPreview:
    'Режим предпросмотра — кликайте по сайту как обычный посетитель. Переходите по страницам, чтобы отредактировать их: вернитесь в «Редактирование», когда будете готовы.',
  siteOriginInvalid:
    'Адрес сайта настроен неверно — обратитесь к разработчику: редактор не может открыть предпросмотр.',
  save: 'Сохранить',
  saveFirst: 'Сначала сохраните изменения',
  publish: 'Опубликовать',
  siteIframeTitle: 'Ваш сайт',

  // SchemaForm
  idPrefix: 'ID: ',
  // SchemaForm: id field, new (unsaved) item only — see FieldInput's
  // `isNewItem` doc comment.
  idEditableHint: 'Латиница, цифры, дефис. После сохранения изменить нельзя.',
  idPatternError: 'Только латинские строчные буквы, цифры и дефис.',
  // Round-2 (post-review) fix: shown instead of idPatternError when the
  // typed id collides with an existing record's id — see FieldInput's
  // `takenIds` doc comment.
  idTakenError: 'Такой id уже занят — выберите другой.',
  perLineSuffix: ' (по строке на пункт)',
  // §5.11: у поля нет `description` в схеме сайта, и вместо подписи клиент
  // видит сырой английский ключ (`metaTitle`, `leadTime`). Ключ показать
  // всё равно надо — другого имени у поля нет, — но молчать об этом нельзя:
  // требование зоны «ни одной английской строки на RU-сервере»
  // (docs/testing/cms/TEST-PLAN.md §9) нарушено, и нарушено ТИХО. Плашка
  // рядом с ключом — то, что превращает тихий дефект схемы в заметный.
  // Чинить сами подписи — работа того, кто правит схему сайта.
  fieldNoLabel: 'без подписи',
  fieldNoLabelHint:
    'У поля нет подписи в схеме сайта — показано техническое имя. Сообщите разработчику сайта.',
  imagePick: 'Выбрать файл…',
  imageReplace: 'Заменить…',
  imageUploading: 'Загрузка...',
  // SchemaForm: enum-select / ref:categories-select empty option (catalog wave)
  selectEmptyOption: '— не выбрано —',
  // SchemaForm: same selects, but required — disabled placeholder instead
  // of a real "not chosen" option, so an empty value never gets displayed
  // as if the first real option were silently selected.
  selectPlaceholder: '— выберите —',
  // SchemaForm: array-of-images field (catalog wave, e.g. product gallery)
  imageArrayAdd: '+ Добавить фото',
  imageArrayRemove: 'Удалить фото',

  // MediaLanes (каталог-UX A4): медиа-полосы формы товара — заголовки полос,
  // multi-select с панелью действий, пачечная загрузка. Строки отказов
  // зеркалят серверные правила (routes/upload.ts: 5 МБ, PNG/JPEG/WebP) —
  // меняются ВМЕСТЕ с lib/upload-queue.ts.
  mediaLaneNotChosen: 'Не выбрана',
  mediaLaneEmpty: 'Пусто',
  mediaUpload: '+ Загрузить',
  mediaRemove: 'Удалить',
  mediaClearSelection: 'Снять выделение',
  mediaSelected: (n: number) => `Отмечено: ${n}`,
  mediaMoveTo: (label: string) => `→ в ${label}`,
  mediaLaneCountOf: (n: number, m: number) => `${n} из ${m}`,
  mediaUploadProgress: (n: number, m: number) => `Загружаю ${n} из ${m}…`,
  mediaRefusedType: (name: string) => `${name}: неподдерживаемый тип — нужен PNG, JPEG или WebP`,
  mediaRefusedSize: (name: string) => `${name}: файл больше 5 МБ`,
  mediaRefusedCapacity: (name: string) => `${name}: в полосах не осталось места`,
  mediaUploadFailed: (name: string, message: string) => `${name}: ${message}`,
  mediaMoveRejected: (n: number) => `Не перенесено: ${n} — нет места в целевой полосе`,

  // Каталог (catalog wave, Task 10; A3 — CatalogLayout/CatalogList/ProductForm)
  catalogSearchPlaceholder: 'Название, slug или бренд…',
  // Живой прогон 2026-09-06: у блога (плоская коллекция, itemSchema без
  // `brands`) плейсхолдер выше врал — товарного поля «бренд» у записи нет и
  // не будет. CatalogList выбирает между этой строкой и catalogSearchPlaceholder
  // по hasProperty(itemSchema, 'brands') (см. CatalogLayout.tsx → hasBrands).
  catalogSearchPlaceholderNoBrand: 'Название или slug…',
  // I-2: generic — экран записей общий для товаров и статей блога.
  catalogAdd: '+ Добавить запись',
  // A3 (каталог-UX): тулбар списка — фильтр по категориям и чипы.
  catalogAllCategories: 'Все категории',
  catalogCategoryFilterLabel: 'Фильтр по категории',
  catalogChipDrafts: 'Черновики',
  catalogChipHits: 'Хиты',
  catalogChipNew: 'Новинки',
  // A3: entries есть, но активные фильтры спрятали всё — НЕ catalogEmpty
  // («Товаров пока нет» врал бы про непустой каталог).
  catalogNoMatches: 'Ничего не найдено — измените поиск или фильтры.',
  // A3: правая панель без открытого товара (route catalog-list, ≥900px).
  // I-2: generic.
  catalogPickHint: 'Выберите запись слева или добавьте новую.',
  // I-2: generic — sticky-заголовок формы записи (товар или статья блога).
  catalogNewProduct: 'Новая запись',
  // A3: заголовки секций формы (спека D3).
  catalogSectionMain: 'Основное',
  catalogSectionMedia: 'Медиа',
  catalogSectionProps: 'Цена и свойства',
  catalogSectionDescription: 'Описание',
  catalogSectionSeo: 'SEO',
  // §5.13: три латинские буквы клиенту-мебельщику не говорят ничего, а
  // разворачивать их в «поисковую оптимизацию» — менять непонятное на
  // неточное (в этих полях он правит не оптимизацию, а то, что видно в
  // выдаче). Поэтому аббревиатура остаётся заголовком, а рядом — одна
  // строка о том, ЧТО именно тут настраивается. Второй идиомы подписей это
  // не заводит: строка живёт ПОД заголовком секции, ровно там же и в том же
  // виде, что счётчик размера описания (ProductForm), и остаётся
  // единственным подзаголовком секции в форме.
  catalogSectionSeoHint: 'Как товар выглядит в поиске Яндекса и Google',
  catalogSectionOther: 'Прочее',
  // Task 12 review fix: the spec called for a CLICKABLE link straight to
  // Editor's `categories` collection, not a static hint pointing at it — с
  // A2 это hash-роут '#/catalog/<c>/categories' (см. lib/route.ts / App.tsx).
  catalogEditCategories: 'Изменить категории',
  catalogEmpty: 'Товаров пока нет.',
  catalogUncategorized: 'Без категории',
  catalogBadgeHit: 'Хит',
  catalogBadgeNew: 'Новинка',
  catalogBadgeDraft: 'Черновик',
  catalogBodyLabel: 'Подробное описание',
  catalogOpenPage: 'Открыть страницу ↗',
  catalogSaveDraft: 'Сохранить черновиком',
  // Подсказки на ЗАПЕРТЫХ кнопках формы записи: кнопка без объяснения выглядит
  // сломанной. Разбор состояний — lib/entry-form-actions.ts.
  catalogFillRequiredFirst: 'Заполните обязательные поля — они отмечены звёздочкой',
  catalogNothingToSave: 'Изменений нет — сохранять нечего',
  catalogAlreadyPublished: 'Уже опубликовано, изменений нет',
  catalogPublish: 'Опубликовать',
  catalogDelete: 'Удалить',
  // I-2: generic.
  catalogDeleteConfirm: 'Удалить запись без возможности восстановления?',
  catalogCancel: 'Отмена',
  // Живой прогон 2026-09-06: sticky-хедер формы записи держал отдельную
  // товарную строку «← Товары» (была catalogBackToProducts) — на экране
  // блога она врала так же, как «Новый товар» до фикса I-2. Портал не знает
  // склонений коллекций («Товары»/«Статьи»/…), поэтому одна generic-строка
  // на оба места: sticky-хедер формы (ProductForm.tsx) и recovery-кнопка
  // «запись удалена в другом месте» (тоже ProductForm.tsx, было и здесь).
  catalogBackToList: '← К списку',
  catalogDraftSaved: 'Черновик сохранён.',
  // QA-8 (deep-hunt): draft:true saved OVER a previously-published record —
  // see CatalogLayout's `wasPublished`. Distinct from `catalogDraftSaved`
  // (a brand-new item's first save, or re-saving an already-draft item)
  // since THIS actually takes a live page down once the site rebuilds.
  catalogUnpublished: 'Черновик сохранён — страница будет снята с сайта после пересборки.',
  catalogPublished: 'Опубликовано.',
  // I3 (final review): a 409 CONFLICT no longer auto-reloads the form (that
  // silently discarded the client's in-progress edits) — this status pairs
  // with the explicit "Загрузить свежую версию" button below.
  catalogConflictKeepEdits: 'Товар изменён в другом месте. Ваши правки не отправлены.',
  catalogLoadFresh: 'Загрузить свежую версию',
  // Round-2 (post-review): loadFreshVersion's own two failure states — see
  // its doc comment for why they're distinct from staleAfterSave/conflict.
  catalogDeletedElsewhere: 'Запись удалена в другом месте.',
  catalogLoadFreshFailed: 'Не удалось загрузить — попробуйте ещё раз.',
  // Round-2 (post-review): legacy product whose category is a fork (has its
  // own subcategories) or no longer exists — see CatalogLayout's
  // `categoryIsForkOrMissing`.
  catalogCategoryForkWarning:
    'Категория содержит подкатегории — выберите конечную (без подкатегорий).',
  // CMS-F32: почему «Опубликовать» заперта. Сборка сайта отбрасывает
  // черновики ДО проверки ссылок на категории (см. buildCatalogPaths в
  // стартере), поэтому негодная категория ломает сборку только у
  // ОПУБЛИКОВАННОГО товара — черновик с ней сохраняется свободно.
  catalogPublishBlockedCategory:
    'Сначала выберите категорию из списка — с этой сайт не соберётся. Черновик сохранить можно.',
  catalogUnknownCollection: 'Неизвестная коллекция каталога — обратитесь к разработчику.',
  catalogLoadError: 'Не удалось загрузить каталог',
  // Post-save confirmation re-read failed (review finding): the write ITSELF
  // succeeded — this must not read as an error — but the form's sha is now
  // unknown, so Save/Publish are disabled until "Обновить" re-reads it.
  catalogSavedButStale: 'Сохранено, но не удалось обновить форму — обновите список.',
  catalogRefresh: 'Обновить',
  // I5 (final review): the record's known publish-state badge, opposite of
  // `catalogBadgeDraft` (already defined below, reused here).
  catalogStatusPublished: 'Опубликован',
  // B1 (final review): the build-visibility banner's two terminal states —
  // see CatalogLayout's `pollBuildStatus`.
  catalogBuildDone: 'Сборка сайта завершена.',
  // M4 (deep-hunt): DELETE 409'd — see `performDelete`'s catch branch.
  catalogDeleteConflict: 'Запись изменена в другом месте.',
  catalogConflictRefreshList: 'Обновить список',
  // M7 (deep-hunt): shown under the required `category` field when there is
  // literally nothing pickable — see CatalogLayout's `categoryPickerEmpty`.
  catalogNoCategoriesHint: 'Сначала создайте категорию.',

  // Каталог-UX A5 (спека D5): вкладка «Категории» — переключатель панели,
  // дерево со счётчиками и карточка категории (CategoriesTab.tsx).
  catalogTabProducts: 'Товары',
  catalogTabCategories: 'Категории',
  catalogTabsLabel: 'Разделы каталога',
  catalogCategoryAdd: '+ Добавить категорию',
  catalogCategoryDelete: 'Удалить категорию',
  catalogCategoryPickHint: 'Выберите категорию слева или добавьте новую.',
  catalogCategoriesEmpty: 'Категорий пока нет — добавьте первую.',
  catalogCategoryUnnamed: '(без названия)',
  catalogBackToCategories: '← Категории',
  catalogCategoriesLoadError: 'Не удалось загрузить категории',

  // Toolbar
  editorTabsLabel: 'Режим редактора',
  editTab: 'Редактирование',
  previewTab: 'Предпросмотр',
  // Мост из iframe (каталог-UX B, спека D6): в превью открыта страница товара
  // entries-коллекции — кнопка перехода к его записи в каталоге.
  editThisEntry: 'Редактировать эту запись',
  openSite: 'Открыть сайт',
  pagesSelectLabel: 'Страница',
  undoTitle: 'Отменить (Cmd+Z)',
  redoTitle: 'Повторить (Cmd+Shift+Z)',

  // api.ts
  sessionExpired: 'Сессия истекла — войдите заново',

  // --- Parametrized (functions, not read through t()) ---
  powProgress: (percent: number) => `Проверяем, что вы не робот... ${percent}%`,
  lockedRetryIn: (seconds: number) =>
    `Слишком много неудачных попыток. Повторите через ${Math.ceil(seconds / 60)} мин.`,
  fieldsToFix: (n: number) => `Исправьте поля: ${n}`,
  // CMS-F18: клиент не имеет доступа ни к логам, ни к панели — «обратитесь к
  // разработчику» не говорит ему ни что случилось с его правками, ни что
  // делать. Важнее всего первое: контент НЕ потерян, он уже в репозитории.
  buildFailed: (status: string) =>
    `Сборка сайта не удалась (${status}). Ваши изменения сохранены и не потеряны, ` +
    `но живой сайт пока не обновился — сообщите владельцу сайта: причина видна в панели.`,
  publishingBuild: (status: string) => `Публикуем... сборка (${status})`,
  saveErrorNamed: (name: string, message: string) => `Ошибка сохранения «${name}»: ${message}`,
  saveError: (message: string) => `Ошибка сохранения: ${message}`,
  publishedNoRedeploy: (message: string) =>
    `Опубликовано, но пересборка не запустилась: ${message}`,
  // B2 side effect (final review): an update's draft:true (unpublish) now
  // also attempts a redeploy — same shape as `publishedNoRedeploy` above,
  // worded for the draft-save case instead of "Опубликовано".
  catalogDraftSavedNoRedeploy: (message: string) =>
    `Черновик сохранён, но пересборка не запустилась: ${message}`,
  // B1 (final review): the build-visibility banner's failure state — see
  // CatalogLayout's `pollBuildStatus` (mirrors Editor.tsx's own `buildFailed`
  // wording, distinct key/copy since it's scoped to the catalog page).
  catalogBuildFailed: (status: string) =>
    `Сборка сайта упала: ${status}. Обратитесь к разработчику.`,
  publishErrorNamed: (name: string, message: string) => `Ошибка публикации «${name}»: ${message}`,
  publishError: (message: string) => `Ошибка публикации: ${message}`,
  itemFallback: (idx: number) => `Запись ${idx + 1}`,
  serverError: (status: number, snippet: string) => `Ошибка сервера (${status}): ${snippet}`,
  requestFailed: (status: number) => `Запрос не выполнен: ${status}`,
  // CatalogLayout body-size counter, e.g. "12 КБ из 64".
  catalogBodyCounter: (kb: number) => `${kb} КБ из 64`,
  // A3: счётчик в заголовке группы — «показано из всего» (фильтры/поиск).
  catalogGroupCounter: (visible: number, total: number) => `${visible} из ${total}`,
  // A5 (спека D5): confirm-текст удаления категории — предупреждаем про
  // подкатегории/товары, но НЕ блокируем (сервер и сборка сайта валидируют).
  categoryDeleteConfirm: (name: string) => `Удалить категорию «${name}»?`,
  categoryDeleteChildrenWarning: (n: number) => `Подкатегорий: ${n} — они останутся без родителя.`,
  categoryDeleteProductsWarning: (n: number) =>
    `Товаров с этой категорией: ${n} — они попадут в «Без категории».`,
  // UI-редизайн, поставка 3 таск 2: подпись переключателя темы (aria-label/title).
  themeToggleLabel: (themeLabel: string) => `Тема: ${themeLabel} — нажмите, чтобы сменить`,
} as const;

export type RuKey = {
  [K in keyof typeof ru]: (typeof ru)[K] extends string ? K : never;
}[keyof typeof ru];

export function t(key: RuKey): string {
  return ru[key] as string;
}

export { ru };
