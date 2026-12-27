/**
 * Онбординг GitHub: экран `/welcome/github` и баннер дашборда после «Позже».
 *
 * Правила и языковой стиль — в шапке `ui/src/i18n/index.ts`. Ключи этой зоны
 * начинаются с её имени: словарь склеивается ПЛОСКО, и одинаковый ключ в двух
 * модулях молча перекрыл бы соседа.
 *
 * Спека 2026-09-06: GitHub уходит из мастера совсем, и панель, уже открытая на
 * своём домене, сама предлагает подключить GitHub App первым делом — этот
 * модуль несёт подписи именно этого разговора, а не настроек `/settings/github`
 * (те остаются в `platform.ts` — они переживают этот экран).
 *
 * Чего здесь нет: образец `ghp_…` (значение, которое копируют, а не читают)
 * остаётся литералом в `welcome-github.tsx` — так же, как `frostdeploy.json` в
 * `platform.ts` остаётся в разметке (см. правило там же).
 */
export const onboarding = {
  onboardingGithubTitle: 'Подключите GitHub',
  onboardingGithubLead:
    'Панель берёт код ваших сайтов из репозиториев. Самый простой способ — установить GitHub App: одно приложение на все репозитории, вебхуки для автодеплоя настраиваются сами.',
  onboardingInstallApp: 'Установить GitHub App',
  onboardingAppCreatedInstall:
    'Приложение создано — осталось установить его в ваш аккаунт или организацию',
  onboardingNotOnDomainTitle: 'GitHub App подключается только с адреса панели',
  onboardingNotOnDomainLead: 'Направьте DNS на этот сервер и откройте панель по адресу:',
  onboardingPatToggle: 'Не получается? Ввести токен вручную',
  onboardingPatLabel: 'Personal Access Token',
  onboardingPatHint:
    'Fine-grained токен с правом Contents на нужные репозитории. Проверяется у GitHub при сохранении.',
  onboardingPatSave: 'Сохранить токен',
  onboardingLater: 'Позже',
  onboardingDoneTitle: 'GitHub подключён',
  onboardingDoneByApp:
    'Приложение установлено. Проверьте, какие репозитории ему доступны, и создайте первый проект.',
  onboardingDoneByPat: 'Токен сохранён. Можно создавать первый проект.',
  onboardingCreateProject: 'Создать первый проект',
  onboardingGoHome: 'На главную',
  onboardingRequestedTitle: 'Запрос отправлен администратору организации',
  onboardingRequestedLead: 'Вернитесь сюда, когда установку подтвердят.',
  onboardingCheckAgain: 'Проверить снова',
  onboardingOwnerOnly: 'Подключить GitHub может только владелец панели',
  onboardingCheckAccess: 'Проверить доступ',
  onboardingBannerTitle: 'GitHub не подключён',
  onboardingBannerLead: 'Без него панель не видит репозитории и не сможет собрать сайт.',
  onboardingBannerAction: 'Подключить',

  /* ─── Фикс-раунд 1 (ревью task-6): ошибка загрузки, домен ещё не задан,
     честные тексты отказов вместо чужих подписей настроек ────────────── */

  onboardingLoadErrorTitle: 'Не удалось загрузить состояние',
  onboardingLoadErrorLead:
    'Панель не смогла получить статус GitHub или настройки. Проверьте соединение и попробуйте ещё раз.',
  // Установка с голым IP (сценарий 2 спеки, вариант без домена вовсе):
  // `admin_domain` не пишется мастером, если домена не было — это НЕ то же
  // самое, что «панель открыта не с адреса домена» (там домен есть, просто
  // браузер смотрит на другой адрес).
  onboardingNoDomainTitle: 'Домен панели ещё не задан',
  onboardingNoDomainLead:
    'GitHub App подключается только по адресу панели. Задайте домен в настройках, чтобы продолжить — PAT ниже можно использовать уже сейчас.',
  onboardingOpenSettings: 'Открыть настройки',
  onboardingDismissFailed: 'Не удалось отложить подключение GitHub',
  onboardingCheckAgainFailed: 'Не удалось проверить статус установки',
} as const;
