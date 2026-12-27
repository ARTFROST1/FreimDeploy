import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DbClient } from '@fd/db';
import {
  getProjectForWebhook,
  decryptWebhookSecret,
  getAutoDeployProjects,
  getProjectsForWebhookDiagnostics,
} from '../services/project-service.js';
import { verifyWebhookSignature, verifyWebhookToken } from '../lib/webhook-signature.js';
import { detectProvider, webhookEventKind, parseWebhookPush } from '../lib/webhook-parsers.js';
import { enqueueDeploy } from '../queue/job-queue.js';
import type { WorkerRuntime } from '../queue/worker-bootstrap.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import { getClientIp } from '../middleware/ip-whitelist.js';
import {
  getGithubApp,
  decryptGithubAppWebhookSecret,
  canonicalGithubRepo,
  setInstallationId,
  clearInstallationId,
  verifyInstallationBelongsToApp,
  WEBHOOK_VERIFY_TIMEOUT_MS,
} from '../services/github-app-service.js';
import { getGithubOnboarding, setGithubOnboarding } from '../services/settings-service.js';
import { healRenamedProjects } from '../services/repo-identity.js';

type Env = { Variables: { db: DbClient } };

/** Full SHA-1 hex, the only shape enqueueDeploy should ever receive. */
const FULL_SHA = /^[0-9a-f]{40}$/i;

/**
 * Review fix (task П1): a webhook payload is attacker-influenced input all
 * the way down, and `c.req.text()` below buffers the WHOLE body into memory
 * before the signature is even checked — an unbounded body on a public,
 * unauthenticated-until-verified route is a cheap memory-exhaustion vector.
 * `hono/body-limit` counts bytes as it streams (or rejects on a declared
 * Content-Length up front) rather than trusting the client not to lie, so a
 * request over this cap never gets buffered at all. 1 MiB comfortably fits
 * every real push payload (GitHub/GitLab/Gitea webhooks are commit metadata,
 * not diffs) with headroom for a chatty commit list.
 */
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/**
 * External webhook responses are deliberately NOT the panel's `{success,
 * data}`/`{success:false,error}` envelope (ui/api client.ts's contract) —
 * these bodies are read by GitHub/GitLab/Gitea/Bitbucket, not the panel UI,
 * and the task spec pins the exact literal shapes below.
 */
function rejected(c: Context) {
  // Uniform, detail-free 401 for every rejection reason (bad signature, no
  // secret issued, autoDeploy off, unknown project) — never lets a caller
  // distinguish "wrong signature" from "no such project" (global constraint:
  // единые невнятные ошибки против перебора).
  return c.json({ error: { code: 'WEBHOOK_REJECTED' } }, 401);
}

/** Same uniform, detail-free body as `rejected`, but 413 — the body itself
 * (not its contents) is what's wrong here. */
function payloadTooLarge(c: Context) {
  return c.json({ error: { code: 'WEBHOOK_REJECTED' } }, 413);
}

/**
 * ПОЧЕМУ ЗДЕСЬ ВООБЩЕ ЕСТЬ ЛОГИ.
 *
 * Живой инцидент 03.09.2026 (panel.creative-solution.ru, проект les-mubles):
 * GitHub исправно доставлял `push`, подпись сходилась — в журнале панели
 * стояли `200`, а не `401`, — и ни один деплой не ставился. Причина пропуска
 * («не та ветка» / «репозиторий не наш» / «в базе автодеплой выключен»)
 * уходила ровно одному читателю — GitHub'у, в тело ответа. На диске не
 * оставалось ничего, и разобрать «включённый тумблер и тишину» было нечем:
 * весь сигнал, что был у владельца, — код ответа в access-логе.
 *
 * Отсюда правило: каждая доставка, прошедшая проверку подписи, оставляет ровно
 * одну строку со СВОИМ решением. Аудит для этого не годится и не трогается —
 * `docs/map/security.md` прямо запрещает писать в `audit_log` отказы вебхука
 * («попытались, ничего не произошло» засоряет ленту, а на публичном пути его
 * может нагенерить кто угодно). Лог — не лента: он живёт в journald с
 * ротацией, и читает его тот, кто чинит.
 *
 * ДО проверки подписи не пишется НИЧЕГО, и это не стилистика: маршрут
 * публичный, и строка до HMAC — это строка, которую напишет любой прохожий.
 *
 * Уровни разделены по одному признаку — ждёт ли кто-то деплоя. Установка
 * GitHub App покрывает и репозитории, которых панель не знает вовсе; их пуши
 * это норма (`console.log`). А «проект на этот репозиторий есть, а деплой не
 * поехал» значит, что владелец ждёт результата и не получит его, — `warn`.
 */

