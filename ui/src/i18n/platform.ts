/**
 * Платформа: обзор, серверы, настройки, пользователи, GitHub, безопасность, бэкапы, CMS.
 *
 * Правила и языковой стиль — в шапке `ui/src/i18n/index.ts`. Ключи этой зоны
 * начинаются с её имени: словарь склеивается ПЛОСКО, и одинаковый ключ в двух
 * модулях молча перекрыл бы соседа.
 *
 * **Чего здесь нет и не будет.** Имена с диска клиента (`/opt/frostdeploy`,
 * `FD_*`, `fd-mtls`, `frostdeploy.json`, юниты systemd, теги restic) — не
 * подписи, а то, что кто-то потом парсит на чужом сервере. В этой зоне таких
 * строк особенно много: страница бэкапов печатает команды целиком, страница
 * безопасности — инструкцию по mTLS. Они остаются В РАЗМЕТКЕ, а предложение
 * вокруг них живёт здесь ФУНКЦИЕЙ, которой имя передают аргументом
 * (`platformGithubAppPatNote('frostdeploy.json')`). Так подпись переводима, а
 * имя по-прежнему грепается в `.tsx` — и его не переведут заодно с фразой.
 */
export const platform = {
  /* ─── Обзор (dashboard.tsx) ─────────────────────────────────────── */

  platformDashboardTitle: 'Обзор',
  platformDashboardNewProject: 'Новый проект',
  platformDashboardProjects: 'Проекты',
  platformDashboardRecentDeploys: 'Последние деплои',
  platformDashboardLoadError: 'Ошибка загрузки',

  platformDashboardTileDeploys: 'Деплои за 7 дней',
  platformDashboardTileSuccess: 'Успешность (7 дней)',
  platformDashboardTileProjects: 'Проекты активны',
  platformDashboardTileServers: 'Серверы на связи',
  /** «2 из 3» — форма общая у тайлов «Проекты активны» и «Серверы на связи». */
  platformDashboardOfTotal: (part: number, total: number): string => `${part} из ${total}`,

  platformDashboardMetricCpu: 'CPU',
  platformDashboardMetricRam: 'RAM',
  platformDashboardMetricDisk: 'Диск',
  platformDashboardMetricPair: (used: string, total: string): string => `${used} / ${total} ГБ`,

  platformDashboardEmptyProjects: 'Проектов пока нет',
  platformDashboardEmptyProjectsHint: 'Создайте первый проект, чтобы начать деплой',
  platformDashboardEmptyDeploys: 'Деплоев пока нет',
  platformDashboardEmptyDeploysHint: 'Запустите первый деплой — он появится здесь',

  platformDashboardColProject: 'Проект',
  platformDashboardColCommit: 'Коммит',
  platformDashboardColStatus: 'Статус',
  platformDashboardColTime: 'Время',
  platformDashboardColDuration: 'Длительность',

  /* ─── GitHub App (components/settings-github-section.tsx) ──────────
     Задача 2.4 (ИА панели, 2026-09-06): страница `settings-github.tsx`
     слилась в карточку GitHub на `/settings/`. */

  platformGithubAppTitle: 'GitHub App',
  // Мёртвый ключ: заголовок-абзац страницы не пережил слияние в карточку —
  // `GithubAppCard` рендерит только заголовок-строку и статус. Не удалять
  // (плоский словарь считает ключи).
  platformGithubAppIntro:
    'Временный токен доступа вместо постоянного PAT: панель получает его от GitHub на час и обновляет сама. Какие репозитории попадут в установку — выбираете вы при установке приложения, и это можно изменить в настройках GitHub.',
  platformGithubAppStateNotConfigured: 'Приложение ещё не создано',
  platformGithubAppStateNotInstalled: 'Приложение создано, установка не завершена',
  platformGithubAppStateInstalled: (
    appId: number | string | null | undefined,
    installationId: number | string | null | undefined,
  ): string => `App ID ${appId} · Installation ${installationId}`,
  // не используется с 2026-09-06 (финальное ревью ИА панели): ветка была
  // мёртвой уже на момент написания — вся карточка GitHub App сидит внутри
  // `GitHubSection`, которую `platform-settings.tsx` рендерит только под
  // `platformWide` (`manage_settings`), так что `!canManage` внутри карточки
  // не наступало никогда. См. `settings-github-section.tsx`.
  platformGithubAppOwnerOnly: 'Приложение настраивает владелец или администратор.',
  platformGithubAppCreate: 'Создать GitHub App',
  platformGithubAppInstall: 'Установить приложение',
  platformGithubAppCheckAccess: 'Проверить доступ',
  platformGithubAppRepoCount: (count: number): string => `Доступно репозиториев: ${count}`,
  platformGithubAppPatTitle: 'App не заменяет Personal Access Token',
  /** `configFile` — `frostdeploy.json`: имя приходит из разметки, см. шапку. */
  platformGithubAppPatNote: (configFile: string): string =>
    `Через установку идут все обращения к GitHub — коммиты, ветки, определение фреймворка, чтение ${configFile} и клон при деплое, — но только для репозиториев из списка выше. Для всего остального панель возвращается к PAT из раздела «Платформа»; без него такие репозитории будут доступны, только если они публичные.`,
  platformGithubAppManifestFailed: 'Не удалось начать создание GitHub App',
  platformGithubAppReposFailed: 'Не удалось получить список репозиториев',

  /* ─── Серверы (servers.tsx) ─────────────────────────────────────── */

  platformServersTitle: 'Серверы',
  platformServersIntro:
    'Панель подключается по SSH. Свежий сервер берётся под управление (owner); guest-режим для чужих серверов выведен из эксплуатации.',
  platformServersAdd: 'Добавить',
  platformServersAddFirst: 'Добавить сервер',
  platformServersEmpty: 'Пока нет серверов. Добавь первый — панель покажет команду установки.',

  platformServersStatusProvisioning: 'настройка',
  platformServersStatusOnline: 'online',
  platformServersStatusUnreachable: 'недоступен',
  platformServersStatusDisabled: 'отключён',

  platformServersCopyAria: (label: string): string => `Скопировать: ${label}`,

  platformServersAddTitle: 'Новый сервер',
  platformServersAddDescription:
    'Панель сгенерирует отдельный SSH-ключ для этого сервера и покажет команду установки.',
  platformServersAddFailed: 'Не удалось добавить сервер',
  platformServersFieldName: 'Название',
  platformServersFieldNamePlaceholder: 'client-ivanov',
  platformServersFieldNameHint: 'Маленькими буквами, цифры и дефисы. Обычно — имя заказчика.',
  platformServersFieldHost: 'IP / хост',
  platformServersFieldHostPlaceholder: '203.0.113.10',
  platformServersFieldSshPort: 'SSH-порт',
  platformServersCreate: 'Создать',
  platformServersDone: 'Готово',
  platformServersCreatedTitle: (name: string): string => `Сервер «${name}» зарегистрирован`,
  platformServersCreatedDescription:
    'Выполни команду на новом сервере от root — она поставит node, caddy и создаст пользователя деплоя. Затем нажми «Проверить» в списке серверов.',
  platformServersBootstrapLabel: 'Команда установки (выполнить от root)',
  platformServersPublicKeyLabel: 'Публичный ключ этого сервера',
  platformServerHostKeyTitle: 'SSH-идентичность сервера',
  platformServerHostKeyVerified: 'ключ проверен',
  platformServerHostKeyUnverifiedBadge: 'SSH не проверен',
  platformServerHostKeyUnverified:
    'Не проверено: legacy-режим сохраняет работу, но не защищает первое подключение от MITM.',
  platformServerHostKeyIndependentHint:
    'Получи отпечаток, затем обязательно сверь его через VNC/консоль хостера. Сам ssh-keyscan не доказывает подлинность.',
  platformServerHostKeyScan: 'Получить ключ',
  platformServerHostKeyRotate: 'Проверить новый ключ',
  platformServerHostKeyTypeFingerprint: 'Введи SHA256-отпечаток целиком',
  platformServerHostKeyChooseCandidate:
    'Выбери ровно тот ключ, чей отпечаток совпал в независимой консоли:',
  platformServerHostKeyConfirm: 'Подтвердить и закрепить',
  platformServerHostKeyScanEmpty: 'Сервер не вернул поддерживаемый SSH host key',
  platformServerHostKeyScanFailed: 'Не удалось получить SSH host key',
  platformServerHostKeyConfirmFailed: 'Не удалось закрепить SSH host key',
  platformServerHostKeyConfirmed: 'SSH host key закреплён',
  platformServerHostKeyVerifiedAt: (when: string): string => `Подтверждён: ${when}`,

  platformServersBackupLabel: 'Бэкапы:',
  platformServersBackupNotConfigured: 'не настроены',
  platformServersBackupNoneOk: 'ни одного успешного',
  platformServersBackupLast: (age: string): string => `последний: ${age}`,
  platformServersBackupRunning: 'идёт…',
  platformServersBackupInQueue: 'в очереди',
  // не используется с 2026-09-06 (спека 2026-09-06-panel-ia, задача 4.2):
  // «Сделать сейчас» и «Настроить…» на карточке сервера убраны, у бэкапов
  // один дом — /settings/backups, там те же действия в строке матрицы.
  platformServersBackupRunNow: 'Сделать сейчас',
  platformServersBackupConfigure: 'Настроить…',
  platformServersBackupEnable: 'Включить бэкапы',
  platformServersBackupEnableMore: 'Включить бэкапы…',
  platformServersBackupQueued: (name: string): string => `${name}: бэкап в очереди`,
  platformServersBackupCoalesced: (name: string): string => `${name}: бэкап уже стоит в очереди`,
  platformServersBackupRunFailed: 'Не удалось запустить бэкап',
  platformServersBackupProvisioned: (instances: string): string =>
    `Бэкапы включены (${instances}) — первый прогон ближайшей ночью`,
  platformServersBackupSetupFailed: 'Не удалось настроить бэкапы',
  platformServersBackupDialogTitle: (name: string): string => `Бэкапы сервера «${name}»`,
  platformServersBackupDialogDescription:
    'Панель передаст S3-ключи на сервер по SSH и включит ночной таймер агента. Отдельный бакет на каждый сервер (runbook 09). Повторный запуск безопасно перезаписывает конфигурацию.',
  platformServersBackupEndpoint: 'S3 endpoint',
  platformServersBackupRegion: 'Регион',
  platformServersBackupBucket: 'Bucket этого сервера',
  platformServersBackupAccessKey: 'Access Key',
  platformServersBackupSecretKey: 'Secret Key',
  platformServersBackupPassword: 'Пароль администратора',
  platformServersBackupPasswordPlaceholder: 'Подтвердите: операция раскрывает S3-ключ серверу',

  platformServersProfileGuestHint:
    'Гость: панель только кладёт файлы, чужую инфраструктуру не трогает',
  platformServersProfileOwnerHint: 'Владелец: панель управляет Caddy/systemd этого сервера',
  platformServersProjectsLabel: 'Проектов:',
  platformServersPortsRange: (from: number, to: number): string => `Порты: ${from}–${to}`,
  platformServersIp: (ip: string): string => `IP: ${ip}`,
  platformServersCheckedAt: (when: string): string => `Проверен: ${when}`,
  platformServersMissingNote: (missing: string | undefined): string =>
    `Не установлено: ${missing}. Запусти bootstrap-скрипт (runbook 01).`,
  platformServersReadyNote: (node: string | undefined): string =>
    `Готов к деплою — node ${node}, caddy, git, rsync на месте.`,

  platformServersCheck: 'Проверить',
  platformServersCheckFailed: 'Не удалось проверить сервер',
  platformServersCheckUnreachable: (name: string): string => `${name}: сервер недоступен`,
  platformServersCheckMissing: (name: string, missing: string | undefined): string =>
    `${name}: не хватает: ${missing}`,
  platformServersCheckOnline: (name: string): string => `${name}: online`,
  platformServersScan: 'Сканировать',
  platformServersScanFailed: 'Не удалось просканировать сервер',
  platformServersScanUnreachable: (name: string, error: string): string =>
    `${name}: не удалось подключиться — ${error}`,
  platformServersScanForeignProd: (name: string): string =>
    `${name}: чужой прод — под управление не берём (guest-режим выведен из эксплуатации)`,
  platformServersScanFree: (name: string): string => `${name}: можно взять под управление (owner)`,
  // Домен платформы сервера (PLT-F22). Формулировки объясняют главное: из
  // этого домена выводятся адреса сайтов ЭТОГО сервера, и он требует своей
  // wildcard-записи — без неё поле заполнено, а адреса не открываются.
  platformServersDomainLabel: 'Домен платформы:',
  // Без двоеточия: это подпись ПОЛЯ в диалоге, а не строка карточки.
  platformServersDomainField: 'Домен платформы',
  platformServersDomainUnset: 'не задан — адреса берутся из общей настройки',
  platformServersDomainEdit: 'Изменить',
  platformServersDomainTitle: (name: string): string => `Домен платформы сервера «${name}»`,
  // Про DNS-запись здесь больше ни слова: она показана ниже тремя полями и
  // проверяется кнопкой. Осталось ровно то, чего таблица не говорит, — что
  // выводится из этого поля и что значит пустое.
  platformServersDomainDescription:
    'Из него выводятся адреса сайтов этого сервера. Пусто — берётся общий домен платформы.',
  platformServersDomainPlaceholder: 'freim.work',
  platformServersDomainSaved: (name: string): string => `Домен сервера «${name}» обновлён`,
  platformServersDomainFailed: 'Не удалось сохранить домен сервера',
  platformServersDomainWildcardHint: (domain: string, ip: string): string =>
    `Проверь запись: *.${domain} → ${ip}`,
  // Проверка зоны. Формулировки объясняют не «не резолвится», а что именно
  // не так: забытую запись подменяет родительский wildcard, и имя отвечает
  // чужим адресом — это выглядит как рабочее и потому опаснее пустоты.
  // Та же мысль, что в мастере, но на экране, где домен меняют потом.
  platformSettingsDnsFleetHint:
    'Появится второй сервер — второй домен не нужен: своя зона задаётся на странице «Серверы».',
  platformServersDomainCheck: 'Проверить запись',
  platformServersDomainCheckOk: (zone: string): string =>
    `*.${zone} указывает на этот сервер — всё верно`,
  platformServersDomainCheckWrong: (zone: string, actual: string, expected: string): string =>
    `*.${zone} отвечает адресом ${actual}, а нужен ${expected}. Скорее всего записи нет вовсе и отвечает wildcard уровнем выше — имя при этом «работает», но ведёт не на тот сервер.`,
  platformServersDomainCheckNone: (zone: string): string =>
    `*.${zone} не резолвится совсем — записи нет`,
  platformServersDomainCheckNoIp:
    'Не знаем публичный IP этого сервера — нажмите «Проверить», чтобы панель его выяснила',
  platformServersDomainCheckFailed: 'Не удалось проверить запись',
  // Схема на парк: домен один, у каждого сервера своя зона уровнем глубже.
  platformServersDomainSuggest: (zone: string): string => `Предлагаем: ${zone}`,
  // Показывается над тремя полями записи. Всё, что осталось сказать словами, —
  // в чьей зоне её заводить: сами поля ниже дословно совпадают с формой
  // регистратора, и пересказывать их предложением незачем.
  platformServersDomainRecordTitle: (apex: string): string => `Запись в DNS домена ${apex}:`,
  // Коротко: длинное объяснение здесь никто не читает, а запись ниже и так
  // показана целиком — она и есть инструкция.
  platformServersDomainFleetHint: 'Домен один на все серверы, зона — своя у каждого.',
  platformServersCaddyApply: 'Перекатить Caddy',
  platformServersCaddyApplyHint:
    'Перерендерить конфиг Caddy из базы и загрузить его на сервер. Идемпотентно — то же самое делает деплой.',
  platformServersCaddyFailed: 'Не удалось применить конфиг Caddy',
  platformServersDeleted: (name: string): string => `Сервер «${name}» удалён`,
  platformServersDeleteFailed: 'Не удалось удалить сервер',
  platformServersDeleteTitle: (name: string): string => `Удалить сервер «${name}»?`,
  platformServersDeleteBlocked: (count: number): string =>
    `Сначала нужно убрать проекты. Порядок: открой каждый проект этого сервера → Настройки → Удалить (панель остановит сайт и вычистит его с сервера). Когда проектов не останется — вернись и удали сервер. Сейчас на сервере: ${count}.`,
  platformServersDeleteDescription:
    'Запись сервера и его SSH-ключ будут удалены из панели. Сам VPS и его данные не изменятся — при желании подключишь заново.',

  // Подсказка «Как подключить новый сервер»: куски фразы вокруг разметки.
  // Жирное — имена кнопок этой же страницы, они переиспользуются ключами выше.
  platformServersHelpTitle: 'Как подключить новый сервер',
  platformServersHelpBuyVps:
    'Купи VPS (Ubuntu 22.04+ / Debian 12+). Запиши его IP и root-пароль от хостера.',
  platformServersHelpPressAdd: 'Нажми',
  platformServersHelpAddResult:
    '— панель создаст для сервера отдельный SSH-ключ и покажет команду установки.',
  platformServersHelpScanLead: 'Не уверен, пустой ли сервер?',
  platformServersHelpScanPress: 'Сразу после добавления нажми',
  platformServersHelpScanResult:
    '— панель только читает состояние (ничего не меняет) и скажет, свободен ли он. Если на нём уже крутится чужой сайт или панель (FASTPANEL и подобные) — такой сервер не подключаем: guest-режим выведен из эксплуатации, а брать чужой прод под управление (owner) нельзя.',
  platformServersHelpFreshLead: 'Свежий сервер (owner):',
  platformServersHelpFreshLogin: "зайди root'ом (",
  platformServersHelpFreshRun:
    ') и вставь команду установки. Она поставит нужные программы и настроит доступ. Для несвежего — сначала прогони её с',
  platformServersHelpFreshTail: ', увидишь, что изменится.',
  platformServersHelpBackHere: 'Вернись сюда и нажми',
  platformServersHelpStatusBecomes: '. Статус станет',
  platformServersHelpReadyTail: '— сервер готов принимать проекты.',

  /* ─── /servers/:id — обзор ──────────────────────────────────────── */
  platformServerOverviewFactsTitle: 'Сервер',
  platformServerOverviewProjectsTitle: 'Проекты на этом сервере',
  platformServerOverviewProjectsEmpty: 'Проектов на сервере пока нет.',
  platformServerOverviewKeyTitle: 'Публичный ключ панели',
  platformServerOverviewKeyHint:
    'Этим ключом панель заходит на сервер по SSH. Он уже добавлен в authorized_keys при подключении.',
  platformServerOverviewKeyMissing: 'Ключ ещё не выпущен — сервер подключён не до конца.',
  platformServerOverviewBackupTitle: 'Бэкапы',
  platformServerOverviewBackupLink: 'Настроить и посмотреть журнал',

  /* ─── /servers/:id — домены ─────────────────────────────────────── */
  platformServerDomainsTitle: 'Домен платформы этого сервера',
  platformServerDomainsCaddyTitle: 'Конфиг Caddy',
  platformServerDomainsCaddyHint:
    'Перекатить конфиг адресов на этот сервер вручную — если отчёт о переезде домена назвал его отставшим.',
  /* ─── /servers/:id — настройки ──────────────────────────────────── */
  platformServerSettingsProfileTitle: 'Профиль',
  platformServerSettingsProfileHint:
    'Переключается из отчёта сканирования на вкладке «Обзор» — там видно, что на сервере уже стоит.',
  platformServerSettingsDangerTitle: 'Удаление',
  platformServerSettingsLocalNote:
    'Это сервер самой панели: профиль и удаление к нему не применяются.',

  /* ─── Аккаунты и журнал (settings-users.tsx) ────────────────────── */

  platformUsersTitle: 'Аккаунты',
  platformUsersSubtitle: 'Кто может входить в панель и что каждому разрешено',
  platformUsersAdd: 'Добавить',
  // Названия ролей в подсказке приходят из `roleLabel` — общего словаря ролей.
  platformUsersHelpLead: 'Вход в панель — это root-доступ по SSH ко всем управляемым серверам.',
  platformUsersHelpOperator:
    'видит панель и запускает деплои, но не может добавить сервер или изменить проект.',
  platformUsersHelpAdmin:
    'может всё, кроме аккаунтов и этого журнала. Пароль назначить нельзя — панель выдаёт одноразовый и показывает его один раз.',
  platformUsersRoleUnknown: 'Неизвестная роль — прав нет',

  platformUsersTableTitle: 'Пользователи',
  platformUsersTableHint: 'Отключение немедленно рвёт все сессии аккаунта — не при следующем входе',
  platformUsersColName: 'Имя',
  platformUsersColRole: 'Роль',
  platformUsersColStatus: 'Статус',
  platformUsersColLastLogin: 'Последний вход',
  platformUsersColActions: 'Действия',
  platformUsersItsYou: ' · это вы',
  platformUsersEnableAria: 'Включить аккаунт',
  platformUsersDisableAria: 'Отключить аккаунт',
  platformUsersDisabled: 'Отключён',
  platformUsersActive: 'Активен',
  platformUsers2fa: '2FA',
  platformUsersResetPassword: 'Сбросить пароль',
  platformUsersDeleteAria: (username: string): string => `Удалить ${username}`,

  platformUsersAuditTitle: 'Журнал действий',
  platformUsersAuditHint: 'Последние 200 записей. Хранится 90 дней, секретов не содержит',
  platformUsersAuditAllEvents: 'Все события',
  platformUsersAuditEmpty: 'Записей пока нет',
  platformUsersAuditEmptyFiltered: 'По этому фильтру ничего не нашлось — попробуйте «Все события»',
  platformUsersAuditEmptyHint: 'Панель пишет сюда всё, что меняет состояние',
  platformUsersAuditColWhen: 'Когда',
  platformUsersAuditColWho: 'Кто',
  platformUsersAuditColEvent: 'Событие',
  platformUsersAuditColIp: 'IP',
  platformUsersAuditColDetails: 'Детали',

  platformUsersNewTitle: 'Новый аккаунт',
  platformUsersNewHint: 'Пароль сгенерирует панель и покажет его один раз — задать свой нельзя',
  platformUsersLoginPlaceholder: 'Имя для входа (латиница, напр. ivan)',
  platformUsersLoginAria: 'Имя для входа',
  platformUsersDisplayNamePlaceholder: 'Имя человека (необязательно)',
  platformUsersDisplayNameAria: 'Имя человека',
  platformUsersCreate: 'Создать',
  platformUsersCreateFailed: 'Не удалось создать аккаунт',
  platformUsersUpdated: 'Аккаунт обновлён',
  platformUsersUpdateFailed: 'Не удалось изменить аккаунт',
  platformUsersResetFailed: 'Не удалось сбросить пароль',
  platformUsersDeleted: 'Аккаунт удалён',
  platformUsersDeleteFailed: 'Не удалось удалить аккаунт',

  platformUsersIssuedTitle: (username: string | undefined): string =>
    `Одноразовый пароль для «${username}»`,
  platformUsersIssuedHint:
    'Панель хранит только его хэш. Закроете это окно — восстановить пароль будет нельзя, останется только выдать новый.',
  platformUsersCopyIssuedAria: 'Скопировать одноразовый пароль',
  platformUsersIssuedDone: 'Я сохранил пароль',

  platformUsersDeleteTitle: (username: string | undefined): string => `Удалить «${username}»?`,
  platformUsersDeleteHint:
    'Все сессии аккаунта немедленно прекратятся. Записи в журнале действий останутся — они переживают удаление аккаунта.',

  /* ─── CMS-портал (cms.tsx) ──────────────────────────────────────── */

  platformCmsTitle: 'CMS',
  platformCmsSubtitle:
    'Портал для клиентов, где они самостоятельно редактируют содержимое своих сайтов.',
  platformCmsPortalTitle: 'CMS-портал',
  platformCmsStatusActive: 'active',
  platformCmsStatusDown: 'down',
  platformCmsAboutBefore:
    'Отдельный вход для клиентов, где они сами правят тексты и картинки на своём сайте без доступа к панели и коду. Портал разворачивается на поддомене',
  platformCmsAboutAfter: 'и работает независимо от проектов.',
  platformCmsNeedDomain: 'Сначала задайте домен платформы в',
  platformCmsSettingsLink: 'Настройках',
  platformCmsNoDomain: 'домен не настроен',
  platformCmsClientCount: (count: number): string => `Клиентов: ${count}`,

  platformCmsEnable: 'Включить CMS',
  platformCmsEnabled: 'CMS-портал включён',
  platformCmsEnableFailed: 'Не удалось включить CMS',
  platformCmsDisable: 'Выключить CMS',
  platformCmsDisabled: 'CMS-портал выключен',
  platformCmsDisableFailed: 'Не удалось выключить CMS',
  platformCmsDisableConfirmTitle: 'Выключить CMS-портал?',
  platformCmsDisableConfirmText:
    'Сервис остановится; данные клиентов сохранятся. Включить обратно можно в любой момент.',
  platformCmsDisableConfirmButton: 'Выключить',
  platformCmsRestart: 'Перезапустить',
  platformCmsRestarted: 'CMS-портал перезапущен',
  platformCmsRestartFailed: 'Не удалось перезапустить CMS',

  platformCmsGrantTitle: 'Выдать доступ клиенту',
  platformCmsGrantHint:
    'Выберите проект без клиента и создайте для него вход на CMS-портал. Один проект — один клиент.',
  platformCmsGrantSubmit: 'Выдать доступ',
  platformCmsGrantNoProjects:
    'У всех проектов уже есть клиенты. Чтобы выдать доступ заново — сначала отзовите текущий в таблице ниже.',
  platformCmsGrantClientExists: 'У этого проекта уже есть клиент',
  platformCmsGrantEmailTaken: 'Клиент с таким email уже существует',
  platformCmsGrantFailed: 'Ошибка выдачи доступа',
  platformCmsProjectLabel: 'Проект',
  platformCmsProjectPlaceholder: 'Выберите проект…',
  platformCmsEmailLabel: 'Email клиента',
  platformCmsEmailPlaceholder: 'client@example.com',
  platformCmsPatLabel: 'GitHub токен (fine-grained)',
  platformCmsPatPlaceholder: 'github_pat_…',
  platformCmsPatHintBefore: 'Создайте',
  platformCmsPatLinkText: 'fine-grained PAT',
  platformCmsPatHintAfter: 'только на репозиторий этого проекта, права',

  platformCmsPasswordOnce: 'Пароль показан один раз — сохраните и передайте клиенту сейчас:',
  platformCmsLoginLabel: 'Логин',
  platformCmsPasswordLabel: 'Пароль',
  platformCmsCopyClientPassword: 'Скопировать пароль клиента',
  platformCmsCopyNewPassword: 'Скопировать новый пароль',

  platformCmsClientsTitle: 'Клиенты',
  platformCmsClientsHint: 'Аккаунты, выданные клиентам для входа на CMS-портал.',
  platformCmsClientsUnavailable: 'Портал выключен — список клиентов недоступен.',
  platformCmsClientsEmpty: 'Клиентов пока нет',
  platformCmsClientsEmptyHint: 'Выдайте доступ в блоке «Выдать доступ клиенту» выше',
  platformCmsClientsLoadFailed: (message: string): string =>
    `Не удалось загрузить список клиентов: ${message}`,
  platformCmsUnknownError: 'неизвестная ошибка',
  platformCmsColEmail: 'Email',
  platformCmsColProject: 'Проект',
  platformCmsColCreated: 'Создан',
  platformCmsColActions: 'Действия',
  platformCmsResetPassword: 'Сбросить пароль',
  platformCmsResetFailed: 'Не удалось сбросить пароль клиента',
  platformCmsResetConfirmTitle: 'Сбросить пароль клиента?',
  platformCmsResetConfirmText: (email: string): string =>
    `Текущий пароль для ${email} перестанет действовать; будет выдан новый.`,
  platformCmsResetConfirmButton: 'Сбросить',
  platformCmsRevokeAccess: 'Отозвать доступ',
  platformCmsRevoked: 'Доступ отозван',
  platformCmsRevokeFailed: 'Не удалось отозвать доступ клиента',
  platformCmsRevokeConfirmTitle: 'Отозвать доступ клиента?',
  platformCmsRevokeConfirmText: (email: string): string =>
    `${email} потеряет вход в CMS; ключ проекта будет отозван.`,
  platformCmsRevokeConfirmButton: 'Отозвать',

  /* ─── Безопасность (security.tsx) ───────────────────────────────── */

  platformSecurityTitle: 'Безопасность',
  platformSecuritySubtitlePlatform:
    'Доступ к панели по IP и сертификату; администраторам также виден журнал входов',
  platformSecurityUnknownDevice: 'неизвестное устройство',
  platformSecurityCopy: 'Копировать',
  platformSecurityCopied: 'Скопировано',
  platformSecurityCopyAll: 'Скопировать все',
  platformSecurityCurrentPassword: 'Текущий пароль',
  platformSecurityAdminPassword: 'Пароль текущего аккаунта',
  platformAccountTitle: 'Мой аккаунт',
  platformAccountSubtitle: 'Ваш профиль, пароль, второй фактор и активные сессии',
  platformAccountIdentity: 'Профиль',
  platformAccountIdentityHint: 'Данные текущего пользователя панели',
  platformAccountUsername: 'Имя пользователя',
  platformAccountRole: 'Роль',
  platformSecurityWrongPassword: 'Неверный пароль',

  platformSecurityQrAria: 'QR-код для добавления аккаунта в приложение-аутентификатор',
  platformSecurityTotpTitle: 'Второй фактор (TOTP)',
  platformSecurityTotpHint: 'Код из приложения-аутентификатора в дополнение к паролю',
  platformSecurityTotpOn: 'Включён',
  platformSecurityTotpOff: 'Выключен',
  platformSecurityTotpWhy:
    'Пароль — единственное, что сейчас отделяет интернет от root-доступа ко всем управляемым серверам. Включите второй фактор: подойдёт Google Authenticator, 1Password, Aegis или любое приложение с поддержкой TOTP.',
  platformSecurityTotpSetup: 'Настроить',
  platformSecurityTotpBeginFailed: 'Не удалось начать настройку',
  platformSecurityTotpEnabled: 'Двухфакторная аутентификация включена',
  platformSecurityTotpDisabled: 'Двухфакторная аутентификация отключена',
  platformSecurityTotpCodeRejected:
    'Код не подошёл. Проверьте синхронизацию времени и введите следующий код.',
  platformSecurityTotpStep1: 'Откройте приложение-аутентификатор и отсканируйте код:',
  platformSecurityTotpNoCamera:
    'Нет камеры под рукой — добавьте аккаунт вручную, вставив этот ключ:',
  platformSecurityTotpSameDevice: 'Либо, если аутентификатор на этом же устройстве —',
  platformSecurityTotpAddAuto: 'добавить автоматически',
  platformSecurityTotpStep2: 'Введите код, который показало приложение:',
  platformSecurityTotpCodeAria: 'Код для подтверждения второго фактора',
  platformSecurityTotpTurnOn: 'Включить',
  platformSecurityTotpTurnOff: 'Отключить',
  platformSecurityTotpNoLockout:
    'Второй фактор включится только после того, как вы введёте рабочий код — так невозможно заблокировать себе вход неправильно сохранённым ключом.',
  platformSecurityRecoveryLeft: 'Резервных кодов осталось:',
  platformSecurityRecoveryLow: '— мало, перевыпустите второй фактор, чтобы получить новые',
  platformSecurityRecoveryTitle: 'Резервные коды',
  platformSecurityRecoveryHint:
    'Сохраните их сейчас — они показываются один раз. Каждый код работает однократно и заменяет 6-значный код, если телефон потерян.',
  platformSecurityRecoverySaved: 'Сохранил',
  platformSecurityTotpOffTitle: 'Отключить второй фактор?',
  platformSecurityTotpOffHint:
    'Панель останется защищена только паролем. Подтвердите паролем — отключение защиты само требует аутентификации.',

  platformSecuritySessionsTitle: 'Активные сессии',
  platformSecuritySessionsHint:
    'Устройства, с которых сейчас открыт доступ к панели. Незнакомый IP — повод сразу завершить сессию и сменить пароль.',
  platformSecurityThisDevice: 'это устройство',
  platformSecuritySessionTimes: (created: string, lastSeen: string): string =>
    `Вход: ${created} · активность: ${lastSeen}`,
  platformSecuritySessionEnd: 'Завершить',
  platformSecuritySessionRevoked: 'Сессия завершена',
  platformSecuritySessionRevokeFailed: 'Не удалось завершить сессию',

  platformSecurityAttemptsTitle: 'Журнал входов',
  platformSecurityAttemptsHint: 'Каждая попытка входа с IP-адресом и результатом',
  platformSecurityAttemptsEmpty: 'Пока нет записей.',
  platformSecurityFailuresSince: (count: number): string =>
    `${count} неудач с последнего успешного входа`,
  platformSecurityLoginLocked: (retryAfterSec: number, failures: number): string =>
    `Вход временно заблокирован ещё на ${retryAfterSec} с после ${failures} неудачных попыток.`,
  platformSecurityIpUnknown: 'неизвестно',
  platformSecurityStageTotp: 'неверный код 2FA',
  platformSecurityStageRecovery: 'неверный резервный код',
  platformSecurityStageCaptcha: 'не пройдена проверка браузера',
  platformSecurityStageLocked: 'заблокировано',

  platformSecurityMtlsTitle: 'Доступ по сертификату (mTLS)',
  platformSecurityMtlsHint:
    'Внешний контур: без сертификата на устройстве сервер не отдаёт даже форму входа',
  platformSecurityMtlsBadgeOn: 'включено',
  platformSecurityMtlsBadgeOff: 'выключено',
  platformSecurityMtlsOn: 'Проверка сертификата включена',
  platformSecurityMtlsTrialOn:
    'Проверка включена на испытательный срок — подтвердите доступ по домену',
  platformSecurityMtlsOnFailed: 'Не удалось включить проверку',
  platformSecurityMtlsOff: 'Проверка сертификата выключена',
  platformSecurityMtlsOffFailed: 'Не удалось выключить проверку',
  platformSecurityMtlsReapplied: 'Конфигурация Caddy перечитана',
  platformSecurityMtlsReapplyFailed: 'Не удалось перечитать конфигурацию',
  platformSecurityTrialLeft: (remaining: string): string => `осталось ${remaining}`,
  platformSecurityMtlsConfirm: 'Подтвердить',
  platformSecurityTunnelBefore:
    'Если сертификат не принимается и панель по домену не открывается — ждать ничего не надо: подключитесь туннелем',
  platformSecurityTunnelOpen: ', откройте',
  platformSecurityTunnelAfter:
    'и нажмите «Выключить проверку». Туннель идёт мимо Caddy, поэтому работает и при включённом гейте.',
  platformSecurityMtlsIntentOnly: 'Настройка включена, но не действует',
  platformSecurityIssuedDevices: 'Выпущенные устройства',
  platformSecurityNoDevices:
    'Пока ни одного. Пока сертификата нет, включить проверку нельзя — иначе панель станет недоступна и вам.',
  platformSecurityCertExpired: 'истёк',
  platformSecurityCertExpiringSoon: 'скоро истекает',
  platformSecurityCertActive: 'активен',
  platformSecurityCertDaysLeft: (days: number): string => `осталось ${days} дн.`,
  platformSecurityRevokedList: (names: string): string => `Отозваны: ${names}`,

  // Инструкция «Как добавить устройство»: команды `fd-mtls`/`scp` остаются в
  // разметке — это то, что набирают на сервере, а не подпись.
  platformSecurityHowToAdd: 'Как добавить устройство',
  platformSecurityStepCaBefore: 'Один раз на этом сервере — создать центр сертификации:',
  platformSecurityStepCaAfter:
    '. Если он уже создан, команда об этом скажет и ничего не тронет: переинициализация сделала бы недействительными все выданные сертификаты.',
  platformSecurityStepIssueBefore: 'По SSH на этот сервер:',
  platformSecurityStepIssuePrints: '— напечатает путь к',
  platformSecurityStepIssuePassword: 'и пароль к нему. Пароль показывается',
  platformSecurityOnce: 'один раз',
  platformSecurityStepIssueTail: ', сразу положите его в менеджер паролей.',
  platformSecurityStepFetch: 'Забрать файл на устройство:',
  // C-3: панель советовала «двойной клик», который у Apple ПАДАЕТ. OpenSSL 3
  // пишет .p12 в формате, который Security.framework не импортирует — «MAC
  // verification failed» даже на верном пароле. Единственный рабочий путь —
  // `security import`, и он же напечатан в `scripts/fd-mtls`. Держать эти два
  // текста в согласии обязательно: панель — то место, где нажимают «включить
  // проверку», и неверная инструкция здесь запирает владельца снаружи.
  platformSecurityStepMacos:
    '— установить командой security import ~/Downloads/<файл>.p12 -k ~/Library/Keychains/login.keychain-db -P «пароль файла». Двойной клик НЕ работает: Apple не импортирует .p12 от OpenSSL 3.',
  platformSecurityStepMacosVerify:
    'Проверьте, что удостоверение на месте, до включения проверки: security find-identity — в списке должно быть имя устройства.',
  // Доверие корневому CA для КЛИЕНТСКОГО сертификата не нужно — Safari
  // предлагает его по издателю. Прежний текст вёл на экран, где для .p12
  // ничего не появится.
  platformSecurityStepIos:
    '— отправьте файл себе (AirDrop или «Файлы») и откройте: Настройки → «Профиль загружен» → Установить → пароль файла. Доверять корневому CA не требуется.',
  platformSecurityStepApplyBefore:
    'Нажмите «Применить сейчас» ниже, чтобы Caddy увидел новый сертификат, и',
  platformSecurityStepApplyCheck: 'проверьте вход в другом браузере, не закрывая этот',
  platformSecurityStepApplyTail: '. Только после этого включайте проверку.',
  platformSecurityNoShareBefore: 'Не копируйте один',
  platformSecurityNoShareAfter:
    'на несколько устройств: смысл отдельных сертификатов в том, что потерянное устройство можно отключить, не задев остальные —',

  platformSecurityMtlsDisableButton: 'Выключить проверку',
  platformSecurityMtlsEnableButton: 'Включить проверку',
  platformSecurityMtlsApplyNow: 'Применить сейчас',
  platformSecurityRevokeNoteBefore:
    'Отзыв сертификата вступает в силу только после «Применить сейчас» — Caddy читает список доверенных устройств при загрузке конфигурации, а не на каждое подключение. Если торопитесь закрыть доступ украденному устройству:',
  platformSecurityRevokeNoteAfter: 'и сразу эта кнопка.',
  platformSecurityMtlsOffTitle: 'Выключить проверку сертификата?',
  platformSecurityMtlsOffHint:
    'Форма входа снова станет видна всем в интернете. Пароль и второй фактор продолжат работать, но внешний контур исчезнет. Введите пароль, чтобы подтвердить.',
  platformSecurityMtlsOffButton: 'Выключить',

  platformSecurityGuideTitle: 'Как устроен доступ к этой панели',
  platformSecurityGuideHint: 'Что нужно, чтобы войти, и что делать, если что-то потеряно',
  platformSecurityGuideThree: 'Три вещи, и все три обязательны:',
  platformSecurityGuideCertLead: 'Клиентский сертификат',
  platformSecurityGuideCertText:
    'на устройстве. Это как SSH-ключ, только для сайта: браузер показывает его при подключении, и без него сервер вообще не начинает разговор. Работает с любого IP и из-под любого VPN.',
  platformSecurityGuidePasswordLead: 'Пароль',
  platformSecurityGuidePasswordText: 'админки.',
  platformSecurityGuideCodeLead: '6-значный код',
  platformSecurityGuideCodeText: 'из приложения-аутентификатора.',
  platformSecurityGuideNewDevice: 'Новое устройство',
  platformSecurityGuideIssueBefore: 'На сервере панели выпустите сертификат:',
  platformSecurityGuideIssueMid: '— команда напечатает путь к файлу',
  platformSecurityGuideIssueTail: 'и пароль к нему (пароль показывается один раз).',
  platformSecurityGuideMacos:
    'security import <файл>.p12 -k ~/Library/Keychains/login.keychain-db -P «пароль» → проверить security find-identity → готово. Двойным кликом не устанавливается.',
  platformSecurityGuideIos:
    'отправьте файл себе → откройте → Настройки → «Профиль загружен» → Установить → пароль файла. Доверие корневому CA не требуется.',
  platformSecurityGuideNoShare:
    'Не копируйте один файл между устройствами: отдельный сертификат можно отозвать, не задев остальные (',
  platformSecurityTroubleTitle: 'Если что-то не работает',
  platformSecurityTroubleBlankLead: 'Страница вообще не открывается',
  platformSecurityTroubleBlankText:
    '— сертификат не установлен, не выбран или истёк. Это ожидаемое поведение: без сертификата форма логина не должна быть видна.',
  platformSecurityTroubleCodeLead: 'Код 2FA не подходит',
  platformSecurityTroubleCodeText:
    '— разъехалось время на телефоне. Допуск ±30 секунд, включите автоматическое время.',
  platformSecurityTroublePhoneLead: 'Потерян телефон',
  platformSecurityTroublePhoneText:
    '— войдите по резервному коду вместо 6-значного, затем перевыпустите второй фактор здесь.',
  platformSecurityTroubleAllLead: 'Потеряно всё',
  platformSecurityTroubleAllText: '— SSH на сервер:',
  platformSecurityTroubleAllMid: 'сбрасывает пароль и отзывает все сессии,',
  platformSecurityTroubleAllTail:
    'выпускает новый сертификат. SSH — всегда последний путь восстановления, запереть себя невозможно.',
  platformSecurityPortNote:
    'Порт 9000 закрыт: панель доступна только по своему HTTPS-домену. Если появится соблазн открыть порт «чтобы быстро глянуть» — не надо, это ровно та дыра, через которую панель висела в открытом интернете по HTTP.',

  /* ─── Настройки платформы (platform-settings.tsx) ───────────────── */

  platformSettingsTitle: 'Настройки платформы',
  platformSettingsSubtitleAll:
    'Домен платформы и панели, GitHub-токен, доступ по IP и информация о сервере',
  platformSettingsSubtitleOwn:
    'Сведения о сервере; платформенные настройки доступны владельцу и администратору',

  platformSettingsGithubTitle: 'GitHub',
  platformSettingsGithubHint:
    'Учётные данные для чтения репозиториев: коммиты, ветки, определение фреймворка и клон при деплое. Токен используется для всего, что не покрыл GitHub App.',
  platformSettingsPatNoun: 'Personal Access Token',
  platformSettingsPatShort: 'PAT',
  platformSettingsPatPlaceholder: 'ghp_...',
  platformSettingsShowToken: 'Показать токен',
  platformSettingsHideToken: 'Скрыть токен',
  platformSettingsDeleteToken: 'Удалить токен',
  platformSettingsPatRevealFailed: 'Не удалось показать токен',
  platformSettingsPatUpdated: 'GitHub PAT обновлён',
  platformSettingsPatUpdateFailed: 'Не удалось обновить PAT',
  platformSettingsPatCleared: 'GitHub-токен удалён',
  platformSettingsPatClearFailed: 'Не удалось удалить токен',
  platformSettingsPatClearTitle: 'Удалить GitHub-токен?',
  platformSettingsPatClearHint:
    'Сохранённый Personal Access Token будет удалён из панели. Репозитории вне установки GitHub App перестанут быть доступны, пока не задан новый токен.',
  platformSettingsTokenAccepted: 'Токен принят',
  platformSettingsTokenExtra: (detail: string): string => ` · ${detail}`,
  platformSettingsTokenRejected:
    'GitHub отверг токен — проверьте, что он не истёк и имеет доступ Contents: Read',
  // Мёртвые ключи: задача 2.4 (ИА панели) убрала ссылку-строку на отдельную
  // страницу GitHub App — карточка `GithubAppCard` рендерится прямо здесь,
  // под разделителем. Не удалять (плоский словарь считает ключи).
  platformSettingsGithubAppLink: 'GitHub App —',
  platformSettingsGithubAppInstalled:
    'установлен: доступ к его репозиториям идёт по временному токену',
  platformSettingsGithubAppNotInstalled:
    'временные токены вместо постоянного PAT для выбранных при установке репозиториев',

  platformSettingsAdminDomainTitle: 'Домен панели управления',
  platformSettingsAdminDomainHint: (brand: string): string =>
    `Адрес самой панели ${brand}. По умолчанию совпадает с доменом платформы — задайте отдельный, если хотите держать панель на другом адресе.`,
  platformSettingsAdminDomainSaved: 'Домен панели управления сохранён',
  platformSettingsAdminDomainFailed: 'Не удалось сохранить домен',
  platformSettingsNoDomainTitle: 'Панель доступна только через SSH-туннель',
  platformSettingsNoDomainText:
    'Домен не задан, поэтому HTTPS-адреса у панели нет и войти можно только через туннель на 127.0.0.1. Задайте домен — Caddy сам выпустит сертификат.',
  platformSettingsPanelOnPlatformDomain: 'Панель открыта на домене платформы:',
  platformSettingsPanelOnPlatformDomainTail: '. Отдельный домен задавать не обязательно.',
  platformSettingsDomainField: 'Домен',
  platformSettingsSuggestionLabel: 'Предлагаемое значение:',
  platformSettingsSuggestedBadge: 'Suggested',
  platformSettingsCurrentDomain: 'Текущий домен:',
  platformSettingsDomainSavedTitle: 'Домен панели сохранён',
  platformSettingsDomainSavedBefore: 'Панель доступна по адресу',
  platformSettingsDomainSavedAfter:
    '. Сертификат Caddy выпускает за 10–30 секунд — если адрес сразу не открылся, подождите полминуты.',
  platformSettingsDomainSavedTunnel:
    'Проверьте, что новый адрес открывается, и только после этого закрывайте SSH-туннель. Порт 9000 закрывать не нужно: панель слушает только 127.0.0.1, наружу он не смотрел.',

  platformSettingsPasswordTitle: 'Пароль',
  platformSettingsPasswordHint: 'Изменение пароля текущего аккаунта',
  platformSettingsCurrentPassword: 'Текущий пароль',
  platformSettingsNewPassword: 'Новый пароль',
  platformSettingsRepeatPassword: 'Подтвердите пароль',
  platformSettingsPasswordMin: (min: number): string => `Минимум ${min} символов`,
  platformSettingsPasswordMismatch: 'Пароли не совпадают',
  platformSettingsChangePassword: 'Изменить пароль',
  platformSettingsPasswordChanged: 'Пароль изменён',
  platformSettingsPasswordWrong: 'Текущий пароль неверен',
  platformSettingsPasswordFailed: 'Не удалось изменить пароль',

  platformSettingsPlatformDomainTitle: 'Домен платформы',
  // Была разрезана на два ключа с `A + wildcard` в разметке между ними — не по
  // смыслу, а чтобы обойти ложное срабатывание замка словаря (он считал
  // одиночное `A` английским артиклем). Эвристика починена при слиянии волны,
  // строка склеена обратно: разрезать фразу ради теста — это тест, портящий код.
  platformSettingsPlatformDomainHint:
    'Базовый домен установки: по нему открывается панель, и под него показаны DNS-записи (A + wildcard), чтобы поддомены можно было отдавать сайтам. Домен каждому проекту задаётся отдельно на его вкладке «Домен» — любой, не обязательно поддомен этого.',
  platformSettingsUsingIp: 'Сейчас используется IP-адрес:',
  platformSettingsEdit: 'Изменить',
  platformSettingsAddDomain: 'Добавить домен',
  platformSettingsUpdate: 'Обновить',
  platformSettingsDomainPlaceholder: 'example.com',
  platformSettingsDomainUpdated: 'Домен обновлён',
  platformSettingsDomainUpdateFailed: 'Не удалось обновить домен',
  platformSettingsDomainNotSet: 'Домен платформы не задан',
  platformSettingsDnsNothingToCheck:
    'У IP-адреса DNS проверять нечего — сначала задайте домен платформы',
  platformSettingsDnsCheckFailed: 'Ошибка проверки DNS',
  platformSettingsDerivedTitle: 'Получатся адреса:',
  platformSettingsDerivedPanel: 'Панель',
  platformSettingsDerivedPortal: '· CMS-портал',
  platformSettingsDerivedSites: '· сайты',
  platformSettingsDnsNeedBefore: 'В DNS нужны A-записи',
  platformSettingsDnsNeedMid: 'и wildcard',
  platformSettingsDnsNeedAfter: 'на IP этого сервера.',

  platformSettingsDnsNotNeeded: 'DNS-записи не требуются для прямого IP-доступа',
  platformSettingsDnsRecords: 'DNS-записи',
  platformSettingsDnsColType: 'Тип',
  platformSettingsDnsColName: 'Имя',
  platformSettingsDnsColValue: 'Значение',
  platformSettingsDnsColDescription: 'Описание',
  platformSettingsDnsCopyAria: (type: string, name: string): string =>
    `Скопировать значение записи ${type} ${name}`,
  platformSettingsDnsVerify: 'Проверить DNS',
  platformSettingsDnsOk: 'DNS настроен верно',
  platformSettingsDnsBad: 'DNS не настроен',
  platformSettingsDnsBadDetail: (actual: string, expected: string): string =>
    ` (указывает на ${actual}, ожидается ${expected})`,

  platformSettingsServerTitle: 'Сервер',
  platformSettingsServerHint: 'Информация о системе',
  platformSettingsServerNode: 'Node.js',
  platformSettingsServerOs: 'ОС / Платформа',
  platformSettingsServerUptime: 'Аптайм',
  platformSettingsServerPorts: 'Диапазон портов',
  platformSettingsUptime: (days: number, hours: number): string => `${days} дней ${hours} часов`,

  platformSettingsIpTitle: 'Доступ по IP',
  platformSettingsIpHint:
    'Пускать в панель только с этих адресов. Пусто = доступ отовсюду. Твой текущий IP:',
  platformSettingsIpPlaceholder:
    'Один адрес на строку или через запятую:\n203.0.113.5\n192.168.1.0/24',
  platformSettingsAddMyIp: '+ мой IP',
  platformSettingsIpNoteBefore: 'Поддерживаются точные адреса и подсети (CIDR, напр.',
  platformSettingsIpNoteAfter:
    '). Панель не даст сохранить список, который не включает твой текущий IP — чтобы ты не заблокировал сам себя.',
  platformSettingsIpListSaved: 'Список доступа сохранён',
  platformSettingsIpListSaveFailed: 'Не удалось сохранить список доступа',

  platformSettingsNotifyTitle: 'Уведомления',
  platformSettingsNotifyHint:
    'Telegram и/или webhook о завершении деплоя. Отменённые деплои не уведомляют никогда — это осознанное действие владельца, а не инцидент.',
  platformSettingsTelegramToken: 'Telegram Bot Token',
  platformSettingsTelegramTokenPlaceholder: '123456:AAExample-token',
  platformSettingsTelegramChatId: 'Telegram Chat ID',
  platformSettingsTelegramChatIdPlaceholder: '-100200300',
  platformSettingsWebhookUrl: 'Webhook URL',
  platformSettingsWebhookUrlPlaceholder: 'https://example.com/hooks/deploy',
  // Список полей полезной нагрузки остаётся в разметке: это контракт, который
  // разбирает приёмник вебхука, а не подпись.
  platformSettingsWebhookPayload: 'Панель шлёт POST JSON:',
  platformSettingsNotifyOnFailed: 'Уведомлять о проваленных деплоях',
  platformSettingsNotifyOnSuccess: 'Уведомлять об успешных деплоях',
  platformSettingsNotifyTest: 'Отправить тестовое',
  platformSettingsNotifyTestSent: (text: string): string => `${text} — проверьте, что оно пришло`,
  platformSettingsNotifyTestFailed: 'Не удалось отправить тестовое',
  platformSettingsNotifySaved: 'Настройки уведомлений сохранены',
  platformSettingsNotifySaveFailed: 'Не удалось сохранить настройки уведомлений',

  /* ─── Обновления панели (settings-update-section.tsx) ─────────────── */

  platformSettingsUpdateTitle: 'Обновления',
  platformSettingsUpdateHint:
    'Панель обновляет себя сама: скачивает выпуск, проверяет подпись, ставит рядом и переключается. Если новый релиз не поднялся — возвращается на прежний.',
  platformSettingsUpdateInstalled: (version: string): string => `Установлена ${version}`,
  platformSettingsUpdateUpToDate: 'Это последняя версия',
  platformSettingsUpdateCheckedAgo: (ago: string): string => `проверено ${ago}`,
  platformSettingsUpdateCheck: 'Проверить обновления',
  // Две разные беды: `…CheckError` — предупреждение ПОД строкой версии (сервер
  // не смог опросить выпуски, номер на экране прежний), `…CheckFailed` —
  // запасной текст тоста, когда сервер не ответил вовсе.
  platformSettingsUpdateCheckError: (error: string): string =>
    `Не удалось проверить выпуски: ${error}. Показана прежняя версия.`,
  platformSettingsUpdateCheckFailed: 'Не удалось проверить выпуски',
  platformSettingsUpdateStartFailed: 'Не удалось запустить обновление',
  platformSettingsUpdateButton: (version: string): string => `Обновить до ${version}`,
  platformSettingsUpdateConfirmTitle: 'Обновить панель?',
  platformSettingsUpdateConfirmText:
    'Панель и CMS-портал перезапустятся; открытые страницы редактора у клиентов прервутся.',
  platformSettingsUpdateConfirmOk: 'Обновить',

  // Причины, по которым кнопка недоступна. Текст один на причину — тот же
  // смысл, что и в ответе 409 сервера, но своими словами экрана.
  platformSettingsUpdateReasonDev: 'Сборка из исходников не обновляется',
  platformSettingsUpdateReasonNoUpdate: 'Обновлять нечего — стоит последняя версия',
  // Команда приходит АРГУМЕНТОМ: её имя на диске переводить нельзя (AGENTS.md).
  platformSettingsUpdateReasonUnitMissing: (command: string): string =>
    `Обновите один раз вручную: ${command} — после этого кнопка заработает`,
  platformSettingsUpdateReasonRunning: 'Обновление уже идёт',
  platformSettingsUpdateReasonQueueBusy: 'Идёт деплой или бэкап — дождитесь конца',

  platformSettingsUpdateRunning: 'Обновляется…',
  platformSettingsUpdateRestarting: 'Панель перезапускается…',
  platformSettingsUpdateDone: (version: string): string => `Обновлено до ${version}`,
  platformSettingsUpdateFailed: (version: string): string => `Не удалось, откачено на ${version}`,
  // Прогон кончился ничем: CLI ответил «Already on X» и вышел с нулём.
  platformSettingsUpdateNoop: (version: string): string =>
    `Обновлять нечего — уже установлена ${version}`,
  // Потолок ожидания рестарта. Команда приходит АРГУМЕНТОМ — имя на диске.
  platformSettingsUpdateLost: (command: string): string =>
    `Панель не вернулась за 3 минуты — проверьте сервер: ${command}`,
  platformSettingsUpdateShowLog: 'Показать журнал',
  platformSettingsUpdateHideLog: 'Скрыть журнал',
  platformSettingsUpdateLogEmpty: 'Журнал пуст — обновление ещё ни разу не запускалось',

  platformSettingsUpdateAutoLabel: 'Автообновление',
  platformSettingsUpdateAutoHint: (from: string, to: string): string =>
    `Раз в сутки панель проверяет выпуски. Новая версия ставится ночью, ${from}–${to} по времени сервера, только когда нет деплоев и бэкапов. Панель и CMS-портал перезапускаются.`,
  platformSettingsUpdateAutoSaved: 'Настройка автообновления сохранена',
  platformSettingsUpdateAutoSaveFailed: 'Не удалось сохранить настройку автообновления',

  platformSettingsUpdateLastRun: (when: string, pair: string, how: string): string =>
    `Последнее обновление: ${when}, ${pair}, ${how}`,
  platformSettingsUpdateLastRunFailed: 'не удалось',
  platformSettingsUpdateTriggerAuto: 'автоматически',
  // Актора нет у прогонов, поднятых до появления поля, — тогда просто «вручную».
  platformSettingsUpdateTriggerManual: (actor: string | undefined): string =>
    actor ? `вручную, ${actor}` : 'вручную',

  /* ─── Бэкапы (backups.tsx) ──────────────────────────────────────── */

  platformBackupsTitle: 'Бэкапы',
  platformBackupsSubtitleManage: 'Снимки серверов в restic-репозитории и офлайн-копия базы панели.',
  platformBackupsSubtitleView:
    'Снимки серверов и офлайн-копия базы панели. Настройка доступна владельцу и администратору.',
  platformBackupsTabState: 'Состояние',
  platformBackupsTabSettings: 'Настройка',
  platformBackupsPredeploy: 'перед деплоем',
  platformBackupsAdminPassword: 'Пароль администратора',
  platformBackupsDone: 'Готово',

  // Баннер провалившегося восстановления.
  platformBackupsRestoreFailedAt: (date: string): string => `Восстановление от ${date}`,
  platformBackupsRestoreRolledBack: 'откатилось',
  platformBackupsRestoreFailedReason: (reason: string): string =>
    `: ${reason}. Панель продолжила работу на прежней базе (снимок`,
  platformBackupsRestoreFailedDetails: '). Подробности — journald и',
  platformBackupsDismiss: 'Понятно',
  platformBackupsDismissFailed: 'Не удалось скрыть сообщение',

  // Сводные тайлы.
  platformBackupsTileProtected: 'Под защитой',
  platformBackupsOfTotal: (part: number, total: number): string => `${part} из ${total}`,
  platformBackupsNoServersYet: 'серверов ещё нет',
  platformBackupsServersWithAgent: 'серверов с агентом',
  platformBackupsTileFreshness: 'Свежесть',
  platformBackupsNever: 'ни разу',
  platformBackupsNothingToMeasure: 'нечего измерять',
  platformBackupsWorstOfLayers: (layers: number): string => `худший из ${layers} слоёв`,
  platformBackupsTileSuccess: 'Успешность',
  platformBackupsWindowEmpty: (days: number): string => `за ${days} дней — пусто`,
  platformBackupsWindowSummary: (
    ok: number,
    total: number,
    days: number,
    truncated: boolean,
  ): string => `${ok} из ${total} за ${days} дней${truncated ? ' (окно неполное)' : ''}`,
  platformBackupsTileGrowth: 'Прирост',
  platformBackupsOverDays: (days: number): string => `за ${days} дней`,

  platformBackupsRunningNow: 'Сейчас выполняется',

  // Матрица «сервер × слой».
  platformBackupsMatrixTitle: 'Снимки серверов',
  platformBackupsMatrixHint:
    'Ночные снимки в restic-репозиторий сервера. Слоя два — панель и сайты, — и здоровье у них независимое.',
  platformBackupsColServer: 'Сервер',
  platformBackupsColLayerPlatform: 'Слой «панель»',
  platformBackupsColLayerSites: 'Слой «сайты»',
  platformBackupsNoServers: 'Серверов пока нет',
  platformBackupsAddServerLink: 'Добавьте сервер',
  platformBackupsNotConfigured: 'бэкапы не настроены',
  // не используется с 2026-09-06 (спека 2026-09-06-panel-ia, задача 4.1):
  // включение переехало кнопкой/пунктом «Настроить» прямо в строку матрицы,
  // ссылки на /servers для этого больше нет.
  platformBackupsEnableOn: 'Включаются кнопкой на',
  platformBackupsServersPageLink: 'странице серверов',
  platformBackupsEnableNeedsRights: 'Включить бэкап может владелец или администратор.',
  platformBackupsConfigureMenu: 'Настроить',
  platformBackupsServerActionsAria: (name: string): string => `Действия с бэкапами сервера ${name}`,
  platformBackupsSnapshotNow: 'Снять снимок сейчас',
  platformBackupsRestoreData: 'Восстановить данные…',
  platformBackupsPruneMenu: 'Prune по ретенции…',
  platformBackupsPruneTitle: (name: string): string => `Prune бэкапов «${name}»?`,
  /** `command` — `restic forget --prune`: команда приходит из разметки. */
  platformBackupsPruneHint: (command: string): string =>
    `Панель выполнит ${command}: снимки вне политики ретенции будут удалены из бакета безвозвратно. Последний успешный снимок защищён всегда.`,
  platformBackupsPruneConfirm: 'Выполнить prune',
  platformBackupsPruneFailed: (layer: string, reason: string): string =>
    `Prune (${layer}) не прошёл: ${reason}`,
  platformBackupsPruneDone: (layer: string, forgotten: number, kept: number): string =>
    `${layer}: удалено ${forgotten}, оставлено ${kept}`,
  platformBackupsSeePanelLog: 'см. лог панели',
  platformBackupsPruneRunFailed: 'Не удалось выполнить очистку',

  // Диалог гранулярного восстановления.
  platformBackupsRestoreTitle: (serverName: string): string =>
    `Восстановление данных из снимка «${serverName}»`,
  platformBackupsRestoreHintBefore: 'Данные проекта (',
  platformBackupsRestoreHintAfter:
    ') вернутся из restic-снимка. Ничего не удаляется — только создание и перезапись файлов.',
  platformBackupsSnapshotLabel: 'Снимок',
  platformBackupsSnapshotPlaceholder: 'Выберите снимок',
  platformBackupsOnlyPlatformSnapshots: 'Есть только снимки платформы — данных проектов в них нет',
  platformBackupsNoSnapshots: 'Снимков нет (или репозиторий недоступен)',
  platformBackupsHiddenPlatform: (count: number): string =>
    `Показаны снимки слоя сайтов. Снимков платформы скрыто: ${count} — данных проектов в них нет.`,
  platformBackupsProjectLabel: 'Проект',
  platformBackupsProjectPlaceholder: 'Проект этого сервера',
  platformBackupsSubpathLabel: 'Подпуть внутри shared/ (опционально)',
  platformBackupsSubpathPlaceholder: 'data/site.db — пусто = весь shared/',
  platformBackupsTargetServer: 'Целевой сервер',
  platformBackupsSourceSuffix: ' (источник)',
  platformBackupsTargetServerNote:
    'Проект должен быть уже задеплоен на целевой сервер — восстановление кладёт только данные, не код.',
  platformBackupsDryRun: 'Проверить (dry-run)',
  platformBackupsDryRunFirst: 'Сначала проверка — она ничего не двигает',
  platformBackupsDryRunFailed: 'Не удалось проверить восстановление',
  platformBackupsPlanWillWrite: 'Будет записано',
  platformBackupsPlanFiles: (bytes: string, created: number): string =>
    `файлов (${bytes}): создано ${created}, перезаписано`,
  platformBackupsPlanAtLeast: 'не меньше ',
  platformBackupsPlanNothingDeleted: '. Ничего не удаляется.',
  platformBackupsPlanLowerBoundBefore:
    'Точный счёт перезаписей недоступен: на цели старая базовая линия. Прогоните',
  platformBackupsPlanLowerBoundAfter: ', чтобы план считал их точно.',
  platformBackupsSymlinksBefore: 'В снимке',
  platformBackupsSymlinksAfter:
    'симлинк(ов) — восстановление откажется целиком, ссылку копировать от root нельзя. Сузьте подпуть, чтобы их обойти.',
  platformBackupsEnvFilesBefore: 'Среди них',
  platformBackupsEnvFilesAfter: 'файл(ов) окружения — секреты откатятся на значения из снимка.',
  platformBackupsRestorePasswordPlaceholder: 'Подтвердите: перезапись живых данных',
  platformBackupsRestore: 'Восстановить',
  platformBackupsRestoring: 'Восстановление…',
  platformBackupsRestoreQueued:
    'Восстановление поставлено в очередь — ход виден в «Сейчас выполняется»',
  platformBackupsRestoreStartFailed: 'Не удалось запустить восстановление',

  // Защита бакета.
  platformBackupsBucketTitle: 'Защита бакета',
  platformBackupsBucketHint:
    'Панель эти настройки не включает — они бакетные и частично необратимые. Но спросить бакет, включены ли они, она может.',
  platformBackupsBucketCheck: 'Проверить бакет',
  platformBackupsCheckVersioning: 'Версионирование',
  platformBackupsCheckObjectLock: 'Object Lock',
  platformBackupsCheckOn: 'включено',
  platformBackupsCheckOff: 'выключено',
  platformBackupsCheckUnknown: 'не ответил',
  platformBackupsBucketCheckFailed: (message: string): string =>
    `Не удалось спросить бакет: ${message}`,

  // Журналы.
  platformBackupsRunsTitle: 'Журнал прогонов',
  platformBackupsRunsHint: (limit: number): string => `Последние ${limit} прогонов бэкап-агента.`,
  platformBackupsAllServers: 'Все серверы',
  platformBackupsColDate: 'Дата',
  platformBackupsColLayer: 'Слой',
  platformBackupsColSnapshot: 'Снимок',
  platformBackupsColGrowth: 'Прирост',
  platformBackupsNoRuns: 'Прогонов ещё не было',
  // не используется с 2026-09-06 (спека 2026-09-06-panel-ia, финальное ревью):
  // пустое состояние журнала больше не зовёт на /servers — Wave 4 убрала
  // провижининг оттуда; теперь хинт указывает на матрицу этой же страницы,
  // см. platformBackupsEnableInMatrixHint.
  platformBackupsEnableBackupsOn: 'Включите бэкапы на',
  platformBackupsEnableInMatrixHint:
    'Включите бэкапы в матрице выше — кнопка «Включить бэкапы» в строке сервера.',
  platformBackupsErrorNoDetails: 'ошибка без деталей',
  platformBackupsRunFailedNote: (error: string, exitCode: number | string): string =>
    `${error} (exit ${exitCode})`,
  platformBackupsRestoreRunsTitle: 'Восстановления',
  platformBackupsRestoreRunsHint: 'История гранулярных восстановлений из restic-снимков.',
  platformBackupsColRestored: 'Что восстановили',
  platformBackupsColOutcome: 'Итог',
  platformBackupsToServer: (name: string): string => `на сервер ${name}`,
  platformBackupsFilesRestored: (files: number, bytes: string): string =>
    `${files} файл(ов), ${bytes}`,
  platformBackupsCreatedOverwritten: (created: number, overwritten: number): string =>
    `создано ${created}, перезаписано ${overwritten}`,
  platformBackupsFailure: 'провал',

  // Чек-лист секретов и их раскрытие.
  platformBackupsChecklistTitle: 'Что обязано лежать вне этого сервера',
  platformBackupsChecklistHintBefore:
    'Три секрета, без которых бэкапы есть, а восстановления не будет. Менеджер паролей,',
  platformBackupsChecklistNow: 'сейчас',
  platformBackupsChecklistHintAfter: ', а не потом.',
  platformBackupsPassphraseLabel: 'Пароль-фраза бэкапа',
  platformBackupsSecretPassphraseWhy:
    'ею шифруется офлайн-копия, и единственная копия самой фразы лежит в той самой базе, которую вы бэкапите. Погибнет сервер — погибнет фраза, а копия останется нерасшифруемой.',
  /** `envPath` — `/opt/frostdeploy/.env`: путь приходит из разметки. */
  platformBackupsSecretEncKeyName: (envPath: string): string => `ENCRYPTION_KEY из ${envPath}`,
  platformBackupsSecretEncKeyWhy:
    'им зашифрованы GitHub-токен, SSH-ключи серверов и переменные проектов внутри базы. Без него восстановленный бэкап расшифровать нечем.',
  platformBackupsSecretOwnerKeyName: 'Приватный ключ владельца',
  /** `sealedPath` — `meta/*.sealed`: раскладка внутри бакета, из разметки. */
  platformBackupsSecretOwnerKeyWhy: (sealedPath: string): string =>
    `им распечатываются ${sealedPath} из бакета — пароли restic-репозиториев, если хост погиб. Публичная половина живёт в панели ниже, приватная — только у вас.`,
  platformBackupsShowFirstTwo: 'Показать первые два',
  platformBackupsShowFirstTwoNote:
    'По паролю и с записью в журнал. Третий — приватный ключ — панель не знает и знать не должна.',
  platformBackupsSeeDocs: 'Подробно —',
  platformBackupsAnd: 'и',
  platformBackupsRevealTitle: 'Показать секреты восстановления',
  platformBackupsRevealHint:
    'Оба значения нужны, чтобы восстановиться, когда сервера уже нет. Скопируйте их в менеджер паролей — здесь они не хранятся и при закрытии окна забываются.',
  platformBackupsRevealAudited:
    'Показ записан в журнал безопасности с вашим именем — так же, как показ GitHub-токена или значения переменной.',
  platformBackupsRevealFailed: 'Не удалось раскрыть секреты',
  platformBackupsPassphraseMissing: 'не задана — офлайн-копия не настроена',
  platformBackupsEncKeyMissing: 'панель запущена без него — это отдельная авария',
  platformBackupsConfirmItsYou: 'Подтвердите, что это вы',
  platformBackupsCopyBoth: 'Скопировать оба',
  platformBackupsReveal: 'Показать',

  // Офлайн-копия панели.
  platformBackupsPanelRestoreTitle: 'Восстановить панель из офлайн-копии?',
  platformBackupsPanelRestoreHint:
    'Текущая база панели будет заменена копией целиком, после чего панель перезапустится. Действие необратимо.',
  platformBackupsCopyFrom: 'Копия от',
  platformBackupsCopySize: 'Размер',
  platformBackupsCopyObject: 'Объект',
  platformBackupsPanelOnlyBefore: 'Копия несёт',
  platformBackupsPanelOnlyStrong: 'только базу панели',
  platformBackupsPanelOnlyAfter:
    ': проекты, домены, пользователи, настройки. Файлы и базы сайтов сюда не входят — они в restic-снимках серверов, на вкладке «Состояние».',
  platformBackupsSameKeyBefore: 'Расшифровать её сможет только тот же',
  platformBackupsSameKeyAfter:
    ', что был при снятии. Если ключ другой — GitHub-токен, SSH-ключи серверов и переменные проектов останутся нечитаемыми.',
  platformBackupsConfirmWithPassword: 'Подтвердите текущим паролем',
  platformBackupsReplacePanelDb: 'Заменить базу панели',
  platformBackupsPanelRestoreStarted: 'Восстановление запущено. Панель перезапустится.',
  platformBackupsPanelRestoreFailed: 'Не удалось сохранить ключ',

  platformBackupsOfflineTitle: 'Офлайн-копия панели',
  platformBackupsOfflineHint:
    'Второе плечо, независимое от restic: база панели, зашифрованная пароль-фразой и распаковываемая без самой панели. Хранится 30 последних, автоматически — раз в сутки.',
  platformBackupsConfigured: 'настроено',
  platformBackupsUnconfigured: 'не настроено',
  platformBackupsMakeCopy: 'Снять копию',
  platformBackupsColCopy: 'Копия',
  platformBackupsColAction: 'Действие',
  platformBackupsNoCopies: 'Копий пока нет',
  platformBackupsNoCopiesHint: 'Первая появится в течение суток — или снимите её кнопкой выше',
  platformBackupsRestoreEllipsis: 'Восстановить…',
  platformBackupsStorageSection: 'Хранилище и доступ',
  platformBackupsNotFilled: 'не заполнено',
  platformBackupsEndpoint: 'S3 endpoint',
  platformBackupsEndpointPlaceholder: 'https://s3.cloud.ru',
  platformBackupsRegion: 'Регион',
  platformBackupsRegionCloudRu: 'Cloud.ru —',
  platformBackupsRegionYandex: ', Yandex —',
  platformBackupsRegionTimeweb: ', Timeweb —',
  platformBackupsBucket: 'Bucket',
  platformBackupsAccessKey: 'Access Key',
  platformBackupsSecretKey: 'Secret Key',
  platformBackupsPassphrasePlaceholder: 'минимум 16 символов',
  platformBackupsPassphraseNote:
    'Единственная копия фразы лежит в той самой базе, которую она шифрует, — см. чек-лист наверху вкладки.',
  platformBackupsTestConnection: 'Проверить подключение',
  platformBackupsStorageOk: 'Подключение к хранилищу работает',
  platformBackupsStorageFailed: (error: string | undefined): string =>
    `Не удалось подключиться: ${error}`,
  platformBackupsStorageTestFailed: 'Не удалось проверить подключение',
  platformBackupsConfigSaved: 'Настройки бэкапов сохранены',
  platformBackupsConfigSaveFailed: 'Не удалось сохранить настройки бэкапа',
  platformBackupsCopyCreated: 'Копия создана и выгружена',
  platformBackupsCopyCreateFailed: 'Не удалось создать офлайн-копию',

  // Ключ владельца.
  platformBackupsOwnerKeyTitle: 'Ключ владельца',
  platformBackupsOwnerKeyHint:
    'Запечатанные копии паролей (restic-репозиториев и пароль-фразы) лежат в самих бакетах — погибший сервер больше не уносит с собой ключи от собственных бэкапов.',
  platformBackupsKeySet: 'ключ задан',
  platformBackupsKeyMissing: 'ключа нет',
  platformBackupsPublicKeyLabel: 'Публичный ключ (64 hex)',
  /** `command` — `fd-unseal --gen-key`: имя утилиты приходит из разметки. */
  platformBackupsPublicKeyPlaceholder: (command: string): string =>
    `сгенерируйте пару офлайн: ${command}`,
  platformBackupsGenPairBefore: 'Пару генерируйте',
  platformBackupsOffline: 'офлайн',
  platformBackupsGenPairColon: ':',
  platformBackupsGenPairAfter:
    '(из релизного бандла, на своём ноутбуке). Сюда — только публичная половина; приватная идёт в менеджер паролей, пункт 3 чек-листа наверху.',
  platformBackupsSealNow: 'Запечатать пароли в бакеты',
  platformBackupsSealed: (targets: string): string => `Запечатано: ${targets}`,
  platformBackupsSealSkipped: (targets: string): string => `Пропущено: ${targets}`,
  platformBackupsSealFailed: 'Не удалось запечатать пароли',
  platformBackupsOwnerKeySaved: 'Ключ владельца сохранён',
  platformBackupsOwnerKeyCleared: 'Ключ владельца очищен',
  platformBackupsOwnerKeySaveFailed: 'Не удалось сохранить ключ владельца',

  // Наблюдение и алерты.
  platformBackupsMonitoringTitle: 'Наблюдение и алерты',
  platformBackupsMonitoringHint:
    'Алерты на тишину: панель замечает не пришедший бэкап и протухший drill сама, а внешний watchdog замечает умершую панель.',
  platformBackupsDeadmanUrl: 'Дедман-пинг URL',
  platformBackupsDeadmanPlaceholder: 'https://hc-ping.com/…',
  platformBackupsDeadmanNote:
    'Панель дёргает URL после каждого здорового цикла. Настройте на healthchecks.io-подобном сервисе алерт на тишину — молчание панели и есть сигнал.',
  platformBackupsAlertWebhook: 'Webhook алертов',
  platformBackupsAlertWebhookPlaceholder: 'https://api.telegram.org/bot…/sendMessage?…',
  platformBackupsAlertWebhookNote:
    'Сюда панель шлёт тревоги со вкладки «Состояние». Пустое поле — выключено.',
  platformBackupsTestChannels: 'Проверить каналы',
  platformBackupsTestChannelsHint: 'Послать пробное сообщение в настроенные каналы',
  platformBackupsDeadmanOk: 'дедман ✓',
  platformBackupsDeadmanBad: 'дедман ✗ (не ответил)',
  platformBackupsWebhookOk: 'вебхук ✓',
  platformBackupsWebhookBad: 'вебхук ✗ (не ответил)',
  platformBackupsTestMessage: (parts: string): string => `Пробное сообщение: ${parts}`,
  platformBackupsTestSent: (text: string): string => `${text} — проверь, что оно пришло`,
  platformBackupsAlertTestFailed: 'Не удалось отправить тестовый алерт',
  platformBackupsAlertsSaved: 'Настройки алертов сохранены',
  platformBackupsAlertsSaveFailed: 'Не удалось сохранить настройки алертов',
  platformBackupsIssueToken: 'Выпустить watchdog-токен',
  platformBackupsTokenIssueFailed: 'Не удалось выдать токен',
  platformBackupsTokenIssuedTitle: 'Watchdog-токен выпущен',
  platformBackupsTokenIssuedHint:
    'Токен показывается ровно один раз — панель хранит только его хэш. Повторный выпуск делает этот токен недействительным.',
  platformBackupsTokenCheckLabel: 'Готовая проверка для внешнего watchdog (cron вне этого хоста)',
  platformBackupsCopyToken: 'Скопировать токен',
  platformBackupsWhitelistWarning:
    'Включён IP-whitelist панели: внесите IP внешнего watchdog в список (Безопасность → IP-whitelist), иначе он не достучится до health-эндпоинта. Подробно —',

  // Ретенция.
  platformBackupsRetentionTitle: 'Ретенция снимков',
  platformBackupsRetentionHint:
    'GFS-политика восходящих снимков; лишнее вычищает еженедельный prune панели. Последний успешный снимок защищён всегда.',
  platformBackupsKeepLast: 'новейших вне сетки',
  platformBackupsKeepDaily: 'суточных',
  platformBackupsKeepMonthly: 'месячных',
  platformBackupsKeepYearly: 'годовых',
  platformBackupsKeepPredeploy: 'дней для predeploy',
  platformBackupsPruneManual:
    'Запустить prune вручную — меню в строке сервера на вкладке «Состояние».',

  // Подсказка «Как устроены бэкапы».
  platformBackupsHowTitle: 'Как устроены бэкапы',
  platformBackupsHowResticLead: 'Снимки серверов (restic)',
  platformBackupsHowResticText:
    '— основной контур. На каждом сервере агент ночью снимает согласованные снимки: базу панели, портал, базы и загрузки сайтов, сертификаты Caddy — и льёт их в отдельный бакет этого сервера. Включаются кнопкой «Включить бэкапы» на странице серверов; перед каждым деплоем дополнительно снимается predeploy-снимок.',
  platformBackupsHowOfflineLead: 'Офлайн-копия панели',
  platformBackupsHowOfflineText:
    '— независимое второе плечо: зашифрованный пароль-фразой блоб базы панели, восстанавливаемый без restic и без самой панели.',
  platformBackupsHowRetention:
    'Ретенция серверных снимков — GFS-политика, prune раз в неделю панелью; проверка восстановимости — ежедневный restore-drill.',
  platformBackupsHowEncryption:
    'Офлайн-копия шифруется на стороне панели пароль-фразой (AES-256-GCM) до отправки в хранилище; restic шифрует снимки паролем репозитория.',

  /* ─── О программе (about.tsx) ───────────────────────────────────── */

  platformAboutTitle: 'О программе',
  platformAboutSubtitle: 'Версия, исходники и связь с автором',

  /** Ссылка-подсказка под версией: Node/ОС/uptime переехали на «Платформу». */
  platformAboutServerFactsHint: 'Node, ОС и uptime сервера панели —',
  // не используется с 2026-09-06 (Node ушёл на «Платформу», settings-server-section.tsx),
  // оставлен до ревизии словаря
  platformAboutNodeLabel: 'Node',
  // не используется с 2026-09-06 (ОС ушла на «Платформу», settings-server-section.tsx),
  // оставлен до ревизии словаря
  platformAboutPlatformLabel: 'Платформа',

  platformAboutProjectTitle: 'Проект',
  platformAboutProjectText:
    'Self-hosted платформа деплоя: сайты клиентов на своём сервере, атомарные релизы, домены и HTTPS — без Docker. Рядом — CMS-портал, в котором клиенты правят контент своих сайтов сами.',

  platformAboutLinksTitle: 'Ссылки',
  platformAboutLinkRepo: 'Исходники на GitHub',
  platformAboutLinkRepoHint: 'Код платформы, документация и релизы',
  platformAboutLinkSite: 'Сайт продукта',
  platformAboutLinkSiteHint: 'Обзор, документация и живая витрина панели',
  platformAboutLinkTemplate: 'Шаблон сайтов',
  platformAboutLinkTemplateHint: 'Astro-стартер, из которого платформа собирает сайты клиентов',

  platformAboutContactsTitle: 'Автор',
  platformAboutContactsText: 'Вопросы, предложения и разбор проблем — в любой из этих каналов.',
  /** Подвал страницы. Имя продукта приезжает аргументом — оно живёт в `@fd/shared`. */
  platformAboutFooter: (brand: string): string =>
    `${brand} — self-hosted платформа. Панель, порталы и сайты работают на ваших серверах: данные никуда не уходят.`,
} as const;
