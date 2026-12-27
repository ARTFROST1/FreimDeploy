/**
 * Компоненты `ui/src/components/**` — подписи, живущие вне страниц.
 *
 * Правила и языковой стиль — в шапке `ui/src/i18n/index.ts`. Ключи этой зоны
 * начинаются с её имени: словарь склеивается ПЛОСКО, и одинаковый ключ в двух
 * модулях молча перекрыл бы соседа.
 *
 * ГРАНИЦА ЗОНЫ, о которую тут легко порезаться. Компоненты панели показывают
 * не только подписи: `deploy-log.tsx` и `log-viewer.tsx` рисуют ЛОГИ, а
 * `deploy-progress.tsx` — шаги пайплайна. Строка, с которой что-то СРАВНИВАЮТ
 * или по которой что-то ПАРСЯТ, подписью не является и сюда не едет, как бы
 * она ни выглядела на экране. Такие строки живут там, где их разбирают:
 * подписи шагов сборки — в `ui/src/lib/deploy-log-sources.ts`
 * (`Installing dependencies`, `Building release`: по ним уже сохранённые логи
 * раскладываются на «сборку» и «платформу»), имена шагов — в
 * `ui/src/lib/deploy-steps.ts`, уровни журнала (`ERROR`/`WARN`) — в
 * `log-viewer.tsx`, где по ним выбирается цвет. Перевод любой из них
 * переложил бы вывод сборки в чужую вкладку на КАЖДОМ уже сохранённом
 * деплое живых установок — молча, без единой ошибки.
 *
 * Здесь же нет и того, что человек не читает: значений `data-*`, имён
 * CSS-классов, ключей API, поисковых значений `value` у пунктов cmdk
 * (`command-palette.tsx` ищет по ним, а показывает соседнюю строку).
 *
 * Имён с диска клиента (`frostdeploy.json`, `FD_*`) в готовых строках нет —
 * это правило шапки хаба. Там, где подпись без такого имени не имеет смысла,
 * запись сделана ФУНКЦИЕЙ, а само имя приезжает из места вызова.
 */
