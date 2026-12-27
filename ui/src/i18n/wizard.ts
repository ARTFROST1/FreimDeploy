/**
 * Мастер создания проекта: `new-project.tsx`, `not-found.tsx`.
 *
 * Правила и языковой стиль — в шапке `ui/src/i18n/index.ts`. Ключи этой зоны
 * начинаются с её имени: словарь склеивается ПЛОСКО, и одинаковый ключ в двух
 * модулях молча перекрыл бы соседа.
 *
 * **Почему у мастера так много ключей на один экран.** Половина подписей здесь
 * — не украшение, а объяснение того, чего человек ещё не видел: почему у
 * воркера нет порта, откуда взялась команда сборки, что произойдёт с доменом
 * после «Создать». Мастер — единственное место, где решение принимают ДО
 * первого деплоя, то есть до того, как ошибку станет видно.
 *
 * Чего здесь НЕТ: `frostdeploy.json`. Имя файла-контракта в репозитории
 * клиента осталось литералом в JSX — и в бейдже «из frostdeploy.json», и в
 * подсказке шага «Репозиторий», где оно печатается моноширинным. Фразы вокруг
 * него разрезаны ровно по границе имени: перевести имя значит сломать деплой
 * (см. рамку в `AGENTS.md`). По той же причине здесь нет `package.json`,
 * `apps/frontend`, `npm run build` и прочих образцов значений — их не читают,
 * их копируют.
 */
