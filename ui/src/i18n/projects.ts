/**
 * Экраны проекта: обзор, деплои, домен, env, логи, настройки, сервис, консоль деплоя.
 *
 * Правила и языковой стиль — в шапке `ui/src/i18n/index.ts`. Ключи этой зоны
 * начинаются с её имени: словарь склеивается ПЛОСКО, и одинаковый ключ в двух
 * модулях молча перекрыл бы соседа.
 *
 * **Где проходит граница «подпись / значение».** Восемь страниц этой зоны —
 * самые «инженерные» в панели: они постоянно показывают рядом с русской речью
 * куски того, что человек потом наберёт руками или найдёт на диске. Правило,
 * по которому шло извлечение:
 *
 * - в словарь едет ПРОЗА и подписи, включая `aria-label`, `title` и
 *   placeholder-фразы («Пусто — корень репозитория», «Куда вести»);
 * - в разметке ОСТАЮТСЯ образцы значений: команды (`npm run build`,
 *   `npm start`), имена каталогов (`dist`), размеры и доли (`512M`, `50%`,
 *   `65536`), примеры адресов (`example.com`, `api.example.com`,
 *   `client@example.com`, `github_pat_…`), имя ветки `main`, путь `/`.
 *   Перевести их значит подсказать человеку неверную команду;
 * - содержимое `<code>` — тоже значение и остаётся на месте
 *   (`/var/log/caddy/`, `apps/frontend`, `Contents: Read and write`,
 *   `fdb_<slug>`, имя ветки проекта). В словаре лежит проза ВОКРУГ него,
 *   разрезанная на куски по границам вставки.
 *
 * Отдельно про **подписи шагов деплоя** (`Installing dependencies`,
 * `Building release`): их здесь нет и быть не должно. `ui/src/lib/
 * deploy-log-sources.ts` разбирает по ним УЖЕ СОХРАНЁННЫЕ логи на «сборку» и
 * «платформу» — это данные, а не подписи интерфейса (карта
 * `docs/map/pipeline.md`, строка про порядок и состав шагов).
 */
