import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inArray } from 'drizzle-orm';
import { jobs } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  SELF_UPDATE_AUTO_WINDOW,
  SELF_UPDATE_DIST_REPO,
  SELF_UPDATE_SETTING_KEYS,
  SELF_UPDATE_UNIT,
  compareReleaseVersions,
  normalizeReleaseTag,
} from '@fd/shared';
import type {
  SelfUpdateBlockedReason,
  SelfUpdateLatest,
  SelfUpdateRun,
  SelfUpdateStatus,
  SelfUpdateTrigger,
  SelfUpdateUnitState,
} from '@fd/shared';
import { appVersion, DEV_VERSION } from '../lib/app-version.js';
import { redactSecretsInText } from '../lib/secret-patterns.js';
import { getSetting, setSetting } from './settings-service.js';
import { sendPanelUpdateNotification } from './notify-service.js';

/**
 * Самообновление панели: сторона сервера (спека
 * docs/superpowers/specs/2026-09-07-self-update-design.md, §4.3).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ПОЧЕМУ ПАНЕЛЬ НЕ ОБНОВЛЯЕТ СЕБЯ САМА
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Механизм обновления один и остаётся прежним — ветка `update` в
 * `scripts/dist/frostdeploy`, root-only: проверка Ed25519-подписи ДО `tar`,
 * распаковка в `releases/<v>`, `prepare-host.sh`, атомарный symlink `current`,
 * рестарт, healthcheck, авто-откат. Панель работает под `frostdeploy`,
 * `/opt/frostdeploy` для неё намеренно read-only, и позвать `frostdeploy
 * update` напрямую она не может дважды: нет прав и нет будущего у дочернего
 * процесса, которого убьёт рестарт родителя.
 *
 * Поэтому единственная её роль — ПОПРОСИТЬ systemd:
 * `sudo fd-systemctl start fd-selfupdate.service`. Helper сам добавляет
 * `--no-block`; прямого systemctl-гранта в sudoers нет (инвариант 1
 * docs/map/security.md) — новых привилегий эта фича не добавляет.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ОТКУДА БЕРЁТСЯ ОТВЕТ «ЧЕМ ВСЁ КОНЧИЛОСЬ»
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Не из `systemctl show`. Успешно завершённый oneshot без `[Install]` systemd
 * имеет право выгрузить из памяти — вместе с `Result` и таймстемпами (§7.3
 * спеки), и тогда честный ответ юнита неотличим от «юнита нет». Плюс панель
 * поднимается РАНЬШЕ, чем юнит доделает healthcheck и prune (§7.4).
 *
 * Источник правды — СМЕНА `appVersion()` после рестарта: файл `VERSION` в
 * корне релиза меняется ровно тогда, когда переставлен symlink `current`.
 * Состояние юнита используется как объяснение, почему версия НЕ сменилась
 * (`failed` → провал и откат, `idle` с кодом 0 → «Already on X»), И как право
 * вето: пока юнит `running`, исхода ещё НЕТ — см. `resolvePendingRun`.
 *
 * Вето обязательно, потому что смена версии наступает РАНЬШЕ вердикта. Ветка
 * `update` в `scripts/dist/frostdeploy` переставляет symlink и рестартует
 * панель ДО `healthcheck && portal_healthcheck` — новая панель уже отвечает на
 * `GET /api/system/update`, а юнит ещё может откатиться назад (до ~40 секунд).
 * Поверить версии в это окно значило бы записать откат как `success`, послать
 * «Панель обновлена» и снять с планировщика защиту `failed-before` — тот же
 * битый релиз пошёл бы в установку каждую ночь.
 *
 * Всё состояние живёт в KV-таблице `settings` — миграций эта фича не просит.
 */

const execFileAsync = promisify(execFile);

/** GitHub с отвалившимся TLS не должен держать тик планировщика. */
const RELEASE_TIMEOUT_MS = 10_000;
/** `systemctl show`/`journalctl` — локальные и мгновенные; ждать нечего. */
const SYSTEMCTL_TIMEOUT_MS = 5_000;