export const wizard = {
  /* ---------- оболочка ---------- */

  // Первый сегмент крошек назван так же, как пункт бокового меню: «Dashboard»
  // не существовало нигде, кроме этой строки.
  wizardBreadcrumb: 'Обзор / Новый проект',
  wizardPageTitle: 'Новый проект',
  wizardNext: 'Далее',
  wizardBack: 'Назад',
  wizardSubmit: 'Создать проект',

  /* ---------- полоса шагов ---------- */

  wizardStepRepo: 'Репозиторий',
  wizardStepConfig: 'Настройки',
  wizardStepServices: 'Сервисы',
  wizardStepEnv: 'Переменные',
  wizardStepReview: 'Обзор',

  /* ---------- шаг 1: репозиторий ---------- */

  wizardRepoTitle: 'Репозиторий',
  wizardRepoSubtitle: 'Укажите GitHub-репозиторий для деплоя',
  wizardRepoLabel: 'Репозиторий',
  wizardRepoSearchPlaceholder: 'Поиск по репозиториям или вставьте URL',
  wizardRepoEmpty: 'Ничего не найдено — вставьте URL репозитория',
  wizardBranchLabel: 'Ветка',
  wizardBranchSearchPlaceholder: 'Поиск по веткам или введите имя',
  wizardBranchEmpty: 'Ветка не найдена — введите имя вручную',

  /* ---------- шаг 1: памятка «что нужно для деплоя» ---------- */

  wizardHelpTitle: 'Что нужно для деплоя сайта',
  // Разрыв на границе `frostdeploy.json` — имя файла остаётся в JSX.
  wizardHelpConfigLead: 'В корне репозитория должен лежать файл',
  wizardHelpConfigTail:
    '— он говорит, как собирать сайт (тип, команда сборки). Примеры — в документации проекта.',
  wizardHelpStaticTerm: 'Статика',
  wizardHelpStaticTail: '(обычный сайт-файлы, напр. Astro static): порт не нужен, отдаёт Caddy.',
  wizardHelpNodeTerm: 'Node',
  wizardHelpNodeTail:
    '(API, серверный рендер, гибрид): панель сама выделит порт и запустит процесс.',
  wizardHelpSecretsLead: 'Секреты (ключи, токены) добавляй на шаге',
  wizardHelpSecretsTail: '— они шифруются, в репозиторий их класть не нужно.',
  wizardHelpAtomic:
    'Собирается всё на целевом сервере; живой сайт при этом не трогается до готовности.',

  /* ---------- шаг 1: разбор репозитория ---------- */

  wizardDetecting: 'Определяем фреймворк…',
  wizardDetectFailedTitle: 'Не удалось прочитать репозиторий',
  // Начинается с имени файла — оно остаётся литералом перед этой строкой.
  wizardConfigWarningTitle:
    'в репозитории не прошёл проверку — деплой отклонит его с этой же ошибкой',
  wizardNothingDetectedLead: 'Не нашли ни',
  wizardNothingDetectedTail:
    ', ни конфигов фреймворков — возможно, приложение лежит в подкаталоге. Укажите Root directory.',

  /* ---------- шаг 1: тип проекта и фреймворк ---------- */

  wizardProjectTypeLabel: 'Тип проекта',
  wizardDetectedAuto: 'Определено автоматически',
  wizardTypeUnknown: 'Не определён — выберите сами',
  wizardWorkerToggle: 'Фоновый процесс (worker)',
  wizardFrameworkLabel: 'Фреймворк',
  wizardFrameworkPlaceholder: 'Выберите фреймворк',
  // Термины этапов CI остаются английскими — решение владельца, они читаются
  // как родные в логах деплоя.
  wizardBuildTerm: 'Build:',
  wizardStartTerm: 'Start:',
  wizardCommandsEditable: 'Команды сборки и запуска можно изменить на шаге «Настройки».',

  /* ---------- шаг 1: почему списка нет ---------- */

  // Пустая выпадашка без объяснения читается как «репозиториев не осталось»,
  // а причина всегда одна из двух и обе исправимы.
  wizardReposNoteNoApp: 'GitHub App не установлен — список репозиториев недоступен, вставьте URL',
  wizardReposNoteFailed: 'Не удалось получить список репозиториев — вставьте URL',
  wizardBranchesFetchFailed: 'Не удалось получить список веток',
  wizardDetectFallbackError: 'Не удалось определить фреймворк',
  /** Причину сервера называем прямо в выпадашке, а не прячем за «недоступно». */
  wizardBranchesUnavailable: (reason: string): string =>
    `Список веток недоступен (${reason}) — введите имя вручную`,
  wizardBranchesFallbackHint: (reason: string): string =>
    `Не удалось получить список веток — введите вручную (${reason})`,

  /* ---------- шаг 2: настройки проекта ---------- */

  wizardConfigTitle: 'Настройки проекта',
  wizardConfigSubtitle: 'Проверьте и скорректируйте параметры',
  wizardProjectNameLabel: 'Имя проекта',
  wizardProjectNameHint: 'Строчные буквы, цифры и дефисы',
  wizardServerLabel: 'Сервер',
  wizardServerPlaceholder: 'Выберите сервер',
  wizardServerHint: 'Проект будет задеплоен на этот сервер',
  wizardDomainLabel: 'Домен (необязательно)',
  wizardDomainHint:
    'Свой домен можно задать сразу — он добавится к адресу платформы, а не заменит его. Записи в DNS и состояние сертификата покажет вкладка «Домен» проекта; пусто — останется только адрес платформы.',
  wizardBuildCmdLabel: 'Команда сборки',
  wizardStartCmdLabel: 'Команда запуска',
  wizardPortLabel: 'Порт',
  wizardPortHint: 'Назначается автоматически',
  wizardRootDirLabel: 'Root Directory',
  // Речь интерфейса русская; по-английски остаётся только сам термин в подписи
  // поля выше.
  wizardRootDirPlaceholder: 'Пусто — корень репозитория',
  wizardRootDirHintLead: 'Укажите, если приложение лежит в подкаталоге (например',
  wizardRootDirHintTail: '). Нужно для монорепозиториев.',

  /* ---------- шаг 2: guest-сервер (режим похоронен, экран остался) ---------- */

  wizardGuestDocrootLabel: 'Папка публикации на сервере (docroot)',
  wizardGuestWord: 'гость',
  wizardGuestUnknownPanel: 'чужая панель',
  wizardGuestDocrootHint: (panel: string): string =>
    `-сервер (${panel}). Собранный сайт будет выложен сюда через rsync — эту папку уже отдаёт веб-сервер хостера. Панель не трогает его конфиг, порты и файрвол. Путь узнаёшь у хостера/в его панели для нужного домена.`,
  wizardGuestDocrootLead: 'Это',

  /* ---------- шаг «Переменные» ---------- */

  wizardEnvTitle: 'Переменные окружения',
  wizardEnvSubtitle: 'Добавьте переменные окружения для вашего приложения (опционально)',

  /* ---------- шаг «Обнаружены сервисы» ---------- */

  wizardServicesTitle: 'Обнаружены сервисы',
  wizardServicesSubtitle:
    'В репозитории найдено несколько сервисов. Первый станет самим проектом, остальные будут созданы вместе с ним — снимите галочку, если сервис не нужен.',
  wizardServicesPrimaryNote: '(этот проект)',
  wizardOutputDirLabel: 'Output Directory',
  /** Настоящая коллизия имён развелась суффиксом — сказать это прямо в строке. */
  wizardServiceRenamed: (original: string): string =>
    `переименовано из «${original}» — имя занято другим сервисом`,

  /* ---------- шаг «Обзор» ---------- */

  wizardReviewTitle: 'Обзор',
  wizardReviewSubtitle: 'Проверьте параметры перед созданием проекта',
  wizardReviewType: 'Тип',
  wizardReviewDomain: 'Домен',
  wizardReviewPublishDir: 'Папка публикации',
  wizardReviewExtraServices: 'Дополнительные сервисы',
  wizardDomainPlatformOnly: 'только адрес платформы',
  wizardEnvEmptyKey: '(пусто)',
  wizardEnvCount: (count: number): string => `${count} шт.`,

  wizardDatabaseLabel: 'Создать PostgreSQL до первого деплоя',
  wizardDatabaseHint:
    'Выберите, если приложению нужна новая база. Панель создаст её на выбранном сервере и передаст секретный DATABASE_URL всем сервисам. На чистом сервере может понадобиться подготовка PostgreSQL администратором.',
  wizardDatabaseExternalHint:
    'В окружении уже есть DATABASE_URL: подключение будет сохранено. Для новой управляемой базы сначала удалите эту переменную. Импорт старого URL не переносит данные базы.',
  wizardDatabaseReview: 'Создать перед запуском приложения',
  wizardDatabasePreparing: 'Настраиваем проект и PostgreSQL…',

  /* ---------- исходы создания ---------- */

  wizardCreatedDeployStarted: 'Проект создан — деплой запущен',
  wizardCreatedNoDeploy: 'Проект создан, но деплой не запустился — проверьте репозиторий и токен',
  wizardCreateFailed: 'Не удалось создать проект',
  // Заглушка `mutationErrorText`: отказы `POST /api/projects` предметны почти
  // всегда, и молчание здесь оставляло владельца на последнем шаге мастера без
  // подсказки, какое поле чинить (инвариант 12).
  wizardServerRefused: 'Сервер отказал без объяснения',
  wizardPartialFailure:
    'Проект создан, но не всё удалось настроить — откройте проект и попробуйте снова',
  wizardPartialFailureFallback: 'Не удалось завершить настройку проекта',

  /* ---------- not-found.tsx ---------- */

  wizardNotFoundTitle: 'Страница не найдена',
  wizardNotFoundHint: 'Проверьте адрес или вернитесь на главную',
  wizardNotFoundHome: 'На главную',
} as const;
