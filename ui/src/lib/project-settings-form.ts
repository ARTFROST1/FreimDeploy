/**
 * Чистая половина формы `/projects/:id/settings` (QA F-1).
 *
 * Страница сохраняет по кнопке, но её поля жили в локальном стейте, который
 * пересевался эффектом на КАЖДЫЙ новый объект `project`. А `['project', id]`
 * инвалидирует почти каждая мутация страницы (выдача доступа клиенту, выпуск
 * и отзыв секрета вебхука, сохранение лимитов), и рефетч приносил ещё не
 * сохранённые поля со старыми значениями — введённое пропадало молча.
 * Живой случай: владелец включал «Автодеплой по git push», жал «Сгенерировать
 * секрет», тумблер возвращался в OFF, `auto_deploy` в базе оставался `0`, а
 * вебхук GitHub отвечал ровно тем же `401`, что и на плохую подпись
 * (`server/src/routes/webhooks.ts` намеренно не различает причины) — и
 * владелец шёл чинить секрет вместо тумблера.
 *
 * Лечение — засев ровно один раз на проект: `shouldSeedProjectForm`. Дальше
 * форма принадлежит пользователю, пока он не сохранит или не уйдёт со
 * страницы. Это проще в рассуждении, чем per-field dirty-трекинг: одно
 * правило вместо девяти флагов, и оно не зависит от того, какая мутация
 * дёрнула инвалидацию.
 */

import { shouldSeedForm } from './form-seed';

export interface ProjectFormSource {
  id: string;
  branch: string;
  buildCmd: string | null;
  startCmd: string | null;
  outputDir: string | null;
  rootDir: string | null;
  memMax: string | null;
  cpuQuota: string | null;
  autoDeploy: boolean;
  autoDeployBranch: string | null;
}

export interface ProjectFormFields {
  branch: string;
  buildCmd: string;
  startCmd: string;
  outputDir: string;
  rootDir: string;
  memMax: string;
  cpuQuota: string;
  autoDeploy: boolean;
  autoDeployBranch: string;
}

/** Ответ API → значения контролируемых полей (`null` → `''`, иначе input станет uncontrolled). */
export function projectFormFields(project: ProjectFormSource): ProjectFormFields {
  return {
    branch: project.branch ?? '',
    buildCmd: project.buildCmd ?? '',
    startCmd: project.startCmd ?? '',
    outputDir: project.outputDir ?? '',
    rootDir: project.rootDir ?? '',
    memMax: project.memMax ?? '',
    cpuQuota: project.cpuQuota ?? '',
    autoDeploy: project.autoDeploy,
    autoDeployBranch: project.autoDeployBranch ?? '',
  };
}

/**
 * Засевать ли форму из этого ответа. `true` только когда пришёл ДРУГОЙ проект
 * (или первый) — повторный ответ того же проекта форму не трогает.
 *
 * Само правило переехало в `ui/src/lib/form-seed.ts` (ROADMAP §3.24a): та же
 * ловушка нашлась на настройках сервиса, и второй копии условия быть не должно.
 */
export function shouldSeedProjectForm(
  seededProjectId: string | null | undefined,
  projectId: string | null | undefined,
): boolean {
  return shouldSeedForm(seededProjectId, projectId);
}

/**
 * Есть ли в секции автодеплоя несохранённое. Раз форма больше не откатывается
 * сама, владельцу нужно видеть, что состояние на экране — намерение, а не то,
 * что уже лежит в базе и чем руководствуется вебхук.
 */
export function isAutoDeployDirty(
  project: Pick<ProjectFormSource, 'autoDeploy' | 'autoDeployBranch'> | undefined | null,
  draft: { autoDeploy: boolean; autoDeployBranch: string },
): boolean {
  if (!project) return false;
  // Сохраняем `trim() || null` — сравнивать надо ровно то, что уедет на сервер.
  const draftBranch = draft.autoDeployBranch.trim() || null;
  return (
    draft.autoDeploy !== project.autoDeploy || draftBranch !== (project.autoDeployBranch ?? null)
  );
}