/**
 * Сколько `pending` живёт, когда юнита не видно.
 *
 * `--no-block` возвращает управление сразу, а юнит может закончиться и быть
 * выгружен раньше, чем панель успеет его опросить. Отличить «уже выгружен, но
 * версия ещё не сменилась (мы в окне между symlink и рестартом)» от «юнит
 * умер, не оставив следа» изнутри панели нечем — поэтому `pending` при
 * пропавшем юните ждёт. Но ждёт не вечно: 45 минут заведомо больше самого
 * долгого обновления (сборка + prepare-host + healthcheck), а вечный `pending`
 * заблокировал бы кнопку навсегда.
 *
 * KEEP IN SYNC: `TimeoutStartSec=2700` в `scripts/fd-selfupdate.service` — то
 * же самое число и тот же смысл «дольше этого обновление не живёт». Юнит,
 * который systemd видит `running`, потолком НЕ ограничивается: его ограничивает
 * собственный `TimeoutStartSec`, после которого systemd сам переводит юнит в
 * `failed`, и панель закрывает прогон по состоянию, а не по часам.
 */
const PENDING_STALE_MS = 45 * 60 * 1000;

/**
 * Сколько свежий `pending` не верит вердикту `idle`.
 *
 * `systemctl start --no-block` возвращается, как только задание ПОСТАВЛЕНО В
 * ОЧЕРЕДЬ, — юнит в этот момент ещё не стартовал. `systemctl show` в это окно
 * отвечает `LoadState=loaded, ActiveState=inactive, ExecMainStatus=<код
 * ПРОШЛОГО прогона>` — ровно то, что ниже читается как «отработал и
 * закончился». Без паузы маршрут, собирающий статус для своего же 202, закрыл
 * бы только что начатый прогон как `noop` («обновлять нечего») и отправил бы
 * об этом уведомление; настоящее обновление после этого рестартует панель, но
 * запись уже не `pending` — успех не запишется и не дойдёт ни до кого. С
 * ненулевым кодом прошлого прогона то же окно дало бы ложный `failed`.
 *
 * Минуты хватает с запасом: между `--no-block` и первой строкой юнита стоят
 * только постановка задания и fork systemd. `failed` в это окно закрывает
 * прогон сразу — упавший юнит ни с чем не спутать.
 */
const PENDING_GRACE_MS = 60_000;

/**
 * Сколько текста причины провала СТАРТА кладём в запись.
 *
 * Сообщение приходит от sudo/systemctl и секретов не несёт, но `redactSecretsInText`
 * поверх него стоит по тому же правилу, что и у деплойных ошибок: текст уезжает
 * в Telegram и в webhook, а маскировка дешевле разбирательства.
 */
const MAX_START_ERROR_LEN = 300;

/**
 * Аргументы старта юнита — КОНТРАКТ С SUDOERS, порядок менять нельзя.
 *
 * sudo сверяет argv, склеенный в одну строку, с шаблоном `systemctl start
 * fd-*`. `--no-block` ПЕРЕД именем даёт `start --no-block fd-…` — fnmatch не
 * совпадёт, и панель получит «not allowed» на чужом сервере, где её уже не
 * починить. ПОСЛЕ имени — `*` съедает хвост, совпадение есть, а systemctl
 * разбирает опции в любой позиции.
 *
 * Сам `--no-block` обязателен: `systemctl start` oneshot-юнита блокирует
 * вызывающего до конца юнита, а конец этого юнита — рестарт вызывающего.
 * Замок на порядок — тест `self-update-service.test.ts`.
 */
export const SELF_UPDATE_START_ARGV = [
  process.env.FD_SYSTEMCTL_HELPER || '/usr/local/lib/frostdeploy/fd-systemctl',
  'start',
  SELF_UPDATE_UNIT,
] as const;

/** Человеческие объяснения отказа — уезжают в 409 ответа и на экран. */
const REFUSAL_TEXT: Record<SelfUpdateBlockedReason, string> = {
  dev: 'Панель запущена из исходников — обновлять нечего.',
  no_update: 'Установлена последняя версия — обновлять нечего.',
  unit_missing: `Юнит ${SELF_UPDATE_UNIT} не установлен на этом хосте — выполните один раз «sudo frostdeploy update» на сервере панели.`,
  running: 'Обновление уже идёт.',
  queue_busy:
    'В очереди есть незавершённые задания — обновление рестартует панель и оборвало бы их.',
};

