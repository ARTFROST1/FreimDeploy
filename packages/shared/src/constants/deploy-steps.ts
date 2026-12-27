import type { DeployStep } from '../types/deployment.js';

export const DEPLOY_STEPS: readonly DeployStep[] = [
  'fetch',
  'checkout',
  'install',
  'build',
  /**
   * `sync` НЕ ЭМИТИТ НИ ОДНА ВЕТКА ПАЙПЛАЙНА — и убрать его отсюда всё равно
   * нельзя (§3.50, разобрано 2026-09-03).
   *
   * Откуда взялся: из самого первого коммита репозитория (55367cd, V1), где
   * деплой действительно синхронизировал файлы отдельным шагом. V2 переписал
   * пайплайн на релизы и симлинки, шага не стало, а значение в контракте
   * осталось. `grep "step('sync'" server/src` — ни одного попадания; в
   * guest-ветке соответствующий шаг зовётся `publish`.
   *
   * Почему НЕЛЬЗЯ просто удалить. Этот массив — не только список узлов полосы,
   * но и ПОЗИЦИОННАЯ ШКАЛА, по которой панель разбирает старые логи:
   * `MARKER_SLOTS` в `ui/src/lib/deploy-steps.ts` это `DEPLOY_STEPS` без
   * `migrate`, и по ней раскладываются анонимные маркеры `==>` из
   * `deployment_logs`. Исторически счёт сходится ровно потому, что маркер шага
   * `env` (сам `env` в этом массиве не перечислен) занимает позицию `sync`.
   * Убрать значение — значит сдвинуть шкалу и задним числом переписать вид
   * КАЖДОГО уже сохранённого деплоя на всех живых установках: логи в БД никто
   * не переписывает, а отвечать они станут не про тот шаг. Тот же класс, что
   * «на диске ничего не меняется» из AGENTS.md, только про содержимое БД.
   *
   * Мусором это тоже не остаётся: полоса живого деплоя показывает `sync`
   * только если конкретный деплой о нём заявил (`CONDITIONAL_STEP_NAMES` там
   * же), то есть у настоящих деплоев узла нет, а у истории он на своём месте.
   *
   * Убирать — только вместе с ui-половиной: `MARKER_SLOTS` должен стать явным
   * литералом («те самые семь шагов» так и записаны у его теста), и лишь тогда
   * значение можно снять и отсюда, и из `DeployStep`.
   */
  'sync',
  // Between `env` (which writes the runtime DATABASE_URL the migration needs)
  // and `restart` (which flips the `current` symlink): a failed migration must
  // leave the previous release serving. `env` itself has never been listed
  // here — this array is the UI's step strip, and the env step was never shown
  // in it — so `migrate` slots in right before `restart`, which is the same
  // position the pipeline order gives it.
  'migrate',
  'restart',
  'healthcheck',
] as const;

export const DEPLOY_TIMEOUT_MS = 600_000; // 10 minutes
export const HEALTH_CHECK_RETRIES = 5;
export const HEALTH_CHECK_INTERVAL_MS = 2_000;