/**
 * `POST /api/webhooks/deploy/:projectId` — git-push auto-deploy (task П1).
 * Public route (no session cookie, no CSRF — see server/src/middleware/
 * auth.ts PUBLIC_PATHS and csrf.ts's exemption): authenticated instead by a
 * per-project HMAC/token secret verified against the RAW request body.
 */
export function createWebhooksRouter(runtime: WorkerRuntime) {
  const app = new Hono<Env>();

  app.post(
    '/deploy/:projectId',
    bodyLimit({ maxSize: MAX_WEBHOOK_BODY_BYTES, onError: payloadTooLarge }),
    async (c) => {
      const db = c.get('db');
      const project = getProjectForWebhook(db, c.req.param('projectId'));

      // Same 401 whether the project doesn't exist, auto-deploy is off, or no
      // secret has ever been issued — an attacker probing project ids gets
      // identical responses in all three cases.
      if (!project || !project.autoDeploy || !project.webhookSecret) {
        return rejected(c);
      }

      // Read the RAW body before any parsing — the signature is computed over
      // these exact bytes, and JSON.stringify(JSON.parse(x)) is not guaranteed
      // to reproduce them. `bodyLimit` above already caps this at
      // MAX_WEBHOOK_BODY_BYTES, so this never buffers an unbounded body.
      const rawBody = await c.req.text();

      const headers = {
        'x-github-event': c.req.header('x-github-event'),
        'x-gitea-event': c.req.header('x-gitea-event'),
        'x-gitlab-event': c.req.header('x-gitlab-event'),
        'x-event-key': c.req.header('x-event-key'),
      };
      const provider = detectProvider(headers);

      // Common decrypt path (review fix): tries ENCRYPTION_KEY then
      // ENCRYPTION_KEY_OLD and never throws — a decrypt failure (rotated key,
      // corrupt ciphertext) must read exactly like "wrong secret" to the
      // caller, not leak an internal error. One diagnostic line is logged
      // server-side inside decryptWebhookSecret itself.
      const secret = decryptWebhookSecret(project.webhookSecret);
      if (secret === null) return rejected(c);

      let verified = false;
      if (provider === 'github') {
        verified = verifyWebhookSignature(rawBody, c.req.header('x-hub-signature-256'), secret);
      } else if (provider === 'gitea') {
        verified = verifyWebhookSignature(rawBody, c.req.header('x-gitea-signature'), secret);
      } else if (provider === 'gitlab') {
        verified = verifyWebhookToken(c.req.header('x-gitlab-token'), secret);
      }
      // Bitbucket (and any unrecognized sender) has no supported verification
      // scheme here — default deny rather than accepting an unverifiable push.
      if (!verified) return rejected(c);

      // Only now — signature verified — does the body get parsed.
      let body: unknown;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return c.json({ error: { code: 'BAD_REQUEST', message: 'Malformed JSON body' } }, 400);
      }

      const kind = webhookEventKind(headers);
      if (kind === 'ping') return c.json({ status: 'pong' }, 200);
      if (kind !== 'push') return c.json({ status: 'ignored' }, 200);

      const parsed = parseWebhookPush(headers, body);

      // С этой точки подпись уже проверена — писать в лог безопасно.
      const label = `[webhook ${project.id}] push`;

      if (parsed.skipCi) {
        console.log(`${label} skipped (skip-ci): маркер в сообщении коммита`);
        return c.json({ status: 'skipped', reason: 'skip-ci' }, 200);
      }

      const targetBranch = project.autoDeployBranch || project.branch;
      if (!parsed.branch || parsed.branch !== targetBranch) {
        console.log(
          `${label} skipped (branch): пришла "${parsed.branch ?? '—'}", проект следит за "${targetBranch}"`,
        );
        return c.json({ status: 'skipped', reason: 'branch' }, 200);
      }

      // Review fix: a malformed/garbage sha (parser bug, unexpected provider
      // payload shape) must never reach enqueueDeploy — it would coalesce
      // away a legitimate queued deploy for this project and then fail the
      // job with a bad ref. Same "nothing to deploy" shape as a missing sha.
      if (!parsed.commitSha || !FULL_SHA.test(parsed.commitSha)) {
        console.log(`${label} skipped (no-commit): в payload нет пригодного sha`);
        return c.json({ status: 'skipped', reason: 'no-commit' }, 200);
      }

      // Reuses the exact same enqueue path as POST /:id/deploy (job-queue.ts's
      // enqueueDeploy) — the queued-deploy coalescing that lives there applies
      // here unchanged; this route must not duplicate any of it.
      const { deploymentId } = enqueueDeploy(db, {
        projectId: project.id,
        serverId: project.serverId,
        sha: parsed.commitSha,
        commitMsg: parsed.commitMessage,
        triggeredBy: 'webhook',
        force: false,
      });
      runtime.controller.wake();
      console.log(`${label} ${parsed.branch} ${parsed.commitSha.slice(0, 12)} → queued`);

      // Audit (task П4, review SPEC-1): a webhook deploy has no session behind
      // it, so the actor is `system` — but it still put someone else's code on a
      // customer's server, which is exactly the kind of event a trail exists
      // for. Recording only the UI-triggered deploys would have left the
      // automated majority invisible.
      recordAudit(db, {
        event: AUDIT_EVENTS.deployTriggered,
        userId: null,
        username: 'system',
        ip: getClientIp(c),
        details: {
          projectId: project.id,
          project: project.name,
          provider,
          branch: parsed.branch,
          sha: parsed.commitSha.slice(0, 12),
          deploymentId,
          via: 'webhook',
        },
      });

      // Answer immediately — the deploy runs async through the worker/queue,
      // same as every other enqueue route in this codebase.
      return c.json({ status: 'queued' }, 202);
    },
  );

  /**
   * `POST /api/webhooks/github-app` — task П3's single App-wide webhook (one
   * URL for every installation/repo, unlike `/deploy/:projectId` above,
   * because a GitHub App has exactly one webhook endpoint total). Same
   * public-route posture as `/deploy/:projectId` (PUBLIC_PATHS exclusion,
   * CSRF exemption, ip-whitelist exclusion — see server/src/middleware/
   * auth.ts, csrf.ts, ip-whitelist.ts) and the same body cap/uniform-401
   * style, but authenticated against the App's OWN webhook secret
   * (`github_apps.webhook_secret_enc`) rather than a per-project one.
   *
   * Handles two GitHub event types:
   *  - `installation` (`created`/`deleted`): keeps `github_apps.installation_id`
   *    in sync — this is the only place besides the install-callback GET that
   *    ever writes it, and the only place that ever clears it.
   *  - `push`: normalizes the payload's repo (`canonicalGithubRepo`) and fans
   *    out to EVERY auto-deploy project whose own `repoUrl` canonicalizes to
   *    the same repo and whose target branch matches — deliberately plural,
   *    unlike the per-project route, because one App webhook can cover
   *    several projects sharing a repo.
   */
  app.post(
    '/github-app',
    bodyLimit({ maxSize: MAX_WEBHOOK_BODY_BYTES, onError: payloadTooLarge }),
    async (c) => {
      const db = c.get('db');
      const githubApp = getGithubApp(db);
      if (!githubApp) return rejected(c);

      const secret = decryptGithubAppWebhookSecret(githubApp);
      if (secret === null) return rejected(c);

      const rawBody = await c.req.text();
      const verified = verifyWebhookSignature(rawBody, c.req.header('x-hub-signature-256'), secret);
      if (!verified) return rejected(c);

      let body: unknown;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return c.json({ error: { code: 'BAD_REQUEST', message: 'Malformed JSON body' } }, 400);
      }

      const event = c.req.header('x-github-event');
      if (event === 'ping') return c.json({ status: 'pong' }, 200);

      if (event === 'installation') {
        const payload = body as { action?: string; installation?: { id?: number } };
        const installationId = payload.installation?.id;
        if (typeof installationId === 'number' && Number.isInteger(installationId)) {
          if (payload.action === 'created') {
            // Review fix (task П3 L2): symmetric with the GET install-callback
            // path — confirm the installation actually belongs to THIS App
            // under its own JWT before persisting the id, instead of trusting
            // the payload outright. The webhook HMAC already authenticates
            // "this delivery came from GitHub for our App's webhook secret",
            // but a leaked/misconfigured secret shared across Apps (operator
            // error) would otherwise let a forged `installation.created`
            // payload point us at someone else's installation. Defensive
            // try/catch: verifyInstallationBelongsToApp's own JWT mint isn't
            // wrapped internally, so a broken key must not 500 this route —
            // same fail-closed-and-log posture as everything else here.
            //
            // Review fix (re-review, L2 follow-up): the GET install-callback
            // can afford the generous default budget (owner's browser, no
            // lease held), but a webhook delivery must be acknowledged in
            // seconds or GitHub starts treating it as failing/retrying — so
            // this caller passes the short WEBHOOK_VERIFY_TIMEOUT_MS
            // explicitly rather than falling through to the default.
            let belongs = false;
            try {
              belongs = await verifyInstallationBelongsToApp(
                db,
                installationId,
                WEBHOOK_VERIFY_TIMEOUT_MS,
              );
            } catch (err) {
              console.warn(
                `[github-app webhook] installation.created verification threw for id ${installationId}: ${
                  err instanceof Error ? err.message : 'unknown error'
                }`,
              );
            }
            if (belongs) {
              setInstallationId(db, installationId);
              // Ревью task-6, CRITICAL-2 (а): аппрув установки организацией
              // приходит браузеру владельца как `setup_action=request` — тот
              // самый `/install-callback`, что умеет переводить онбординг в
              // `done`, здесь вообще не участвует, потому что подтверждение
              // организации прилетает СЮДА, вебхуком, минуя браузер целиком
              // (спека §8.4, сценарий 4). Без этой записи владелец, чья
              // установка подтвердилась таким образом, застрял бы в
              // `pending` до ручного нажатия «Проверить снова» на
              // /welcome/github. Лечим ЛЮБОЕ не-`done` состояние, а не один
              // `pending`: живой прогон 07.09.2026 показал, что `dismissed`
              // («Позже») переживал установку и оставлял на дашборде баннер
              // «GitHub не подключён» у панели с работающим App. Установка,
              // проверенная выше (`belongs`), — объективный признак
              // подключённости, и он сильнее прошлого «спрошу потом».
              // Проверка на `done` экономит запись в самом частом случае.
              if (getGithubOnboarding(db) !== 'done') {
                setGithubOnboarding(db, 'done');
              }
            } else {
              console.warn(
                `[github-app webhook] installation.created for id ${installationId} did not verify against our App — ignored`,
              );
            }
          } else if (payload.action === 'deleted') {
            clearInstallationId(db, installationId);
          }
        }
        return c.json({ status: 'ok' }, 200);
      }

      if (event !== 'push') {
        return c.json({ status: 'ignored' }, 200);
      }

      const parsed = parseWebhookPush({ 'x-github-event': 'push' }, body);

      // С этой точки подпись уже проверена — писать в лог безопасно.
      const skipped = (reason: string, detail: string) => {
        console.log(`[github-app webhook] push skipped (${reason}): ${detail}`);
        return c.json({ status: 'skipped', reason }, 200);
      };

      if (parsed.skipCi) {
        return skipped('skip-ci', 'маркер в сообщении коммита');
      }
      if (!parsed.commitSha || !FULL_SHA.test(parsed.commitSha)) {
        return skipped('no-commit', 'в payload нет пригодного sha (удаление ветки, пуш тега?)');
      }
      if (!parsed.branch) {
        return skipped('branch', 'в payload нет ref ветки');
      }

      const payloadRecord = body as { repository?: { full_name?: string; id?: number } };
      const pushedRepo = canonicalGithubRepo(payloadRecord.repository?.full_name ?? null);
      if (!pushedRepo) {
        return skipped('repository', 'в payload нет разбираемого repository.full_name');
      }

      /** Следит ли проект за той веткой, что пришла. */
      const watchesPushedBranch = (project: { branch: string; autoDeployBranch: string | null }) =>
        (project.autoDeployBranch || project.branch) === parsed.branch;

      // One delivery, potentially several projects — unlike the per-project
      // route above, this fans out to every match rather than one lookup.
      let targets = getAutoDeployProjects(db).filter((project) => {
        if (canonicalGithubRepo(project.repoUrl) !== pushedRepo) return false;
        return watchesPushedBranch(project);
      });

      /**
       * ПРОМАХ ПО ИМЕНИ — ЕЩЁ НЕ ЧУЖОЙ РЕПОЗИТОРИЙ (§4.3).
       *
       * Имя репозитория у GitHub не постоянно: перенос на другой аккаунт и
       * переименование меняют его молча, а `git fetch` по старому URL
       * продолжает работать через вечный редирект. Отсюда самый неразбираемый
       * отказ продукта: ручные деплои зелёные, автодеплой мёртв, в журнале
       * `queued nothing` (инцидент les-mubles, двенадцать дней тишины).
       * Числовой id переезд переживает — по нему панель и узнаёт свой
       * репозиторий под новым именем.
       *
       * Сверка по id стоит ЗДЕСЬ, а не выше, и это осознанно: на нормальной
       * доставке имя совпадает, и лишнего чтения таблицы быть не должно.
       * Никаких обращений наружу тут тоже нет — маршрут публичный, GitHub
       * ждёт ответа за секунды, и всё, что нужно для опознания, уже лежит в
       * payload'е и в базе.
       *
       * Вылеченный проект деплоится ЭТОЙ ЖЕ доставкой: пуш, который вскрыл
       * переезд, — такой же законный повод собраться, как любой другой, и
       * терять его значило бы чинить конфигурацию, но не сайт.
       */
      if (targets.length === 0) {
        const pushedRepoId = payloadRecord.repository?.id;
        if (typeof pushedRepoId === 'number' && Number.isInteger(pushedRepoId)) {
          const moved = healRenamedProjects(db, {
            repoId: pushedRepoId,
            fullName: payloadRecord.repository?.full_name ?? '',
          });
          for (const project of moved.healed) {
            console.warn(
              `[github-app webhook] repo moved: ${project.name} (${project.id}) ` +
                `${project.from} → ${project.to}`,
            );
            recordAudit(db, {
              event: AUDIT_EVENTS.projectRepoRenamed,
              userId: null,
              username: 'system',
              ip: getClientIp(c),
              details: {
                projectId: project.id,
                project: project.name,
                from: project.from,
                to: project.to,
                via: 'github-app-webhook',
              },
            });
          }
          targets = moved.projects.filter(
            (project) => project.autoDeploy && watchesPushedBranch(project),
          );
        }
      }

      for (const project of targets) {
        const { deploymentId } = enqueueDeploy(db, {
          projectId: project.id,
          serverId: project.serverId,
          sha: parsed.commitSha,
          commitMsg: parsed.commitMessage,
          triggeredBy: 'webhook',
          force: false,
        });
        // One entry per project, not one per delivery: a single GitHub App push
        // can fan out to several projects, and "which sites did that commit
        // touch" is the question the trail has to answer.
        recordAudit(db, {
          event: AUDIT_EVENTS.deployTriggered,
          userId: null,
          username: 'system',
          ip: getClientIp(c),
          details: {
            projectId: project.id,
            project: project.name,
            provider: 'github-app',
            branch: parsed.branch,
            sha: parsed.commitSha.slice(0, 12),
            deploymentId,
            via: 'webhook',
          },
        });
      }
      if (targets.length > 0) runtime.controller.wake();

      const pushLabel = `${pushedRepo}@${parsed.branch} ${parsed.commitSha.slice(0, 12)}`;
      if (targets.length > 0) {
        console.log(`[github-app webhook] push ${pushLabel} → queued ${targets.length} project(s)`);
      } else {
        // Разбор промаха стоит одного лишнего чтения таблицы и делается ТОЛЬКО
        // здесь: в норме этой ветки нет. Три числа отвечают на три разных
        // вопроса владельца, и различить их по коду ответа невозможно —
        // «репозиторий не наш», «наш, но автодеплой выключен», «включён, но
        // ветка другая».
        const all = getProjectsForWebhookDiagnostics(db);
        const onRepo = all.filter((p) => canonicalGithubRepo(p.repoUrl) === pushedRepo);
        const withAutoDeploy = onRepo.filter((p) => p.autoDeploy);
        const onBranch = withAutoDeploy.filter(
          (p) => (p.autoDeployBranch || p.branch) === parsed.branch,
        );
        const line =
          `[github-app webhook] push ${pushLabel} → queued nothing: ` +
          `${onRepo.length} project(s) on this repo, ` +
          `${withAutoDeploy.length} with auto-deploy on, ` +
          `${onBranch.length} watching this branch`;
        // Репозиторий, которого панель не знает, — норма установки App, а не
        // повод предупреждать. Знакомый репозиторий без деплоя — повод.
        if (onRepo.length > 0) console.warn(line);
        else console.log(line);
      }

      return c.json(
        { status: targets.length > 0 ? 'queued' : 'skipped', count: targets.length },
        targets.length > 0 ? 202 : 200,
      );
    },
  );

  return app;
}