export interface SelfUpdateDeps {
  /** Подменяется в тестах: сети в тестах нет. */
  fetchImpl?: typeof fetch;
  /** execFile-подобный: резолвит `{ stdout, stderr }`, реджектит при ненулевом коде. */
  execFileImpl?: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  now?: () => number;
  /** По умолчанию `appVersion` — версия с диска. */
  currentVersion?: () => string;
  /** `undefined` — взять `FD_DIST_TOKEN` из окружения; `null` — не слать заголовок. */
  distToken?: string | null;
  notify?: (db: DbClient, run: SelfUpdateRun) => Promise<void>;
}

/**
 * Отказ ЗАПУСТИТЬ обновление — не сбой. Причина совпадает с `blockedReason`
 * статуса, маршрут превращает её в 409, а не 500.
 */
export class SelfUpdateRefusal extends Error {
  constructor(
    public readonly reason: SelfUpdateBlockedReason,
    message: string,
  ) {
    super(message);
    this.name = 'SelfUpdateRefusal';
  }
}

/* ────────────────────────── состояние в settings ────────────────────────── */

/**
 * Строка `settings` — чужой диск: её могли поправить руками, обрезать
 * бэкапом, записать старой версией панели. Битый JSON здесь означает «данных
 * нет», а не упавшую карточку обновления.
 */