export const components = {
  /* ── общее для нескольких компонентов ───────────────────────────── */
  /** Пустой результат поиска: ⌘K-палитра и комбобокс. */
  componentsNothingFound: 'Ничего не найдено',
  /** Заголовок блока «запрос не удался» — редактор env и предпросмотр. */
  componentsLoadErrorTitle: 'Ошибка загрузки',
  /** Кнопка «добавить строку»: редактор переменных и диалог сервиса. */
  componentsAdd: 'Добавить',
  componentsNewProject: 'Новый проект',
  componentsRevealValue: 'Показать значение',
  componentsHideValue: 'Скрыть значение',

  /* ── навигация: сайдбар и ⌘K-палитра ────────────────────────────── */
  // Сайдбар держит ОДИН пункт «Настройки»; разделы внутри — это вкладки
  // `settings-layout.tsx`. Палитра сверяется со ВКЛАДКАМИ, а не с сайдбаром
  // (спека 2026-09-06-panel-ia, ловушка 4): иначе «Бэкапы» перестанут
  // находиться поиском. Ключи `componentsNav*` разделов остаются для неё.
  componentsNavOverview: 'Обзор',
  componentsNavServers: 'Серверы',
  componentsNavCms: 'CMS-порталы',
  componentsNavSettings: 'Настройки',
  componentsNavMyAccount: 'Мой аккаунт',
  componentsNavPlatform: 'Платформа',
  componentsNavSecurity: 'Безопасность',
  componentsNavBackups: 'Бэкапы',
  // не используется с 2026-09-06 (GitHub App — страница без вкладки палитры),
  // оставлен до ревизии словаря
  componentsNavGithubApp: 'GitHub App',
  componentsNavAbout: 'О программе',

  /* ── add-service-dialog.tsx ─────────────────────────────────────── */
  componentsAddServiceTitle: 'Добавить сервис',
  /**
   * Имя файла-контракта приезжает аргументом: в словаре его быть не должно
   * (шапка `index.ts`), а без него фраза не объясняет, что именно победит.
   */
  componentsAddServiceDescription: (configFile: string): string =>
    `Новый деплоюемый юнит в этом проекте. Если репозиторий содержит ${configFile} со списком сервисов, он переопределит это при следующем деплое.`,
  componentsAddServiceNameLabel: 'Имя *',
  componentsAddServiceNameRequired: 'Введите имя сервиса',
  componentsAddServiceNameTooLong: (max: number): string => `Не длиннее ${max} символов`,
  componentsAddServiceNameFormat:
    'Только строчные латинские буквы, цифры и дефис; начинается с буквы или цифры',
  componentsAddServiceRuntimeLabel: 'Runtime *',
  componentsAddServiceRoleLabel: 'Роль',
  componentsAddServiceStaticIsWeb: 'Static-сервис всегда web.',
  componentsAddServiceRootDirLabel: 'Root directory',
  componentsAddServiceRootDirPlaceholder: 'Пусто — корень репозитория',
  componentsAddServiceBuildCmdLabel: 'Build command',
  componentsAddServiceStartCmdLabel: 'Start command',
  componentsAddServiceStartCmdHint:
    'Понадобится перед деплоем — можно задать позже в настройках сервиса.',
  componentsAddServiceOutputDirLabel: 'Output directory',
  componentsAddServiceSubmitting: 'Добавление…',
  componentsAddServiceCreated: 'Сервис добавлен',
  componentsAddServiceFailed: 'Не удалось добавить сервис',

  /* ── app-layout.tsx ─────────────────────────────────────────────── */
  componentsAppLayoutOpenMenu: 'Открыть меню',

  /* ── command-palette.tsx ────────────────────────────────────────── */
  componentsPaletteSearchPlaceholder: 'Проект, сервер, раздел…',
  componentsPaletteGroupProjects: 'Проекты',
  componentsPaletteGroupServers: 'Серверы',
  componentsPaletteGroupSections: 'Разделы',
  componentsPaletteGroupActions: 'Действия',
  componentsPaletteDeploy: (projectName: string): string => `Деплой ${projectName}`,

  /* ── commit-card.tsx ────────────────────────────────────────────── */
  componentsCommitCurrent: 'Текущий',
  componentsCommitRollback: 'Откатить',
  componentsCommitDeploy: 'Задеплоить',

  /* ── confirm-dialog.tsx ─────────────────────────────────────────── */
  componentsConfirmTypePlaceholder: (confirmText: string): string =>
    `Введите "${confirmText}" для подтверждения`,
  componentsConfirmRunning: 'Выполняется…',
  componentsConfirmSubmit: 'Подтвердить',

  /* ── database-card.tsx ──────────────────────────────────────────── */
  componentsDbCardTitle: 'База данных',
  componentsDbServerRefusedNoReason: 'Сервер отказал без объяснения',
  componentsDbCreated: 'PostgreSQL создан',
  componentsDbCreateFailed: 'Не удалось создать базу',
  componentsDbDeleted: 'База данных удалена',
  componentsDbDeleteFailed: 'Не удалось удалить базу',
  componentsDbPasswordRotated: 'Пароль базы данных сменён',
  componentsDbRotateFailed: 'Не удалось сменить пароль',
  componentsDbSnapshotCheckFailed: 'Не удалось проверить снимок',
  componentsDbRestored: 'База восстановлена из бэкапа',
  componentsDbRestoreFailed: 'Не удалось восстановить базу',
  componentsDbRevealFailed: 'Не удалось показать значение',
  componentsDbLoadError:
    'Не удалось узнать, есть ли у проекта база данных. Кнопку создания не показываем: если база уже есть, повторное создание всё равно будет отклонено.',
  /** Хвост фразы — имя переменной `DATABASE_URL` остаётся в разметке `<code>`. */
  componentsDbEmptyLead:
    'У проекта нет базы данных. PostgreSQL будет создан на сервере проекта, а строка подключения — добавлена в окружение как ',
  componentsDbCreateButton: 'Создать PostgreSQL',
  componentsDbCopyCommand: 'Скопировать команду',
  componentsDbCheckOnServer: 'Проверить на сервере',
  componentsDbEngineLabel: 'Движок',
  componentsDbNameLabel: 'База и роль',
  componentsDbSlugLabel: 'Имя при создании',
  componentsDbBackupPickupNote:
    'Ночной бэкап подхватит базу после следующего провижининга бэкап-агента — «Бэкапы» → «Провижининг» на странице сервера.',
  componentsDbHide: 'Скрыть',
  componentsDbCopy: 'Скопировать',
  componentsDbDownloadDump: 'Скачать дамп',
  componentsDbRotatePassword: 'Сменить пароль',
  componentsDbRestoreFromBackup: 'Восстановить из бэкапа',
  componentsDbRestoreTitle: 'Восстановить базу из бэкапа?',
  // Три куска одной фразы: между ними в разметке стоят `<code>` с именем базы
  // и с командой `pg_restore --clean` — оба не подписи, а имена на сервере.
  componentsDbRestoreDesc1: 'Содержимое базы ',
  componentsDbRestoreDesc2: ' будет заменено данными из выбранного снимка (',
  componentsDbRestoreDesc3:
    '). Текущие данные пропадут — если они ещё нужны, сначала скачайте дамп. После восстановления сайт надо перезапустить: открытые соединения приложения указывают на прежнее содержимое.',
  componentsDbSnapshotsLoadFailed: (message: string): string =>
    `Не удалось получить список снимков: ${message}`,
  componentsDbSnapshotLabel: 'Снимок',
  componentsDbSnapshotPlaceholder: '— выберите снимок —',
  componentsDbSnapshotPredeploy: ' · перед деплоем',
  componentsDbCheckSnapshot: 'Проверить снимок',
  componentsDbDumpFound: (dbName: string, size: string): string =>
    `В снимке есть дамп ${dbName} — ${size}.`,
  componentsDbDumpMissing: (dbName: string): string =>
    `В этом снимке нет дампа ${dbName}: скорее всего он снят раньше, чем база была создана. Выберите снимок посвежее.`,
  componentsDbPanelPasswordPlaceholder: 'Ваш пароль от панели',
  componentsDbRestoreSubmit: 'Восстановить',
  componentsDbRotateTitle: 'Сменить пароль базы данных?',
  componentsDbRotateDesc1: 'Роль ',
  componentsDbRotateDesc2: ' получит новый пароль, а переменная ',
  componentsDbRotateDesc3:
    ' — новую строку подключения. Работающий процесс сайта продолжит пользоваться уже открытым соединением и увидит новый пароль только со следующим деплоем. Если строку подключения куда-то копировали (локальный ',
  componentsDbRotateDesc4: ', GUI-клиент) — её придётся обновить руками.',
  componentsDbDeleteTitle: 'Удалить базу данных?',
  componentsDbDeleteDesc1: 'База ',
  componentsDbDeleteDesc2:
    ' и её роль будут удалены с сервера вместе со всеми данными — восстановить их сможет только бэкап. Переменная ',
  componentsDbDeleteDesc3: ' будет убрана из окружения проекта.',

  /* ── deploy-log.tsx ─────────────────────────────────────────────── */
  componentsDeployLogWaiting: 'Ожидание логов...',
  /** Подпись живого потока внутри терминала — там же, где `journalctl`. */
  componentsDeployLogStreaming: 'streaming…',
  componentsDeployLogToBottom: 'К концу',

  /* ── deploy-progress.tsx ────────────────────────────────────────── */
  /**
   * Названия этапов — отраслевые термины CI, а не перевод: разработчик читает
   * `Build`/`Install`/`Health` как родные, а «Выкладка»/«Зависимости» только
   * добавляют трения. Владелец 2026-08-22: «не старайся прям всё перевести на
   * оригинальный русский, больше технологичных сленговых слов».
   *
   * Это ПОДПИСИ, а не имена: разбор логов идёт по именам шагов
   * (`ui/src/lib/deploy-steps.ts` вычитает их из строки `Timings:`) и по
   * подписям пайплайна (`ui/src/lib/deploy-log-sources.ts`), и ни одно из
   * того, ни другое сюда не заходит. Набор ШИРЕ полосы: `env`, `sync` и
   * `migrate` подпись имеют, хотя в полосе появляются не всегда.
   */
  componentsStepFetch: 'Fetch',
  componentsStepCheckout: 'Checkout',
  componentsStepInstall: 'Install',
  componentsStepBuild: 'Build',
  componentsStepSync: 'Sync',
  componentsStepEnv: 'Env',
  componentsStepMigrate: 'Migrate',
  componentsStepRestart: 'Restart',
  componentsStepHealthcheck: 'Health',

  /* ── env-editor-card.tsx ────────────────────────────────────────── */
  componentsEnvTitle: 'Переменные окружения',
  componentsEnvHintDefault: 'Изменения применяются при следующем деплое.',
  componentsEnvRevealFailed: 'Не удалось расшифровать значение',
  componentsEnvExportRevealFailed: 'Не удалось расшифровать часть переменных — экспорт отменён',
  componentsEnvSaved: 'Сохранено',
  componentsEnvSaveFailed: 'Ошибка сохранения',
  componentsEnvKeyEmpty: 'Ключ не может быть пустым',
  componentsEnvKeyInvalid: (key: string): string =>
    `Недопустимый ключ: "${key}". Используйте A-Z, 0-9, _ (начало с буквы или _)`,
  componentsEnvDuplicateKeyToast: (key: string): string => `Дублирующийся ключ: "${key}"`,
  componentsEnvNoVars: 'Нет переменных — добавьте первую',
  /**
   * Счёт переменных в подзаголовке карточки. Ветка склонения сохранена
   * ровно такой, какой была в разметке: это перенос, а не починка (число 21
   * она называет «переменных»). Правится отдельно и осознанно.
   */
  componentsEnvCount: (n: number): string =>
    `${n} ${n === 1 ? 'переменная' : n < 5 ? 'переменные' : 'переменных'}`,
  componentsEnvUnsaved: 'Несохранённые изменения',
  componentsEnvSaveButton: 'Сохранить изменения',
  componentsSharedEnvTitle: 'Унаследовано из проекта',
  componentsSharedEnvDescription:
    'Заданы на уровне проекта и достаются всем сервисам. Свои переменные сервиса перекрывают их по ключу.',
  componentsSharedEnvEmpty: 'Общих переменных нет.',
  componentsEnvOverriddenBadge: 'переопределена',
  componentsEnvBuildExposedBadge: 'доступна при сборке',
  componentsEnvOverrideAction: 'Переопределить для этого сервиса',

  /* ── env-preview-dialog.tsx ─────────────────────────────────────── */
  componentsEnvPreviewTitle: (serviceName: string): string => `Итоговое окружение — ${serviceName}`,
  /**
   * Имя файла-контракта и имя платформенной переменной — аргументы: в готовой
   * строке словаря им не место (шапка `index.ts`, замок `__tests__/i18n.test.ts`
   * ловит `FD_*` прямо в значениях).
   */
  componentsEnvPreviewDescription: (configFile: string, sharedDirVar: string): string =>
    `Что реально увидит процесс сервиса: общие переменные проекта, перекрытые своими, плюс run.env из ${configFile} для недостающих ключей и самый нижний слой — то, что подставляет сама платформа (${sharedDirVar}, порты соседних сервисов). Кроме того, systemd добавляет PORT, NODE_ENV/PYTHONUNBUFFERED и PATH — здесь они не показаны.`,
  componentsEnvColKey: 'Ключ',
  componentsEnvColValue: 'Значение',
  componentsEnvColSource: 'Источник',
  componentsEnvPreviewEmpty: 'Переменных нет.',
  componentsEnvPreviewNoConfigFile: (configFile: string): string =>
    `В репозитории нет ${configFile} — показаны только панельные переменные.`,
  componentsEnvPreviewUnreadableConfigFile: (configFile: string): string =>
    `${configFile} недоступен — показаны только панельные переменные.`,

  /* ── env-var-editor.tsx ─────────────────────────────────────────── */
  componentsEnvImportEmpty: 'Не удалось прочитать .env — не найдено ни одной переменной',
  componentsEnvImportAdded: (n: number): string => `добавлено: ${n}`,
  componentsEnvImportUpdated: (n: number): string => `обновлено: ${n}`,
  componentsEnvImportSummary: (parts: string): string => `Импорт .env — ${parts}`,
  componentsEnvImportNoChanges: 'Импорт .env: без изменений',
  componentsEnvImportPlatformWarning:
    'Импортированный .env содержит переменные, которыми управляет платформа. Оставите — они победят платформенные значения.',
  componentsEnvDropPlatformKeys: 'Убрать эти ключи',
  componentsEnvValuePlaceholder: 'Value',
  componentsEnvDecrypting: 'Расшифровка…',
  componentsEnvDeleteVar: 'Удалить переменную',
  componentsEnvDuplicateKey: 'Дублирующийся ключ',
  componentsEnvBuildExposedRow: 'доступна при сборке · попадёт в клиентский бандл',
  componentsEnvBuildExposeHint:
    'Значение попадёт в окружение сборки. Оно видно в списке процессов на сервере (ps) и доступно скриптам зависимостей — не включайте для настоящих секретов. Переменные с публичными префиксами (PUBLIC_, VITE_, …) попадают в сборку автоматически',
  componentsEnvBuildExposeLabel: 'в сборку',
  componentsEnvOriginPlatform: 'значение записала платформа',
  componentsEnvOverridesShared: 'переопределяет общую',
  componentsEnvOverriddenIn: (services: string): string => `переопределена в: ${services}`,
  componentsEnvImport: 'Импортировать .env',
  componentsEnvExportDecrypting: 'Расшифровка секретов…',
  componentsEnvExportWarning: 'Файл будет содержать реальные значения секретов в открытом виде',
  componentsEnvExport: 'Экспортировать .env',
  componentsEnvDropHint: 'Файл .env можно и перетащить сюда мышью.',

  /* ── github-token-banner.tsx ────────────────────────────────────── */
  componentsGithubBannerBroken: ' — деплой и загрузка коммитов не работают.',
  componentsGithubBannerUpdate: 'Обновить →',

  /* ── help-note.tsx ──────────────────────────────────────────────── */
  componentsHelpNoteTitle: 'Как это работает',

  /* ── log-viewer.tsx ─────────────────────────────────────────────── */
  componentsLogsRange1h: 'Последний час',
  componentsLogsRange6h: 'Последние 6 ч',
  componentsLogsRange24h: 'Последние 24 ч',
  componentsLogsRange7d: 'Последние 7 дней',
  componentsLogsTitle: 'Логи сервиса',
  componentsLogsFilterPlaceholder: 'Фильтр…',
  componentsLogsClear: 'Очистить',
  componentsLogsLoadError: 'Ошибка загрузки логов',
  componentsLogsLoading: 'Загрузка логов…',
  componentsLogsEmpty: 'Логов пока нет',
  componentsLogsEmptyHint: 'Логи появятся после запуска проекта',
  componentsLogsLineCount: (shown: number): string => `${shown} строк`,
  componentsLogsFilteredOf: (total: number): string => ` (из ${total})`,
  componentsLogsRefreshNote: 'Обновление каждые 5 сек',

  /* ── production-preview.tsx ─────────────────────────────────────── */
  componentsPreviewNoDomain: 'Домен не настроен',
  /**
   * Подписи превью (§3.12). Возраст кадра называется ВСЕГДА, когда кадр есть:
   * картинка сайта без даты — это утверждение о настоящем, а снята она может
   * быть месяц назад.
   */
  componentsPreviewCapturedAt: (age: string): string => `Кадр снят ${age}`,
  /** Кадр старше последнего удачного деплоя — показан прошлый вид сайта. */
  componentsPreviewStale: 'Снят до последнего деплоя',
  /** Съёмка провалилась ПОЗЖЕ кадра: то, что видно, — старое. */
  componentsPreviewFailed: 'Съёмка не удалась',
  componentsPreviewFailureReason: (reason: string): string => `Съёмка не удалась: ${reason}`,
  /** Кадра ещё нет — первая съёмка. */
  componentsPreviewCapture: 'Снять превью',
  /** Кадр есть — пересъёмка. */
  componentsPreviewRecapture: 'Обновить превью',
  componentsPreviewCapturing: 'Снимаем страницу…',
  componentsPreviewCaptureError: 'Не удалось снять превью',
  componentsPreviewFrameAlt: 'Кадр главной страницы сайта',

  /* ── project-addresses.tsx ──────────────────────────────────────── */
  componentsAddressSslActive: 'SSL выпущен',
  componentsAddressSslPending: 'SSL выпускается',
  componentsAddressSslError: 'Ошибка SSL',
  componentsAddressOpen: (url: string): string => `Открыть ${url}`,
  componentsAddressNone: 'Адреса нет —',
  componentsAddressSetupDomainLink: 'настроить домен →',
  componentsAddressSetupDomain: 'Настроить домен →',
  componentsAddressPlatformLabel: 'платформа',
  componentsAddressDnsMismatch: 'DNS не указывает сюда',

  /* ── project-layout.tsx ─────────────────────────────────────────── */
  componentsProjectTabOverview: 'Обзор',
  componentsProjectTabDeploys: 'Деплои',
  componentsProjectTabEnv: 'Env',
  componentsProjectTabLogs: 'Логи',
  componentsProjectTabDomain: 'Домен',
  componentsProjectTabSettings: 'Настройки',

  /* ── server-layout.tsx ───────────────────────────────────────────── */
  componentsServerTabOverview: 'Обзор',
  componentsServerTabDomains: 'Домены',
  componentsServerTabSettings: 'Настройки',
  componentsServerFallbackName: 'Сервер',
  componentsServerBackToList: 'Все серверы',
  // Финальное ревью: `GET /api/servers/:id` мог упасть, а useServerContext()
  // отдавал только isLoading — TanStack v5 после ошибки ставит isLoading в
  // false, и скелетон вешался навсегда. Тот же вид ошибки, что у projectError
  // в project-overview.tsx.
  componentsServerLoadFailed: 'Не удалось загрузить сервер',

  /* ── settings-layout.tsx: шапка настроек и её вкладки ─────────── */
  // Подписи вкладок СОВПАДАЮТ с `componentsNav*` того же раздела — это те же
  // разделы, просто теперь они вкладки, а не пункты сайдбара. Отдельные ключи
  // нужны, потому что ⌘K-палитра сверяется со вкладками (ловушка 4 спеки).
  componentsSettingsTitle: 'Настройки',
  componentsSettingsSubtitle: 'Платформа, безопасность, бэкапы и сведения о системе',
  componentsSettingsTabPlatform: 'Платформа',
  componentsSettingsTabSecurity: 'Безопасность',
  componentsSettingsTabBackups: 'Бэкапы',
  componentsSettingsTabAbout: 'О программе',

  componentsProjectFallbackName: 'Проект',
  componentsProjectDeployStarted: 'Деплой запущен',
  componentsProjectDeployFailed: 'Не удалось запустить деплой',
  componentsProjectDeployRebuildTitle:
    'Последний коммит уже задеплоен — спросим, пересобирать ли его заново',
  componentsProjectDeployTitle: 'Собрать и выкатить последний коммит отслеживаемой ветки',
  componentsProjectDeployLatest: 'Задеплоить последний',

  /* ── project-row.tsx ────────────────────────────────────────────── */
  componentsProjectRowDeployAria: (projectName: string): string => `Задеплоить ${projectName}`,

  /* ── scan-report.tsx ────────────────────────────────────────────── */
  /** Значение профиля (`owner`/`guest`) — данные ответа, а не подпись. */
  componentsScanProfileToast: (profile: string): string => `Профиль сервера: ${profile}`,
  componentsScanActionFailed: 'Не удалось выполнить действие на сервере',
  componentsScanOwnerBlocked:
    'На сервере чужой прод — взять его под управление (owner) нельзя. Guest-режим выведен из эксплуатации, такой сервер не подключаем.',
  componentsScanOwnerOk: 'Сервер можно взять под полное управление (owner)',
  componentsScanProfileLabel: 'Профиль:',
  componentsScanProfileBlockedTitle: 'Заблокировано: на сервере чужой прод',
  componentsScanOsLabel: 'ОС',
  componentsScanWebServerLabel: 'Веб-сервер',
  componentsScanWebServerNone: 'нет (80/443 свободны)',
  componentsScanWebServerBusy: ' · держит 80/443',
  componentsScanControlPanelLabel: 'Панель управления',
  componentsScanFirewallLabel: 'Файрвол',
  componentsScanFirewallNone: 'не обнаружен',
  // Не «нет», а «не смогли посмотреть»: обе прямые пробы требуют root.
  componentsScanFirewallUnknown: 'не удалось проверить без root',
  componentsScanFirewallActive: ' (активен)',
  componentsScanToolsLabel: 'Инструменты',
  componentsScanForeignUsers: 'Чужих пользователей с сайтами',
  componentsScanNote:
    'Скан только читает состояние сервера — ничего не устанавливает и не меняет. В guest-режиме панель не трогает веб-сервер и файрвол, а лишь кладёт собранные файлы сайта.',

  /* ── search-combobox.tsx ────────────────────────────────────────── */
  componentsComboboxPlaceholder: 'Выберите значение',
  componentsComboboxSearchPlaceholder: 'Поиск…',
  componentsComboboxManualHeading: 'Ввести вручную',
  componentsComboboxTruncated: (shown: number, hidden: number): string =>
    `Показаны первые ${shown} — уточните запрос, ещё ${hidden}`,

  /* ── service-card.tsx + lib/constants.ts ────────────────────────── */
  // Подписи рантайма и роли сервиса: короткие отраслевые термины, из тех же
  // соображений, что и названия шагов выше. Разметка берёт их картой из
  // `ui/src/lib/constants.ts` — ключ карты (`node`/`web`) остаётся значением
  // API, подпись едет отсюда.
  componentsRuntimeNode: 'Node',
  componentsRuntimePython: 'Python',
  componentsRuntimeStatic: 'Static',
  componentsRoleWeb: 'Web',
  componentsRoleWorker: 'Worker',

  /* ── service-env-set.tsx ────────────────────────────────────────── */
  componentsEnvPreviewButton: 'Итоговое окружение',
  componentsServiceEnvTitle: 'Переменные сервиса',
  componentsServiceEnvDescription: (serviceName: string): string =>
    `Свои — только для «${serviceName}». При совпадении ключа перекрывают общие.`,

  /* ── service-log-card.tsx ───────────────────────────────────────── */
  componentsServiceLogExpandAria: (title: string): string => `${title}: развернуть на весь экран`,

  /* ── service-order-list.tsx ─────────────────────────────────────── */
  componentsServiceOrderSaved: 'Порядок сервисов сохранён',
  componentsServiceOrderFailed: 'Не удалось изменить порядок',
  componentsServiceOrderHandleAria: (serviceName: string): string =>
    `Переставить сервис ${serviceName} (стрелки вверх и вниз)`,
  componentsServiceOrderHandleTitle: 'Перетащите или используйте стрелки',
  componentsServiceOrderSave: 'Сохранить порядок',
  componentsServiceOrderCancel: 'Отменить',

  /* ── sidebar-project-item.tsx ───────────────────────────────────── */
  /** Значение статуса — данные ответа (`active`/`failed`/…), не подпись. */
  componentsSidebarStatusAria: (status: string): string => `Статус: ${status}`,

  /* ── sidebar.tsx ────────────────────────────────────────────────── */
  componentsSidebarLogoutFailed: 'Не удалось выйти на сервере — всё равно завершаю сессию локально',
  componentsThemeDark: 'Тёмная',
  componentsThemeLight: 'Светлая',
  componentsThemeSystem: 'Системная',
  componentsSidebarCloseMenu: 'Закрыть меню',
  componentsSidebarExpand: 'Развернуть панель',
  componentsSidebarCollapse: 'Свернуть панель',
  componentsSidebarSearch: 'Поиск',
  componentsSidebarSearchTooltip: 'Поиск ⌘K',
  componentsSidebarGroupPlatform: 'Платформа',
  componentsSidebarGroupProjects: 'Проекты',
  // не используется с 2026-09-06, оставлен до ревизии словаря
  componentsSidebarGroupSettings: 'Настройки',
  componentsSidebarNoProjects: 'Нет проектов',
  componentsSidebarThemeAria: (themeLabel: string): string =>
    `Тема: ${themeLabel}. Нажмите, чтобы сменить`,
  componentsSidebarThemeTooltip: (themeLabel: string): string => `Тема: ${themeLabel} — сменить`,
  componentsSidebarThemeTitle: (themeLabel: string): string => `Тема: ${themeLabel}`,
  componentsSidebarLogout: 'Выйти',
  /**
   * Подпись версии в подвале сайдбара. Строка кликабельна и ведёт на
   * «О программе», поэтому у неё есть и title — в свёрнутом сайдбаре
   * номер не помещается и остаётся только он.
   */
  componentsSidebarVersionTitle: (version: string): string =>
    `Версия ${version} — открыть «О программе»`,
  componentsSidebarVersionDev: 'dev',
  /**
   * Тот же подвал, когда вышел новый релиз: рядом с номером загорается точка,
   * а title меняется на адрес, по которому обновляются, — карточка живёт на
   * «Платформе», а не на «О программе».
   */
  componentsSidebarUpdateAvailable: (version: string): string =>
    `Доступна ${version} — Настройки → Платформа`,

  /* ── status-badge.tsx ───────────────────────────────────────────── */
  // Пять смысловых состояний (§1.5 дизайн-спеки) на двенадцать строковых
  // статусов проекта/деплоя/сервиса. Ключ карты — значение API, подпись — тут.
  componentsStatusActive: 'Активен',
  componentsStatusSuccess: 'Готово',
  componentsStatusDeploying: 'Деплой',
  componentsStatusBuilding: 'Сборка',
  componentsStatusQueued: 'В очереди',
  componentsStatusError: 'Ошибка',
  componentsStatusFailed: 'Ошибка',
  componentsStatusWarning: 'Внимание',
  componentsStatusCreated: 'Создан',
  componentsStatusStopped: 'Остановлен',
  componentsStatusIdle: 'Простой',
  componentsStatusCancelled: 'Отменён',

  /* ── traffic-card.tsx ───────────────────────────────────────────── */
  componentsTrafficTitle: (days: number): string => `Трафик, ${days} дней`,
  componentsTrafficEmpty: 'Метрики трафика появятся на следующий день после первых визитов',
  componentsTrafficRequests: 'Запросы',
  componentsTrafficBytes: 'Трафик',
  componentsTrafficErrors: 'Ошибки 4xx/5xx',
  componentsTrafficTopPaths: 'Топ страниц',
  componentsTrafficNote: 'Приблизительно, по хвосту access-логов — не точный подсчёт',
} as const;
