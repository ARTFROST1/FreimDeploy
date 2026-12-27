/**
 * «Автодеплой по git push» глазами страницы проекта (ROADMAP §3.25).
 *
 * Живой прогон показал то, что UI прятал: при установленном GitHub App
 * автодеплою НЕ нужен ни секрет проекта, ни вручную созданный вебхук на
 * репозитории. У App один вебхук на всё приложение (GitHub заводит его сам
 * при регистрации через манифест, `hook_attributes.url` →
 * `POST /api/webhooks/github-app`), а список кандидатов на деплой —
 * `getAutoDeployProjects(db)`, отфильтрованный ТОЛЬКО по `autoDeploy = true`.
 * Проверено на стенде: проект с `webhook_secret IS NULL` и нулём вебхуков на
 * репозитории задеплоился по пушу, `triggered_by=webhook`, за 8.8 с.
 *
 * Отсюда два правила этого хелпера:
 *
 * 1. Описание — про СОХРАНЁННОЕ `project.autoDeploy`, а не про положение
 *    тумблера. На этом сгорела QA F-1: карточка рапортовала «Включён», пока
 *    в базе лежал `0`, а вебхук отвечал неотличимым `401`. Вебхук стреляет по
 *    тому, что в базе, — значит и текст обязан говорить про базу.
 * 2. `appInstalled` — признак ПЛАТФОРМЫ (`GET /api/settings/github-status` →
 *    `app.installed`), а не конкретного репозитория. С ROADMAP §3.35 покрытие
 *    КОНКРЕТНОГО репозитория тоже приезжает — отдельным ленивым маршрутом
 *    `GET /api/projects/:id/github-app-coverage`, — и это ТРЕТЬЕ состояние, а
 *    не второе: маршрут отвечает мягко, `covers: null` значит «выяснить не
 *    удалось» (GitHub недоступен, ключ отозван). Слить «не знаем» с «точно не
 *    покрывает» значило бы соврать владельцу про автодеплой в обе стороны:
 *    сказать «доставит», когда репозиторий вне установки, или «не доставит»,
 *    когда мы просто не дозвонились. Поэтому `RepoCoverage` — тройка.
 */

/** Чем доставляется пуш до панели. */
export type AutoDeployTransport = 'app' | 'secret' | 'none';

/**
 * Покрывает ли установленный GitHub App ЭТОТ репозиторий.
 * `unknown` — и «ещё не спросили», и «сервер не смог выяснить»: для текста это
 * одно и то же состояние, а для правды — единственное честное.
 */
export type RepoCoverage = 'covered' | 'uncovered' | 'unknown';

/** Ответ `GET /api/projects/:id/github-app-coverage` → `RepoCoverage`. */
export function repoCoverage(
  response: { covers: boolean | null } | null | undefined,
): RepoCoverage {
  if (!response) return 'unknown';
  if (response.covers === true) return 'covered';
  if (response.covers === false) return 'uncovered';
  return 'unknown';
}

export interface AutoDeploySource {
  /** Сохранённое значение из `GET /api/projects/:id`. */
  autoDeploy: boolean;
  /** Ветка проекта — та, за которой следит вебхук, если своя не задана. */
  branch: string;
  repoUrl: string;
  hasWebhookSecret: boolean;
  /** `app.installed` из `/api/settings/github-status`. */
  appInstalled: boolean;
  /**
   * Покрытие ИМЕННО этого репозитория. Не задано — `unknown`: панель из dist
   * может оказаться новее бэкенда, у которого маршрута ещё нет.
   */
  coverage?: RepoCoverage;
}

export interface AutoDeploySummary {
  enabled: boolean;
  transport: AutoDeployTransport;
  /** Главная строка: что сейчас в базе. */
  description: string;
  /** Вторая строка: чем доставляется пуш или чего не хватает. */
  hint: string | null;
  /** Включён, а доставлять пуш нечем — единственный по-настоящему тревожный исход. */
  warn: boolean;
}