export const projects = {
  /* ── общее для нескольких экранов зоны ───────────────────────── */
  projectsLoadError: 'Ошибка загрузки проекта',
  projectsSaving: 'Сохранение…',
  projectsSaveLimits: 'Сохранить лимиты',
  projectsBuildConfigTitle: 'Конфигурация сборки',
  projectsResourceLimitsTitle: 'Ресурсные лимиты',
  projectsDangerZone: 'Опасная зона',
  projectsImmutableAfterCreate: 'Нельзя изменить после создания.',
  projectsOpenSite: 'Открыть сайт',
  projectsRebuild: 'Пересобрать',
  projectsOpenSettings: 'Открыть настройки',
  projectsAutoDeployLabel: 'Автодеплой по git push',
  projectsNoDeploysYet: 'Деплоев пока нет',

  /* ── подписи полей сборки (настройки проекта и настройки сервиса) ── */
  projectsFieldBranch: 'Branch',
  projectsFieldBuildCommand: 'Build command',
  projectsFieldStartCommand: 'Start command',
  projectsFieldOutputDir: 'Output directory',
  projectsFieldRootDir: 'Root directory',
  projectsFieldRootDirPlaceholder: 'Пусто — корень репозитория',
  projectsFieldPort: 'Port',
  projectsFieldFramework: 'Framework',
  projectsFieldRepository: 'Repository',
  projectsFieldHealthcheckPath: 'Healthcheck path',
  projectsFieldMemMax: 'Память (MemoryMax)',
  projectsFieldCpuQuota: 'CPU (CPUQuota)',
  projectsFieldLimitNofile: 'Open files (LimitNOFILE)',

  /* ── обзор проекта (project-overview.tsx) ────────────────────── */
  projectsOverviewDeployStarted: 'Деплой запущен',
  projectsOverviewDeployFailed: 'Не удалось запустить деплой',
  projectsOverviewRollbackStarted: 'Откат запущен',
  projectsOverviewRollbackFailed: 'Не удалось выполнить откат',
  projectsOverviewRollbackTitle: 'Откат деплоя',
  projectsOverviewRollbackConfirm: 'Откатить',
  projectsOverviewAutoDeployOn: 'Автодеплой включён',
  projectsOverviewAutoDeployOff: 'Автодеплой выключен',
  projectsOverviewAutoDeployFailed: 'Не удалось изменить автодеплой',
  projectsOverviewUnixUserHint: 'Сайт работает под своим unix-пользователем',
  projectsOverviewFieldDeploy: 'Деплой',
  projectsOverviewFieldDomains: 'Домены',
  projectsOverviewFieldStatus: 'Статус',
  projectsOverviewFieldSource: 'Source',
  projectsOverviewFieldAutoDeploy: 'Автодеплой',
  projectsOverviewAutoDeploySwitch: 'По git push',
  projectsOverviewNoDomain: 'Домен не настроен',
  projectsOverviewDeployButton: 'Деплой',
  projectsOverviewMoreActions: 'Ещё действия',
  projectsOverviewCopyAddress: 'Скопировать адрес',
  projectsOverviewServicesTitle: 'Сервисы',
  projectsOverviewAddService: 'Добавить',
  projectsOverviewNoServices: 'Сервисов пока нет',
  projectsOverviewNoServicesHint: 'Добавьте первый кнопкой выше',
  projectsOverviewRecentDeploys: 'Последние деплои',
  projectsOverviewNoDeploysHint: 'Запустите первый деплой — он появится здесь',
  projectsOverviewDomainsTitle: 'Домены и HTTPS',
  projectsOverviewManageDomains: 'Управлять доменами →',
  projectsOverviewCommitsTitle: 'Последние коммиты',
  projectsOverviewCommitsError: 'Не удалось загрузить коммиты',
  projectsOverviewNoCommits: 'Коммитов не найдено',
  projectsOverviewNoCommitsHint:
    'Проверьте, что GitHub Personal Access Token настроен и репозиторий доступен',

  /* ── список деплоев (project-deploys.tsx) ────────────────────── */
  // Триггер деплоя — техническое имя источника (та же четвёрка, что в
  // `deployments.triggered_by`), поэтому подпись остаётся английской.
  projectsDeploysTriggerManual: 'Manual',
  projectsDeploysTriggerWebhook: 'Webhook',
  projectsDeploysTriggerRollback: 'Rollback',
  projectsDeploysTriggerCli: 'CLI',
  projectsDeploysColDate: 'Дата',
  projectsDeploysColSha: 'SHA',
  projectsDeploysColCommit: 'Коммит',
  projectsDeploysColStatus: 'Статус',
  projectsDeploysColDuration: 'Время',
  projectsDeploysColTrigger: 'Триггер',
  projectsDeploysEmptyHint: 'Запустите первый деплой, чтобы он появился здесь',
  projectsDeploysPrev: 'Назад',
  projectsDeploysNext: 'Вперёд',

  /* ── переменные окружения (project-env.tsx) ──────────────────── */
  projectsEnvStaleTitle: 'Изменения переменных ещё не применены',
  projectsEnvStaleRebuild:
    'Env изменён после последнего успешного деплоя — нажмите «Пересобрать», чтобы применить.',
  projectsEnvStaleNeverDeployed:
    'Env изменён, но проект ещё ни разу не задеплоен — задеплойте проект, чтобы применить изменения.',
  projectsEnvRebuildHint: 'Полная сборка без пропуска — применяет изменённые переменные окружения',
  projectsEnvSharedNote:
    'Эти переменные получают все сервисы проекта. Переменные сервиса (вкладка сервиса → Env) переопределяют их по ключу.',
  projectsEnvSharedHint:
    'Одинаковое для всех сервисов — сюда; токены и порты конкретного сервиса — во вкладку сервиса.',
  projectsEnvSharedTab: 'Общие',

  /* ── логи проекта (project-logs.tsx) ─────────────────────────── */
  projectsLogsTabBuild: 'Сборка',
  projectsLogsTabApp: 'Приложение',
  projectsLogsTabAccess: 'Доступ',
  projectsLogsTabPlatform: 'Платформа',
  projectsLogsNoDeploys: 'Деплоев ещё не было',
  projectsLogsNoDeploysHint:
    'Эти две вкладки читают лог деплоя: сборку и то, что делала сама панель. Появятся после первого запуска.',
  projectsLogsNoLines: 'В этом деплое таких строк нет',
  projectsLogsBuildEmpty:
    'Ни install, ни build не печатали ничего — обычно так выглядит деплой без зависимостей и без команды сборки.',
  projectsLogsPlatformEmpty:
    'У этого деплоя не сохранилось собственных строк панели — так бывает у записей, сделанных очень старой версией.',
  projectsLogsAppFromDeploy:
    'Из последнего разобранного деплоя — процесс написал это перед тем, как не пройти health-check',
  projectsLogsStaticNoProcess: 'У статического сайта нет процесса',
  projectsLogsStaticNoProcessHint:
    'Файлы отдаёт Caddy — журнала сервиса не существует. Как собирался и выкладывался сайт, видно на вкладках «Сборка» и «Платформа».',
  // Проза вокруг пути `/var/log/caddy/`: сам путь остаётся в разметке.
  projectsLogsAccessNotePrefix:
    'Панель не хранит сырые строки доступа: Caddy пишет их на сервере в',
  projectsLogsAccessNoteSuffix:
    ', а платформа раз в сутки читает хвост этих файлов и складывает суточный агрегат. Поэтому здесь — счётчики и топ страниц, а не лента запросов; за конкретным запросом придётся идти на сервер.',

  /* ── домены проекта (project-domain.tsx) ─────────────────────── */
  projectsDomainCopy: 'Скопировать',
  projectsDomainRecordType: 'Тип',
  projectsDomainRecordName: 'Имя',
  projectsDomainRecordValue: 'Значение',
  projectsDomainRecordOptional: ' · необязательна',
  projectsDomainCheckDns: 'DNS',
  projectsDomainCheckCertificate: 'Сертификат',
  projectsDomainCheckHttps: 'Сайт по HTTPS',
  projectsDomainReadyNote:
    'Готово — это когда зелёные все три. Записи расходятся по резолверам до нескольких часов, сертификат выпускается сам в течение минуты после этого.',
  projectsDomainPermanentWarning:
    'Постоянный редирект браузеры запоминают и дальше ходят по нему, не спрашивая сервер. Если адрес потом понадобится вернуть, посетителей с уже запомненным путём вернуть будет нечем.',
  projectsDomainRoleTitle: 'Что делает этот домен',
  projectsDomainServes: 'Отдаёт сайт',
  projectsDomainPrimaryBadge: 'основной',
  projectsDomainVerify: 'Проверить',
  projectsDomainSetup: 'Настройка',
  projectsDomainNotMeasured:
    'Состояние не измерялось — нажмите «Проверить», чтобы увидеть DNS, сертификат и ответ сайта.',
  projectsDomainRegistrarRecords: 'Записи у регистратора',
  projectsDomainDetach: 'Отвязать домен',
  projectsDomainWwwAttachButton: 'Привязать отдельным доменом',
  // Проза вокруг `<code>www</code>` в блоке про автоматический разворот www.
  projectsDomainWwwAutoSuffix: ' — больше делать ничего не надо.',
  projectsDomainAddTitle: 'Добавить домен',
  projectsDomainAddDescription:
    'Домен добавится к адресу платформы, а не вместо него — сайт останется доступен, даже если с новым доменом что-то не так.',
  projectsDomainFieldDomain: 'Домен',
  projectsDomainInvalidFormat: 'Неверный формат домена',
  projectsDomainTypo: 'Похоже на опечатку: ждём example.com',
  projectsDomainAlreadyAttached: 'Этот домен уже привязан',
  projectsDomainModeLegend: 'Что он будет делать',
  projectsDomainModeServe: 'Отдаёт сайт проекта',
  projectsDomainModeServeHint:
    'обычный случай: домен показывает то же, что и остальные адреса проекта',
  projectsDomainModeRedirect: 'Ведёт на другой адрес проекта',
  projectsDomainModeRedirectHint: 'старое имя, которое надо сохранить работающим',
  projectsDomainRedirectTargetPlaceholder: 'Куда вести',
  projectsDomainAdded: 'Домен добавлен — теперь заведите записи в DNS',
  projectsDomainAddFailed: 'Не удалось добавить домен',
  projectsDomainWwwFailed: 'Не удалось привязать www',
  projectsDomainRemoved: 'Домен отвязан',
  projectsDomainRemoveFailed: 'Не удалось отвязать домен',
  projectsDomainRemoveTitle: 'Отвязать домен?',
  projectsDomainRemoveConfirm: 'Отвязать',
  projectsDomainRedirectSaved: 'Редирект настроен',
  projectsDomainRedirectCleared: 'Домен снова отдаёт сайт',
  projectsDomainRedirectFailed: 'Не удалось изменить редирект',
  projectsDomainVerifyFailed: 'Ошибка проверки',
  projectsDomainPlatformTitle: 'Адрес платформы',
  projectsDomainPlatformDescription:
    'Выдаётся автоматически по имени проекта и работает всегда. Изменить его нельзя — переименуй проект, если нужен другой.',
  projectsDomainWildcardMissing: 'Этот адрес пока не открывается — нет wildcard-записи в DNS.',
  // Проза вокруг `<code>*</code>` и `<code>{serverIp}</code>`.
  projectsDomainWildcardHintPrefix: 'Добавь у регистратора A-запись',
  projectsDomainWildcardHintSuffix: '. Одной записи хватит на все проекты платформы.',
  projectsDomainServiceAddresses: 'Остальные сервисы проекта отвечают каждый на своём адресе:',
  projectsDomainServiceOwnDomain: 'свой домен сервиса',
  projectsDomainPlatformMissing:
    'Домен платформы не задан — адрес выдать не из чего. Укажи его в настройках платформы.',
  projectsDomainCustomTitle: 'Свои домены',
  projectsDomainCustomDescription:
    'Работают вместе с адресом платформы, а не вместо него — сайт остаётся доступен, даже если со своим доменом что-то не так.',
  projectsDomainCustomEmpty: 'Своих доменов пока нет',
  projectsDomainCustomEmptyHint: 'Сайт открывается по адресу платформы',
  projectsDomainPlatformSpaceNote:
    'Имена под доменом платформы своими доменами не привязываются — это её адресное пространство, адрес проекта в нём выдаётся по имени проекта.',

  /* ── настройки проекта (project-settings.tsx) ────────────────── */
  projectsSettingsSaved: 'Сохранено',
  projectsSettingsSaveFailed: 'Не удалось сохранить',
  projectsSettingsServerRefused: 'Сервер отказал',
  projectsSettingsServerRefusedSilently: 'Сервер отказал без объяснения',
  projectsSettingsLoadError: 'Ошибка загрузки',
  projectsSettingsBuildConfigDescription: 'Параметры сборки и запуска проекта',
  projectsSettingsBranchSearch: 'Поиск по веткам или введите имя',
  projectsSettingsBranchEmpty: 'Ветка не найдена — введите имя вручную',
  projectsSettingsBranchUnavailable: 'Список веток недоступен — введите имя вручную',
  // Стояло английским предложением («Leave empty to use repository root» /
  // «Subdirectory to use as the build root…») — стиль этого не допускает, и
  // соседняя страница того же поля (`service-detail.tsx`) уже говорит
  // по-русски. Проза вокруг `<code>apps/frontend</code>` разрезана.
  projectsSettingsRootDirHintPrefix:
    'Подкаталог, который считается корнем сборки. Нужен монорепозиториям (например',
  projectsSettingsRootDirHintSuffix: ').',
  projectsSettingsPortGuest: '— (guest)',
  projectsSettingsPortStatic: '— (static)',
  projectsSettingsLimitsDescription:
    'Ограничивают память и CPU процесса сайта (systemd). Полезно, когда на одном сервере несколько сайтов — один не задушит соседей. Пусто = без лимита. Применяются при следующем деплое.',
  // Проза вокруг образцов `512M` / `2G` и `50%` / `200%`.
  projectsSettingsMemHintPrefix: 'Напр.',
  projectsSettingsMemHintMiddle: 'или',
  projectsSettingsCpuHintPrefix: 'Доля ядра:',
  projectsSettingsCpuHintHalf: '= пол-ядра,',
  projectsSettingsCpuHintTwo: '= два ядра.',
  projectsSettingsAutoDeployOn: 'Включён — пуш в отслеживаемую ветку ставит деплой автоматически.',
  projectsSettingsAutoDeployOff: 'Выключен — деплой запускается только вручную.',
  projectsSettingsAutoDeployBranch: 'Ветка',
  // Проза вокруг `<code>{project.branch}</code>`.
  projectsSettingsAutoDeployBranchHintPrefix: 'Пусто = ветка проекта (',
  projectsSettingsAutoDeployBranchHintSuffix: ').',
  projectsSettingsWebhookUrl: 'URL вебхука',
  projectsSettingsCopyWebhookUrl: 'Скопировать URL вебхука',
  projectsSettingsSecretShownOnce: 'Секрет показан один раз — сохраните его сейчас:',
  projectsSettingsCopyWebhookSecret: 'Скопировать секрет вебхука',
  projectsSettingsManualWebhookNote:
    'Нужно, только если GitHub App не установлен — а также для GitLab, Gitea и других хостингов: они шлют push сюда сами, по этому URL и секрету.',
  projectsSettingsManualWebhookStep1: '1. GitHub → Settings → Webhooks → Add webhook.',
  projectsSettingsManualWebhookStep2:
    '2. Payload URL — адрес выше, content type — application/json.',
  projectsSettingsManualWebhookStep3: '3. Secret — сгенерированный ниже, событие push.',
  projectsSettingsAutoDeployDirty:
    'Изменения не сохранены — нажмите «Сохранить». Пока автодеплой выключен в базе, вебхук отвечает 401 на каждый push, как на неверную подпись.',
  projectsSettingsRotateSecret: 'Сгенерировать новый секрет',
  projectsSettingsIssueSecret: 'Сгенерировать секрет',
  projectsSettingsRevokeSecret: 'Отозвать секрет',
  projectsSettingsRotateTitle: 'Сгенерировать новый секрет?',
  projectsSettingsRotateDescription:
    'Старый секрет перестанет подходить сразу. Уже настроенный вебхук начнёт получать 401 на каждый push — пока вы не замените секрет в настройках репозитория. Автодеплой всё это время работать не будет.',
  projectsSettingsRotateConfirm: 'Сгенерировать',
  projectsSettingsRevokeTitle: 'Отозвать секрет вебхука?',
  projectsSettingsRevokeDescription:
    'Автодеплой по push перестанет работать: вебхук будет получать 401 на каждую доставку. Текущее значение секрета после отзыва не восстановить — новый придётся выдать заново и вписать в настройки репозитория.',
  projectsSettingsRevokeConfirm: 'Отозвать',
  projectsSettingsSecretIssueFailed: 'Не удалось сгенерировать секрет',
  projectsSettingsSecretRevoked: 'Секрет отозван',
  projectsSettingsSecretRevokeFailed: 'Не удалось отозвать секрет',
  projectsSettingsPortalTitle: 'Доступ клиента (CMS-портал)',
  projectsSettingsPortalGranted:
    'Доступ выдан — клиент может войти на CMS-портал и редактировать сайт.',
  projectsSettingsPortalNotGranted: 'Доступ не выдан — клиент пока не может войти на CMS-портал.',
  projectsSettingsPasswordShownOnce:
    'Пароль показан один раз — сохраните и передайте клиенту сейчас:',
  projectsSettingsPortalLogin: 'Логин',
  projectsSettingsPortalPassword: 'Пароль',
  projectsSettingsCopyClientPassword: 'Скопировать пароль клиента',
  projectsSettingsChangeClientHint: 'Чтобы сменить клиента — сначала «Отозвать доступ».',
  projectsSettingsClientEmail: 'Email клиента',
  projectsSettingsClientPat: 'GitHub токен (fine-grained)',
  // Проза вокруг ссылки «fine-grained PAT» и `<code>Contents: Read and write</code>`.
  projectsSettingsPatHintPrefix: 'Создайте',
  projectsSettingsPatLink: 'fine-grained PAT',
  projectsSettingsPatHintMiddle: 'только на этот репозиторий, права',
  projectsSettingsPatHintSuffix: '.',
  projectsSettingsGrantSubmit: 'Выдать доступ',
  projectsSettingsGrantOpen: 'Выдать доступ клиенту',
  projectsSettingsRevokePortal: 'Отозвать доступ',
  projectsSettingsCmsNotEnabled: 'Сначала включите CMS во вкладке CMS',
  projectsSettingsClientExists: 'Клиент с таким email уже существует',
  projectsSettingsGrantFailed: 'Ошибка выдачи доступа',
  projectsSettingsPortalRevoked: 'Доступ клиента отозван',
  projectsSettingsPortalRevokeFailed: 'Не удалось отозвать доступ',
  projectsSettingsDangerDescription:
    'Удаление проекта удалит systemd-сервис, конфиг Caddy, директории. Это необратимо.',
  projectsSettingsDangerDatabaseNote: ' У проекта есть база данных — её судьбу спросим в диалоге.',
  projectsSettingsDeleteButton: 'Удалить проект',
  projectsSettingsDeleteTitle: 'Удалить проект?',
  projectsSettingsDeleteDescription:
    'Будут удалены systemd-сервис, конфиг Caddy и директории проекта. Это необратимо.',
  // Проза вокруг `<code>{dbName}</code>` в диалоге удаления.
  projectsSettingsDeleteDbPrefix: 'У проекта есть база данных',
  projectsSettingsDeleteDbSwitchAria: 'Удалить базу данных вместе с проектом',
  projectsSettingsDeleteDbSwitchPrefix: 'Удалить базу',
  projectsSettingsDeleteDbSwitchSuffix: 'вместе с проектом',
  projectsSettingsDownloadDump: 'Скачать дамп',
  projectsSettingsDumpRequested:
    'Дамп качается в соседней вкладке — дождитесь файла, прежде чем удалять.',
  projectsSettingsDropRefused:
    'Пока согласие выключено, проект удалить нельзя: включите его или снесите базу на её карточке.',
  projectsSettingsDeletePassword: 'Пароль от панели',
  projectsSettingsDeletePasswordPlaceholder: 'Ваш пароль от панели',
  projectsSettingsDeletePasswordHint:
    'Панель переспрашивает пароль на снос данных, которые не пересоберёт ни один деплой.',
  // Проза вокруг `<code>{project.name}</code>` в подписи поля подтверждения.
  projectsSettingsTypeNamePrefix: 'Наберите',
  projectsSettingsTypeNameSuffix: ', чтобы подтвердить',
  projectsSettingsDeletedWithDb: 'Проект и база удалены',
  projectsSettingsDeleted: 'Проект удалён',
  projectsSettingsDeleteDbFailed: 'Не удалось удалить базу',
  projectsSettingsDeleteFailed: 'Не удалось удалить проект',

  /* ── страница сервиса (service-detail.tsx) ───────────────────── */
  projectsServiceUnitActive: 'Активен',
  projectsServiceUnitReloading: 'Перезагрузка',
  projectsServiceUnitInactive: 'Неактивен',
  projectsServiceUnitDeactivating: 'Останавливается',
  projectsServiceUnitActivating: 'Запускается',
  projectsServiceUnitFailed: 'Ошибка',
  projectsServiceUnitUnknown: 'Неизвестно',
  projectsServiceTabStatus: 'Статус',
  projectsServiceTabLogs: 'Логи',
  projectsServiceTabEnv: 'Env',
  projectsServiceTabSettings: 'Настройки',
  projectsServiceNotFound: 'Сервис не найден',
  projectsServiceCardStatus: 'Статус',
  projectsServiceCardAddresses: 'Адреса',
  projectsServiceCardProcess: 'Процесс',
  projectsServiceCardCommands: 'Команды сборки и запуска',
  projectsServiceCardLimits: 'Лимиты',
  projectsServiceStaticNoPort: 'статика — без порта',
  projectsServiceWorkerNoPort: 'без порта (worker)',
  projectsServicePlatformAddress: 'Платформенный адрес (главный сервис проекта):',
  projectsServiceNoDomain: 'Домен не задан.',
  projectsServiceUnitUnavailable: 'Статус недоступен',
  projectsServiceUnitGuest: 'Недоступно на guest-сервере.',
  projectsServiceCommandsReadonly: 'Только для чтения — изменить можно во вкладке «Настройки».',
  projectsServiceNoLimits: 'Лимиты не заданы.',
  projectsServiceLogsStaticTitle: 'У статических сервисов нет процесса — логи недоступны',
  projectsServiceLogsStaticHint:
    'Файлы отдаёт Caddy напрямую — отдельного юнита для journalctl у этого сервиса нет.',
  projectsServiceSaveFailed: 'Ошибка сохранения',
  projectsServiceDeleted: 'Сервис удалён',
  projectsServiceDeleteFailed: 'Не удалось удалить сервис',
  projectsServiceNofileRange: 'Open files — целое число от 1024 до 1048576',
  projectsServiceDeleteTitle: 'Удалить сервис?',
  projectsServiceBuildConfigDescription: 'Параметры сборки, запуска и адреса этого сервиса',
  projectsServiceFieldDomain: 'Домен сервиса',
  projectsServiceFieldName: 'Имя',
  projectsServiceFieldRuntime: 'Runtime',
  projectsServiceFieldRole: 'Роль',
  projectsServiceConfigDirty: 'Изменения не сохранены — они применятся только после «Сохранить».',
  projectsServiceLimitsDirty: 'Изменения не сохранены — они применятся при следующем деплое.',
  projectsServiceLimitsDescription:
    'Ограничивают память и CPU процесса (systemd). Пусто = без лимита. Применяются при следующем деплое.',
  projectsServiceDangerDescription:
    'Удаление сервиса остановит его процесс (если есть) и удалит его конфигурацию. Это необратимо.',
  projectsServiceDeleteButton: 'Удалить сервис',
  projectsServiceLastServiceHint: 'Нельзя удалить последний сервис проекта — удалите весь проект',

  /* ── консоль деплоя (deploy-console.tsx) ─────────────────────── */
  projectsConsoleDefaultCard: 'Деплой',
  projectsConsoleRetryTitle: 'Повторить этот деплой?',
  projectsConsoleRetryDescription:
    'Тот же коммит соберётся и раскатится заново — без пропуска сборки, с нуля.',
  projectsConsoleRetryConfirm: 'Повторить',
  projectsConsoleRetryStarted: 'Деплой повторно запущен',
  projectsConsoleCancelFailed: 'Не удалось отменить деплой',
  projectsConsoleCancelTitle: 'Отменить деплой?',
  projectsConsoleCancelDescription:
    'Пайплайн остановится на текущем шаге. Живой сайт останется на прошлом релизе — переключение ещё не произошло.',
  projectsConsoleCancelConfirm: 'Отменить деплой',
  projectsConsoleBackToProject: 'Назад к проекту',
  projectsConsoleLiveDeploy: 'Живой деплой',
  projectsConsoleCancelling: 'Отменяется…',
  projectsConsoleConnecting: 'Подключение к потоку…',
  projectsConsoleConnected: 'Подключено — получение событий',
  projectsConsoleDisconnected: 'Соединение потеряно',
  projectsConsoleSucceeded: 'Деплой завершён — сайт опубликован',
  projectsConsoleToProject: 'К проекту →',
  projectsConsoleFailed: 'Деплой завершился с ошибкой',
  projectsConsoleRetryButton: 'Повторить деплой',
  projectsConsoleCancelled: 'Деплой отменён',

  /* ── строки с подстановкой: функции, а не склейка в разметке ─── */
  projectsDeploysTotal: (total: number) => `Деплоев: ${total}`,
  projectsDeploysPage: (page: number, totalPages: number) => `Стр. ${page} из ${totalPages}`,
  projectsOverviewCreatedAt: (when: string) => `создан ${when}`,
  projectsOverviewRollbackDescription: (sha: string) => `Откатить к коммиту ${sha}?`,
  projectsOverviewServiceLimit: (max: number) => `Достигнут лимит ${max} сервисов`,
  projectsDomainRedirectTo: (target: string) => `Редирект на ${target}`,
  projectsDomainCopyAddress: (address: string) => `Скопировать адрес ${address}`,
  projectsDomainWwwAttached: (apex: string) =>
    `Привязан отдельным доменом — он есть в списке своей строкой, и настраивается там же. Автоматический разворот на ${apex} для него больше не действует: работает то, что задано в его строке.`,
  projectsDomainWwwAutoPrefix: (apex: string) =>
    `Работает сам: сервер разворачивает www.${apex} туда же, куда ведёт ${apex}. Из таблицы выше нужна только A-запись`,
  projectsDomainWwwAttachHint: (apex: string) =>
    `нужно, только если www должен вести себя иначе, чем ${apex}`,
  // Здесь ЗОНА, в которую идут записи, а не имя, которое из них получится
  // (DOM-F6). Для `dom2.t.sfotk-ai.online` зона у регистратора —
  // `sfotk-ai.online`; строка называла сам хост, и владелец шёл искать зону,
  // которой не существует. Апекса промах не касался: там имя и зона совпадают,
  // поэтому и не был заметен.
  projectsDomainRegistrarFor: (zone: string) => `Это надо завести у регистратора ${zone}:`,
  projectsDomainRemoveDescription: (domain: string) =>
    `${domain} перестанет открывать этот сайт. Адрес платформы продолжит работать.`,
  projectsDomainWwwAttachedToast: (apex: string) =>
    `www.${apex} привязан отдельным доменом, с редиректом на ${apex}`,
  projectsDomainVerifyReady: (domain: string) => `${domain} работает`,
  projectsDomainVerifyNotReady: (domain: string) => `${domain}: ещё не всё готово`,
  projectsSettingsDeleteConfirmDescription: (name: string) =>
    `Введите имя проекта «${name}», чтобы подтвердить удаление. Это действие необратимо.`,
  projectsServiceNotFoundDescription: (name: string) =>
    `Сервис «${name}» не найден в этом проекте.`,
  projectsServiceDeleteDescription: (name: string) =>
    `Введите имя сервиса «${name}», чтобы подтвердить удаление. Это действие необратимо.`,
  projectsServiceUptimeDays: (days: number, hours: number) => `${days} д ${hours} ч`,
  projectsServiceUptimeHours: (hours: number, mins: number) => `${hours} ч ${mins} мин`,
  projectsServiceUptimeMinutes: (mins: number) => `${mins} мин`,
  projectsServiceUptimeSeconds: (secs: number) => `${secs} сек`,
  projectsServiceMemoryMb: (value: string) => `${value} МБ`,
  projectsServiceMemoryGb: (value: string) => `${value} ГБ`,
  projectsServiceUptimeLabel: (uptime: string) => `Аптайм: ${uptime}`,
  projectsServiceRestartsLabel: (count: number) => `Перезапуски: ${count}`,
  projectsServiceMemoryLabel: (memory: string) => `Память: ${memory}`,
  projectsServiceLimitMem: (value: string) => `Память: ${value}`,
  projectsServiceLimitCpu: (value: string) => `CPU: ${value}`,
  projectsServiceLimitNofile: (value: number) => `Open files: ${value}`,
  projectsConsoleDeployTitle: (deployId: string) => `Деплой ${deployId}`,
} as const;
