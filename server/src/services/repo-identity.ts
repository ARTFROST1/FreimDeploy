import { eq } from 'drizzle-orm';
import { projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import { canonicalGithubRepo } from './github-app-service.js';

/**
 * ЛИЧНОСТЬ РЕПОЗИТОРИЯ, А НЕ ЕГО ИМЯ (§4.3).
 *
 * Автодеплой с самого начала сверял пуш с проектом по имени репозитория:
 * `repository.full_name` из payload'а против `projects.repo_url`. Имя у
 * GitHub не постоянно — перенос на другой аккаунт и переименование меняют его
 * молча. Хуже того, отказ получается бесшумным: GitHub держит вечный редирект,
 * поэтому `git fetch` по старому URL продолжает работать, ручные деплои идут
 * зелёными, и единственный признак беды — строка `queued nothing` в journald,
 * которую никто не читает, пока не начал чинить. Живой инцидент: проект
 * les-mubles, репозиторий переехал с `ARTFROST1` на `rts696`, двенадцать дней
 * тишины (08–19.09.2026).
 *
 * Числовой id репозитория перенос и переименование переживает. Этот модуль —
 * то место, где панель признаёт «это тот же самый репозиторий, просто зовётся
 * иначе», и приводит `repo_url` в соответствие.
 *
 * Модуль намеренно НЕ пишет ни в журнал, ни в аудит: у двух его вызывающих
 * (промах вебхука и догоняющий засев при старте) разный актор, разный ip и
 * разная формулировка события. Он отвечает только на вопрос «что изменилось»,
 * а рассказывает об этом тот, кто позвал.
 */

/** Репозиторий, каким его СЕЙЧАС называет GitHub. */
export interface RepoIdentity {
  /** Числовой id — то, что не меняется. */
  repoId: number;
  /** Актуальное `owner/repo`. */
  fullName: string;
}

/** Один вылеченный проект — ровно то, что нужно сказать в журнал и аудит. */
export interface HealedRepoUrl {
  id: string;
  name: string;
  from: string;
  to: string;
}

export interface HealResult {
  /** Проекты с этим id — уже с ОБНОВЛЁННЫМ `repoUrl` в возвращённых строках. */
  projects: (typeof projects.$inferSelect)[];
  /** Подмножество `projects`, которым имя действительно поменяли. */
  healed: HealedRepoUrl[];
}

/**
 * Строгая форма `owner/repo`, которую мы согласны подставить в `repo_url`.
 *
 * `canonicalGithubRepo` ниже отвечает на вопрос «сравнимо ли это с нашим
 * репозиторием», и для СРАВНЕНИЯ его вольности безобидны. Здесь же значение
 * уезжает в колонку, откуда его возьмёт `git clone`, — и вольность перестаёт
 * быть безобидной. Белый список символов и ровно один слэш отсекают и
 * `../`-трюки, и пробелы, и пустые половины. Второй рубеж (`validateRepoUrl`
 * в `pipeline/git.ts`) остаётся на месте, но полагаться на него одного значило
 * бы записать мусор в базу и узнать об этом на деплое.
 */
const FULL_NAME_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** URL, который панель хранит для репозитория с таким именем. */
export function githubRepoUrl(fullName: string): string {
  return `https://github.com/${fullName}`;
}

/**
 * Запомнить числовую личность репозитория у проектов, которые на него
 * смотрят (§4.3).
 *
 * Пишет ТОЛЬКО туда, где id ещё не выяснен. Перезапись — не бережливость, а
 * защита: `repo_url` проекта мог уже уехать на другой репозиторий, и затереть
 * прежний id значением, пришедшим по совпадению имени, значило бы потерять
 * единственную ниточку к настоящему. Проект, у которого id уже есть, меняет
 * его только через лечение по id, где сомнений в личности нет.
 *
 * Возвращает число затронутых проектов — вызывающему это нужно лишь для
 * лога; сам вызов best-effort и на горячем пути обязан молчать.
 */
export function rememberGithubRepoId(
  db: DbClient,
  identity: RepoIdentity,
  /**
   * Имя, под которым репозиторий записан В ПРОЕКТЕ, если оно отличается от
   * актуального. Нужно ровно догоняющему засеву: он спрашивает GitHub по
   * СТАРОМУ URL, GitHub следует за переездом и отвечает уже новым именем — и
   * искать проекты по ответу означало бы не найти ни одного. По умолчанию
   * имена совпадают, и параметр не нужен.
   */
  knownAs: string = identity.fullName,
): number {
  const canonical = canonicalGithubRepo(knownAs);
  if (!canonical || !Number.isInteger(identity.repoId)) return 0;

  // Сверка канонических имён живёт в JS, а не в SQL, ровно по той же причине,
  // что и у фанаута вебхука (`getAutoDeployProjects`): регистр, `.git` и форма
  // URL нормализуются кодом, которого в SQLite нет.
  const targets = db
    .select({ id: projects.id, repoUrl: projects.repoUrl, githubRepoId: projects.githubRepoId })
    .from(projects)
    .all()
    .filter((p) => p.githubRepoId === null && canonicalGithubRepo(p.repoUrl) === canonical);

  for (const target of targets) {
    db.update(projects)
      .set({ githubRepoId: identity.repoId })
      .where(eq(projects.id, target.id))
      .run();
  }
  return targets.length;
}

/**
 * Проекты, чей сохранённый `github_repo_id` совпал с пришедшим, приведённые к
 * актуальному имени репозитория.
 *
 * Лечит ВСЕ совпавшие проекты, включая те, у кого автодеплой выключен: неверный
 * URL остаётся неверным независимо от тумблера, а отбор «кого теперь деплоить»
 * — забота вызывающего. Проекты без сохранённого id не трогаются даже при
 * совпадении имени: одноимённый репозиторий другого владельца — обычное дело,
 * и без id «совпало» ничего не значит.
 */
export function healRenamedProjects(db: DbClient, identity: RepoIdentity): HealResult {
  const fullName = identity.fullName.trim();
  if (!FULL_NAME_RE.test(fullName)) return { projects: [], healed: [] };

  const canonical = canonicalGithubRepo(fullName);
  if (!canonical) return { projects: [], healed: [] };

  const matched = db
    .select()
    .from(projects)
    .where(eq(projects.githubRepoId, identity.repoId))
    .all();

  const healed: HealedRepoUrl[] = [];
  const result: (typeof projects.$inferSelect)[] = [];

  for (const project of matched) {
    // Регистр и `.git` — не переименование: GitHub отдаёт каноничное имя, а
    // владелец мог вписать URL как угодно. Сверяем канонические формы, иначе
    // панель переписывала бы `repo_url` на каждой доставке и засоряла аудит
    // событиями о переезде, которого не было.
    if (canonicalGithubRepo(project.repoUrl) === canonical) {
      result.push(project);
      continue;
    }
    const to = githubRepoUrl(fullName);
    db.update(projects).set({ repoUrl: to }).where(eq(projects.id, project.id)).run();
    healed.push({ id: project.id, name: project.name, from: project.repoUrl, to });
    result.push({ ...project, repoUrl: to });
  }

  return { projects: result, healed };
}

// ---------------------------------------------------------------------------
// Догоняющий засев — для парка, который переехал РАНЬШЕ, чем панель научилась
// запоминать личность
// ---------------------------------------------------------------------------

/** Кто умеет спросить у GitHub, как репозиторий зовут сейчас. */
export interface RepoLookup {
  /**
   * Актуальные id и имя репозитория, к которому ведёт этот URL, или null,
   * если спросить не вышло. Реализация обязана следовать за переездом —
   * `GET /repos/{owner}/{repo}` у GitHub это делает сам.
   */
  (repoUrl: string): Promise<RepoIdentity | null>;
}

export interface BackfillReport {
  /** Сколько РАЗНЫХ репозиториев пришлось спросить. */
  asked: number;
  /** Сколько проектов узнали свой id. */
  learned: number;
  /** Сколько проектов получили вылеченное имя. */
  healed: HealedRepoUrl[];
}

/**
 * Разовый проход по проектам, чья личность ещё не выяснена.
 *
 * ЗАЧЕМ ОН ВООБЩЕ НУЖЕН. Лечение по id (`healRenamedProjects`) бессильно,
 * пока id неизвестен, — а он неизвестен ровно у тех, кто переехал ДО
 * появления колонки. Это не гипотетический случай: именно в нём живёт весь
 * существующий парк на момент обновления, и именно так выглядел инцидент, из
 * которого всё выросло. Спросить, однако, есть у кого: `GET /repos/{owner}/
 * {repo}` следует за переносом и отвечает и актуальным именем, и id — одним
 * запросом по УСТАРЕВШЕМУ адресу.
 *
 * Проход разовый и идёт при старте панели, а не по расписанию: выяснить
 * личность нужно ОДИН раз, дальше её сохраняет `rememberGithubRepoId` на
 * горячем пути бесплатно. Повторять это ежечасно значило бы тратить лимит
 * GitHub на вопрос, ответ на который уже лежит в базе.
 *
 * Спрашиваем по одному разу на РЕПОЗИТОРИЙ, а не на проект: несколько
 * проектов на одном репо — норма (разные ветки, витрина и продакшн).
 *
 * Best-effort целиком: отказ GitHub, отсутствие сети или неразобранный ответ
 * оставляют проект как был. Цена пропуска — ещё один тихий автодеплой до
 * следующего запуска панели, цена исключения — упавший старт.
 */
export async function backfillRepoIdentities(
  db: DbClient,
  lookup: RepoLookup,
): Promise<BackfillReport> {
  const unknown = db
    .select({ id: projects.id, repoUrl: projects.repoUrl, githubRepoId: projects.githubRepoId })
    .from(projects)
    .all()
    .filter((p) => p.githubRepoId === null);

  // Один вопрос на репозиторий. Ключ — каноническая форма, значение — URL в
  // том виде, в каком он записан: спрашивать надо именно им, потому что
  // редирект GitHub знает старый адрес, а не нашу нормализацию.
  const byRepo = new Map<string, string>();
  for (const project of unknown) {
    const canonical = canonicalGithubRepo(project.repoUrl);
    if (canonical && !byRepo.has(canonical)) byRepo.set(canonical, project.repoUrl);
  }

  const report: BackfillReport = { asked: 0, learned: 0, healed: [] };
  for (const [knownAs, repoUrl] of byRepo) {
    report.asked++;
    let identity: RepoIdentity | null = null;
    try {
      identity = await lookup(repoUrl);
    } catch {
      // Сеть, лимит, отозванный ключ — не наше дело здесь. Молчим: о сломанном
      // доступе к GitHub рассказывает `resolveGithubToken`, и дублировать его
      // жалобу на каждый проект значит залить журнал.
      continue;
    }
    if (!identity) continue;

    report.learned += rememberGithubRepoId(db, identity, knownAs);
    // Имя лечится ТОЛЬКО после того, как id записан: до этого лечить нечего —
    // `healRenamedProjects` ищет как раз по нему.
    report.healed.push(...healRenamedProjects(db, identity).healed);
  }
  return report;
}