/**
 * Строгая проверка хоста, а не подстрока: `github.com.evil.tld` — чужой домен,
 * и App его не покрывает.
 */
export function isGithubRepo(repoUrl: string): boolean {
  const url = repoUrl.trim();
  return /^(https?:\/\/)?([^/@\s]+@)?github\.com([/:]|$)/i.test(url);
}

export function autoDeployTransport(
  source: Pick<AutoDeploySource, 'repoUrl' | 'hasWebhookSecret' | 'appInstalled' | 'coverage'>,
): AutoDeployTransport {
  // App впереди секрета: он не требует настраивать вообще ничего, поэтому
  // именно он определяет, что владелец увидит как «работает само». Но
  // ДОКАЗАННОЕ отсутствие покрытия его из этой роли выбивает: у репозитория
  // вне установки общий вебхук приложения не сработает, и если рядом лежит
  // секрет — доставляет именно он. `unknown` App не выбивает: мы просто не
  // знаем, и текст об этом скажет отдельно.
  const appApplies =
    source.appInstalled &&
    isGithubRepo(source.repoUrl) &&
    (source.coverage ?? 'unknown') !== 'uncovered';
  if (appApplies) return 'app';
  if (source.hasWebhookSecret) return 'secret';
  return 'none';
}

export function summarizeAutoDeploy(source: AutoDeploySource): AutoDeploySummary {
  const transport = autoDeployTransport(source);
  const coverage = source.coverage ?? 'unknown';
  const branch = source.branch.trim();
  const branchLabel = branch ? `«${branch}»` : 'отслеживаемую ветку';

  const description = source.autoDeploy
    ? `Включён — пуш в ${branchLabel} ставит деплой автоматически.`
    : 'Выключен — деплой запускается только вручную.';

  /**
   * Про App говорим ровно то, что знаем. До §3.35 здесь стояло «GitHub App
   * установлен» — правда о ПЛАТФОРМЕ, которую владелец читал как обещание про
   * СВОЙ репозиторий; на установке, где выбраны не все репозитории, это обещание
   * ложное. Теперь три формулировки на три состояния, и «выяснить не удалось»
   * не выдаётся ни за «покрывает», ни за «не покрывает».
   */
  const appLine =
    coverage === 'covered'
      ? 'GitHub App покрывает этот репозиторий'
      : 'GitHub App установлен, но покрывает ли он этот репозиторий — выяснить не удалось';

  let hint: string | null;
  if (source.autoDeploy) {
    hint =
      transport === 'app'
        ? `${appLine} — отдельный секрет проекта в этом пути не нужен.`
        : transport === 'secret'
          ? coverage === 'uncovered'
            ? 'Этот репозиторий в установку GitHub App не входит — пуш доставляет вебхук репозитория с выданным секретом.'
            : 'Доставляет вебхук репозитория с выданным секретом.'
          : coverage === 'uncovered'
            ? 'Доставить пуш нечем: этот репозиторий не входит в установку GitHub App. Добавьте его в установку или выдайте секрет вебхука в настройках проекта.'
            : 'Доставить пуш нечем: установите GitHub App или выдайте секрет вебхука в настройках проекта.';
  } else {
    hint =
      transport === 'app'
        ? `${appLine} — ни секрет, ни вебхук на репозитории не нужны.`
        : transport === 'secret'
          ? 'Секрет вебхука уже выдан — достаточно включить.'
          : coverage === 'uncovered'
            ? 'Этот репозиторий не входит в установку GitHub App — понадобится добавить его туда либо выдать секрет вебхука в настройках проекта.'
            : 'Понадобится установленный GitHub App либо секрет вебхука — оба в настройках проекта.';
  }

  return {
    enabled: source.autoDeploy,
    transport,
    description,
    hint,
    // Тревожно только доказанное «доставлять нечем». «Не выяснили покрытие» —
    // не повод красить карточку: пуш, скорее всего, доедет, а жёлтый на пустом
    // месте обесценивает жёлтый там, где он заслужен.
    warn: source.autoDeploy && transport === 'none',
  };
}