function readJson<T>(db: DbClient, key: string): T | null {
  const raw = getSetting(db, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Последняя проверка `releases/latest` — версия из сети, не с диска. */
export function readLatest(db: DbClient): SelfUpdateLatest | null {
  return readJson<SelfUpdateLatest>(db, SELF_UPDATE_SETTING_KEYS.latest);
}

/** Последний прогон обновления — ручной или ночной. */
export function readLastRun(db: DbClient): SelfUpdateRun | null {
  return readJson<SelfUpdateRun>(db, SELF_UPDATE_SETTING_KEYS.lastRun);
}

function writeLastRun(db: DbClient, run: SelfUpdateRun): void {
  setSetting(db, SELF_UPDATE_SETTING_KEYS.lastRun, JSON.stringify(run));
}

/** Тумблер из настроек платформы. Ключа нет — выключено (решение владельца). */
export function isAutoUpdateEnabled(db: DbClient): boolean {
  return getSetting(db, SELF_UPDATE_SETTING_KEYS.autoEnabled) === 'true';
}

/**
 * Есть ли в очереди незавершённое задание — ЛЮБОГО типа. Обновление рестартует
 * панель, а с ней и воркер: оборванный деплой ещё пережить можно, оборванный
 * restore базы — нет.
 */
export function isQueueBusy(db: DbClient): boolean {
  return (
    db
      .select({ id: jobs.id })
      .from(jobs)
      .where(inArray(jobs.status, ['queued', 'running']))
      .limit(1)
      .all().length > 0
  );
}

/* ────────────────────────── проверка релиза ────────────────────────── */

/**
 * Спросить у GitHub `releases/latest` и запомнить ответ.
 *
 * НИКОГДА НЕ БРОСАЕТ. Эту функцию зовут и планировщик, и маршрут, и оба
 * обязаны пережить лимит GitHub, обрыв TLS и мусор в теле. Любая беда
 * записывается в `error`, а прошлая `version` остаётся на месте: карточка
 * обновления показывает последнюю ИЗВЕСТНУЮ версию плюс жалобу, а не пустоту.
 *
 * Годным считается только релиз, из тега которого получается номер версии И у
 * которого есть оба ассета — `*linux-x64.tar.gz` и `*.tar.gz.sig`. Иначе CLI
 * на хосте всё равно откажется ставить (подпись проверяется ДО `tar`), и
 * показывать такую версию как доступную — врать кнопке.
 */
export async function checkLatestRelease(
  db: DbClient,
  deps: SelfUpdateDeps = {},
): Promise<SelfUpdateLatest> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = new Date(deps.now?.() ?? Date.now()).toISOString();
  const prev = readLatest(db);

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'freim-deploy-panel',
  };
  if (prev?.etag) headers['If-None-Match'] = prev.etag;
  // Та же переменная, что читает CLI из `.env` (юнит панели грузит его через
  // EnvironmentFile): приватный dist-репозиторий и лимит анонима 60/час.
  const token = deps.distToken === undefined ? process.env.FD_DIST_TOKEN || null : deps.distToken;
  if (token) headers.Authorization = `Bearer ${token}`;

  let next: SelfUpdateLatest;
  try {
    const res = await fetchImpl(
      `https://api.github.com/repos/${SELF_UPDATE_DIST_REPO}/releases/latest`,
      { headers, signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS) },
    );
    if (res.status === 304 && prev) {
      // Ничего не изменилось — и это ответ, а не ошибка: `error` снимаем.
      next = { ...prev, checkedAt: now, error: undefined };
    } else if (!res.ok) {
      next = {
        version: prev?.version ?? null,
        tag: prev?.tag,
        etag: prev?.etag,
        checkedAt: now,
        error: `GitHub ответил HTTP ${res.status}`,
      };
    } else {
      const body = (await res.json()) as { tag_name?: string; assets?: { name: string }[] };
      const version = normalizeReleaseTag(body.tag_name ?? '');
      const names = (body.assets ?? []).map((a) => a.name);
      const signed =
        names.some((n) => n.endsWith('linux-x64.tar.gz')) &&
        names.some((n) => n.endsWith('.tar.gz.sig'));
      // etag в ветках негодного релиза НЕ сохраняем: с ним следующая проверка
      // получила бы 304 и сняла бы ошибку, так и не увидев исправленный релиз.
      if (!version) {
        next = {
          version: prev?.version ?? null,
          tag: prev?.tag,
          checkedAt: now,
          error: `тег релиза не похож на версию: ${body.tag_name ?? '(пусто)'}`,
        };
      } else if (!signed) {
        next = {
          version: prev?.version ?? null,
          tag: prev?.tag,
          checkedAt: now,
          error: `у релиза ${body.tag_name} нет подписанного linux-x64 тарбола`,
        };
      } else {
        next = {
          version,
          tag: body.tag_name,
          etag: res.headers.get('etag') ?? undefined,
          checkedAt: now,
        };
      }
    }
  } catch (err) {
    next = {
      version: prev?.version ?? null,
      tag: prev?.tag,
      etag: prev?.etag,
      checkedAt: now,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  setSetting(db, SELF_UPDATE_SETTING_KEYS.latest, JSON.stringify(next));
  return next;
}

/* ────────────────────────── состояние юнита ────────────────────────── */

function exec(deps: SelfUpdateDeps) {
  return (
    deps.execFileImpl ??
    ((file: string, args: string[]) => execFileAsync(file, args, { timeout: SYSTEMCTL_TIMEOUT_MS }))
  );
}

/**
 * Что systemd думает о `fd-selfupdate.service`. Без sudo: `systemctl show`
 * читает кто угодно.
 *
 * `LoadState=not-found` проверяется ПЕРВЫМ: у ненайденного юнита
 * `ActiveState=inactive`, и порядок наоборот выдал бы «idle» за «юнита нет».
 * Любая беда с самим вызовом (нет systemctl на macOS разработчика, таймаут) —
 * тоже `missing`: панель обязана нарисовать карточку, а `missing` в интерфейсе
 * это подсказка «обновите один раз вручную», а не ошибка.
 */
export async function readUnitState(
  deps: SelfUpdateDeps = {},
): Promise<{ state: SelfUpdateUnitState; exitStatus: number | null }> {
  try {
    const { stdout } = await exec(deps)('systemctl', [
      'show',
      SELF_UPDATE_UNIT,
      '--property=LoadState,ActiveState,SubState,Result,ExecMainStatus',
    ]);
    const props: Record<string, string> = {};
    for (const line of stdout.split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) props[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    const raw = props.ExecMainStatus;
    const exitStatus = raw === undefined || raw === '' ? null : Number(raw);

    if (props.LoadState === 'not-found') return { state: 'missing', exitStatus };
    if (
      props.ActiveState === 'active' ||
      props.ActiveState === 'activating' ||
      props.ActiveState === 'deactivating'
    ) {
      return { state: 'running', exitStatus };
    }
    if (props.ActiveState === 'failed') return { state: 'failed', exitStatus };
    return { state: 'idle', exitStatus };
  } catch {
    return { state: 'missing', exitStatus: null };
  }
}

/**
 * Журнал юнита — то единственное, что объясняет провал.
 *
 * Панель состоит в группе `systemd-journal`, sudo не нужен. Отдельная функция,
 * а НЕ `getServiceUnitLogs`: тот по замку ROADMAP §3.50 читает только юниты,
 * записанные в БД, и ослаблять его ради одного имени нельзя. Число строк
 * зажато — параметр приходит из query. Любая беда → пустой список: журнала
 * может не быть вовсе (юнит ни разу не запускался), и это не повод на 500.
 */
export async function readUnitJournal(deps: SelfUpdateDeps = {}, lines = 200): Promise<string[]> {
  const n = Math.min(Math.max(Math.trunc(lines) || 1, 1), 2000);
  try {
    const { stdout } = await exec(deps)('journalctl', [
      '-u',
      SELF_UPDATE_UNIT,
      '-n',
      String(n),
      '--no-pager',
      '-o',
      'cat',
    ]);
    const out = stdout.split('\n');
    if (out[out.length - 1] === '') out.pop();
    return out;
  } catch {
    return [];
  }
}

/* ────────────────────────── разрешение pending ────────────────────────── */

/**
 * Довести незакрытый прогон до ответа.
 *
 * Прогон пишется как `pending` ДО запуска юнита и остаётся таким, пока панель
 * не поднимется заново, — дописать результат из умирающего процесса некому.
 * Значит, закрывает его следующий процесс, при первом же взгляде на статус.
 *
 * Порядок проверок именно такой:
 *   1. состояние юнита спрашивается ВСЕГДА и ПЕРВЫМ;
 *   2. `running` → остаёмся `pending`, ЧЕМ БЫ НИ БЫЛА версия. Ветка `update`
 *      CLI переставляет symlink и рестартует панель ДО своих healthcheck'ов —
 *      новая версия уже отвечает на запросы, а откат ещё возможен (см. шапку
 *      файла). Записать здесь `success` значило бы соврать в уведомлении и
 *      снять с планировщика защиту `failed-before`;
 *   3. версия сменилась, юнит `idle` или `missing` → `success` (юнит доработал
 *      и вышел, `toVersion` = текущая);
 *   4. версия сменилась, юнит `failed` → `failed`: systemd объявил прогон
 *      провалившимся, и его слово сильнее номера на диске;
 *   5. версия та же — прежний разбор: `failed` → провал (CLI откатился, версия
 *      потому и не сменилась); `idle` в первую минуту после старта
 *      (`PENDING_GRACE_MS`) — ждём (юнит ещё стоит в очереди systemd, а
 *      `ExecMainStatus` там от ПРОШЛОГО прогона), после — `noop` («Already on
 *      X») при коде 0 или неизвестном коде и `failed` при ненулевом;
 *      `missing` — ждём до `PENDING_STALE_MS`, потом `failed`.
 *
 * Потолок `PENDING_STALE_MS` — только для `missing`. У `running` своего
 * потолка здесь нет и не нужно: его держит `TimeoutStartSec=2700` самого
 * юнита, после которого systemd переводит его в `failed`, и прогон закроется
 * веткой 4 или 5.
 *
 * Уведомление уходит РОВНО ОДИН РАЗ на переход из `pending`: маркер
 * `notifiedAt`, то, что не-`pending` запись сюда больше не заходит, и
 * модульный `resolving` ниже — без него два перекрывающихся читателя (опрос
 * карточки и тик планировщика, две вкладки) успевали оба прочитать `pending`
 * за время `await readUnitState` и оба отправить сообщение.
 */
let resolving: Promise<SelfUpdateRun | null> | null = null;

/** Сбросить in-flight-guard между тестами: модульное состояние переживает `beforeEach`. */
export function resetSelfUpdateInflight(): void {
  resolving = null;
}

export function resolvePendingRun(
  db: DbClient,
  deps: SelfUpdateDeps = {},
): Promise<SelfUpdateRun | null> {
  // Второй вошедший получает ТОТ ЖЕ промис, а не свой проход: между чтением
  // `lastRun` и записью результата стоит `await`, и без этого замка оба
  // читателя видели бы `pending` и оба слали бы уведомление.
  if (resolving) return resolving;
  resolving = resolvePendingRunOnce(db, deps).finally(() => {
    resolving = null;
  });
  return resolving;
}

async function resolvePendingRunOnce(
  db: DbClient,
  deps: SelfUpdateDeps,
): Promise<SelfUpdateRun | null> {
  const run = readLastRun(db);
  if (!run) return null;
  if (run.result !== 'pending') return run;

  const nowMs = deps.now?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const current = (deps.currentVersion ?? appVersion)();

  const { state, exitStatus } = await readUnitState(deps);
  // Вето юнита: пока он работает, исхода нет — версия могла уже смениться, но
  // откат впереди. Ни записи, ни уведомления.
  if (state === 'running') return run;

  let result: SelfUpdateRun['result'];
  let toVersion = run.toVersion;

  if (current !== run.fromVersion) {
    // Юнит уже не работает: `failed` — systemd объявил провал (символ мог
    // переставиться, а prune/healthcheck упасть); иначе обновление доехало.
    result = state === 'failed' ? 'failed' : 'success';
    if (result === 'success') toVersion = current;
  } else {
    const startedMs = Date.parse(run.startedAt);
    // Испорченный `startedAt` (правка руками, старый формат) считается
    // бесконечно старым: лучше закрыть прогон, чем оставить его вечным.
    const ageMs = Number.isFinite(startedMs) ? nowMs - startedMs : Number.POSITIVE_INFINITY;

    if (state === 'missing') {
      if (ageMs <= PENDING_STALE_MS) return run;
      result = 'failed';
    } else if (state === 'failed') {
      result = 'failed';
    } else if (ageMs < PENDING_GRACE_MS) {
      // Юнит ещё не успел стартовать — см. PENDING_GRACE_MS.
      return run;
    } else {
      // `exitStatus === null` — «неизвестно» (юнит ни разу не запускался,
      // свойство пустое), а не провал: провал приходит через `failed`.
      result = exitStatus !== null && exitStatus !== 0 ? 'failed' : 'noop';
    }
  }

  // Результат фиксируем ДО уведомления: упавший Telegram не должен оставить
  // прогон вечно висящим в `pending`.
  const resolved: SelfUpdateRun = { ...run, result, toVersion, finishedAt: nowIso };
  writeLastRun(db, resolved);
  await notifyRun(db, deps, resolved, nowIso);
  return resolved;
}

/**
 * Отправить уведомление об исходе и пометить прогон отправленным.
 *
 * `notifiedAt` ставится и после НЕудачной отправки: он значит «попытка была»,
 * а второй попытки всё равно не будет — запись уже не `pending`.
 */
async function notifyRun(
  db: DbClient,
  deps: SelfUpdateDeps,
  run: SelfUpdateRun,
  nowIso: string,
): Promise<void> {
  const notify = deps.notify ?? sendPanelUpdateNotification;
  try {
    await notify(db, run);
  } catch (err) {
    console.error(
      `[self-update] уведомление о прогоне не ушло: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  run.notifiedAt = nowIso;
  writeLastRun(db, run);
}

/* ────────────────────────── сводка и старт ────────────────────────── */

/** `compareReleaseVersions` бросает на мусоре; строка из settings — чужая. */
function isNewer(latest: string | null | undefined, current: string): boolean {
  if (!latest || current === DEV_VERSION) return false;
  try {
    return compareReleaseVersions(latest, current) > 0;
  } catch {
    return false;
  }
}

/**
 * Всё, что карточке обновления нужно нарисовать, — одним ответом.
 *
 * Перед сборкой закрывает `pending`: иначе после рестарта панель показывала бы
 * «обновление идёт» до следующего клика.
 *
 * Порядок `blockedReason` — от самого объясняющего к самому проходному:
 * `dev` (мы вообще не в релизе) → `unit_missing` (юнита нет, надо один раз
 * вручную) → `running` (уже идёт) → `no_update` (нечего ставить) →
 * `queue_busy` (можно, но не сейчас). Человек должен читать первую настоящую
 * причину, а не последнюю.
 */
export async function getSelfUpdateStatus(
  db: DbClient,
  deps: SelfUpdateDeps = {},
): Promise<SelfUpdateStatus> {
  const lastRun = await resolvePendingRun(db, deps);
  const currentVersion = (deps.currentVersion ?? appVersion)();
  const latest = readLatest(db);
  const updateAvailable = isNewer(latest?.version, currentVersion);
  const { state: unit } = await readUnitState(deps);
  const queueBusy = isQueueBusy(db);

  let blockedReason: SelfUpdateBlockedReason | null = null;
  if (currentVersion === DEV_VERSION) blockedReason = 'dev';
  else if (unit === 'missing') blockedReason = 'unit_missing';
  // `lastRun.result === 'pending'` — не дубль состояния юнита: юнит мог
  // выгрузиться между опросом в `resolvePendingRun` и этим, и без сверки с
  // записью панель разрешила бы второй старт поверх идущего обновления.
  else if (unit === 'running' || lastRun?.result === 'pending') blockedReason = 'running';
  else if (!updateAvailable) blockedReason = 'no_update';
  else if (queueBusy) blockedReason = 'queue_busy';

  return {
    currentVersion,
    latest,
    updateAvailable,
    unit,
    queueBusy,
    canStart: blockedReason === null,
    blockedReason,
    auto: {
      enabled: isAutoUpdateEnabled(db),
      windowStartHour: SELF_UPDATE_AUTO_WINDOW.startHour,
      windowEndHour: SELF_UPDATE_AUTO_WINDOW.endHour,
    },
    lastRun,
  };
}

/**
 * Попросить systemd обновить панель. Возвращает запись прогона; отказ — это
 * `SelfUpdateRefusal` с той же причиной, что показывает статус.
 *
 * Запись `pending` идёт СТРОГО ДО `systemctl start`. Юнит убивает панель
 * рестартом — дописать что-либо после запуска может уже не успеть никто, и
 * прогон, о котором не осталось записи, был бы обновлением-призраком:
 * непонятно, кто и что запускал.
 */
export async function startSelfUpdate(
  db: DbClient,
  opts: { trigger: SelfUpdateTrigger; actor?: string },
  deps: SelfUpdateDeps = {},
): Promise<SelfUpdateRun> {
  const status = await getSelfUpdateStatus(db, deps);
  if (status.blockedReason) {
    throw new SelfUpdateRefusal(status.blockedReason, REFUSAL_TEXT[status.blockedReason]);
  }
  // `blockedReason === null` уже означает `updateAvailable`, то есть версия
  // есть; проверка — только чтобы это видел и компилятор.
  const target = status.latest?.version;
  if (!target) throw new SelfUpdateRefusal('no_update', REFUSAL_TEXT.no_update);

  const nowIso = new Date(deps.now?.() ?? Date.now()).toISOString();
  const run: SelfUpdateRun = {
    startedAt: nowIso,
    fromVersion: status.currentVersion,
    toVersion: target,
    trigger: opts.trigger,
    ...(opts.actor ? { actor: opts.actor } : {}),
    result: 'pending',
  };
  writeLastRun(db, run);

  try {
    await exec(deps)('sudo', [...SELF_UPDATE_START_ARGV]);
  } catch (err) {
    // Не отказ, а сбой: systemd есть, юнит есть, а старт не прошёл (sudoers
    // разъехался, юнит замаскирован). Прогон закрываем сразу — ждать смены
    // версии здесь нечего.
    //
    // И обязательно УВЕДОМЛЯЕМ. Ручной путь про это узнает из 500 в ответе на
    // клик, а ночной — ни от кого: тик пишет `console.error` в журнал, куда
    // владелец не смотрит, и парк молча стоит на старой версии, пока кто-то не
    // откроет карточку. Причина едет в самой записи (`error`), потому что
    // журнала у не стартовавшего юнита нет.
    const message = redactSecretsInText(err instanceof Error ? err.message : String(err)).slice(
      0,
      MAX_START_ERROR_LEN,
    );
    const failed: SelfUpdateRun = {
      ...run,
      result: 'failed',
      finishedAt: nowIso,
      error: message,
    };
    writeLastRun(db, failed);
    await notifyRun(db, deps, failed, nowIso);
    throw new Error(`не удалось запустить ${SELF_UPDATE_UNIT}: ${message}`);
  }
  return run;
}
