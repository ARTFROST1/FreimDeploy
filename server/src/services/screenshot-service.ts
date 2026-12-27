import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, existsSync, readFileSync } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { projects, projectScreenshots } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  SCREENSHOT_BROWSER_CANDIDATES,
  SCREENSHOT_BROWSER_ENV,
  SCREENSHOT_MAX_BYTES,
  SCREENSHOT_VIEWPORT,
  SCREENSHOT_FILE_EXT,
  SCREENSHOT_CONTENT_TYPE,
} from '@fd/shared';
import { isPrivateAddress } from '../lib/private-address.js';
import { projectPublicDomain } from './favicon-service.js';

/**
 * Съёмщик превью (§3.12): панель показывает на карточке «Продакшн» настоящую
 * главную страницу проекта вместо фирменной заглушки.
 *
 * Роль та же, что у `favicon-service.ts`: ассет, который панель добыла сама и
 * отдаёт со СВОЕГО origin. На этом сходство кончается.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ДВЕ ГРАНИЦЫ, И ОБЕ ОБЯЗАТЕЛЬНЫ
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Фавиконка — это разбор чужих БАЙТОВ. Здесь работает движок, который
 * ИСПОЛНЯЕТ чужой JavaScript на хосте, где лежат приватные SSH-ключи ко всем
 * клиентским серверам (карта docs/map/security.md). Отсюда две независимые
 * границы:
 *
 *   ИЗОЛЯЦИЯ ПРОЦЕССА — браузер запускает НЕ ЭТОТ ФАЙЛ. Его поднимает
 *     отдельный юнит `fd-screenshot@<id>.service` от непривилегированного
 *     `fd-screenshot` (`scripts/fd-screenshot@.service`,
 *     `scripts/fd-screenshot-run`). Запусти панель браузер в своём процессе —
 *     эксплойт в рендерере оказался бы с правами панели, то есть в двух шагах
 *     от root'а на всём парке.
 *   ПЕРИМЕТР SSRF — этот файл. Изолированный браузер сам по себе спокойно
 *     ходит на `127.0.0.1` (API самой панели), в локальную сеть и на
 *     `localtest.me`; изоляция про сеть не знает ничего.
 *
 * Изоляция без периметра — это SSRF из превью. Периметр без изоляции — чужой
 * JS рядом с ключами от парка. Ни одна половина в одиночку не годится.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ПЕРИМЕТР: почему модель ПОЛОЖИТЕЛЬНАЯ
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Проверка URL до запуска браузера не значит про его запросы РОВНО НИЧЕГО:
 * браузер ходит в сеть сам — свой DNS, свои редиректы, подресурсы, `fetch()`
 * из скрипта страницы, WebSocket. Между нашим `lookup()` и запросом браузера
 * владелец домена успевает поменять DNS-ответ (DNS-rebinding), а
 * `fetch('http://169.254.169.254/')` из страницы нашей проверки не касался
 * вовсе.
 *
 * Чёрные списки тут бесполезны по построению: `localtest.me` резолвится в
 * `127.0.0.1`, адрес записывается десятичным числом (`http://2130706433/`),
 * восьмеричным, шестнадцатеричным, IPv4-mapped IPv6. Поэтому разрешён ровно
 * ОДИН хост, доказанный публичным, и ровно ОДИН порт.
 *
 * Четыре слоя, каждый самостоятельный:
 *
 *  1. **Домен только из своей БД** (`projectPublicDomain`: свой домен, иначе
 *     платформенный `<имя>.<домен платформы сервера>`),
 *     никогда из параметра запроса. Тот же принцип, что у фавиконок.
 *  2. **Резолвим сами и проверяем каждый адрес** `isPrivateAddress`. Хоть один
 *     непубличный — отказ ДО того, как задание вообще написано на диск.
 *  3. **Передаём раннеру ПРОВЕРЕННЫЙ АДРЕС, а не только URL** — и раннер
 *     прибивает к нему резолвинг браузера:
 *     `--host-resolver-rules=MAP <домен> <ip>:443,MAP * ~NOTFOUND`. Первое
 *     правило лишает браузер собственного DNS (rebinding нечего перевязывать —
 *     запроса к DNS не будет), второе убивает ВСЁ остальное: чужие хосты,
 *     IP-литералы, `localhost`, метаданные облака.
 *  4. **Канарейка на каждой съёмке** (`proveResolverPinned`) — мы не верим
 *     флагу на слово, а доказываем его действие на ЭТОЙ сборке браузера
 *     прежде, чем открыть чужой сайт. См. комментарий у функции.
 *
 * **Чего здесь больше НЕТ, и это честная цена.** Пятым слоем в панельной
 * версии стоял перехват запросов с белым списком хоста: он существует только в
 * CDP, то есть только пока браузер живёт в нашем процессе. Изоляция его
 * забрала. Потери периметра нет — слой 3 и так оставляет ровно один достижимый
 * хост, а слой 5 был страховкой на случай будущей регрессии флага; ровно эту
 * страховку теперь несёт канарейка, и несёт лучше: она проверяет не то, что мы
 * написали фильтр, а то, что замок ДЕРЖИТ.
 *
 * **Цена одного хоста, измеренная живьём (2026-09-04).** Сайты, которые
 * продукт и деплоит, — самодостаточные: их CSS, шрифты и картинки раздаёт наш
 * же Caddy с того же домена, и превью выходит точным. Сайт, тянущий ассеты со
 * стороннего хоста (CDN, Google Fonts, картинки с отдельного поддомена),
 * потеряет их в кадре. Это осознанная цена: разрешить «ну хотя бы поддомены»
 * значит впустить хост, публичность которого мы не проверяли, а
 * `evil.shop.example.com` ничем не лучше `evil.tld`.
 *
 * **Съёмка — best-effort.** Браузера или съёмщика на хосте нет — превью нет, и
 * это ШТАТНОЕ состояние (см. `packages/shared/src/constants/screenshot.ts`:
 * браузер сознательно не поехал в тарбол).
 */

/* ────────────────────────── контракт с раннером ────────────────────────── */

/**
 * Корень каталогов обмена. На диске ЗАМОРОЖЕН вместе с остальным
 * легаси-именованием (рамка `AGENTS.md`) — это путь на чужих серверах.
 *
 *   in/  2750 frostdeploy:fd-screenshot — пишем мы, съёмщик только читает.
 *   out/ 2750 fd-screenshot:frostdeploy — пишет съёмщик, мы только читаем.
 *
 * Каталоги заводит `fd-screenshot-setup --install`; их отсутствие — это не
 * поломка, а «съёмщик не установлен».
 */
export const SCREENSHOT_JOB_ROOT = '/var/lib/frostdeploy/screenshots';

/**
 * Куда на самом деле смотреть. Переопределение — тест-хук (конвенция
 * `FD_SCREENSHOT_SANDBOX` у раннера, `FD_DB_SANDBOX` у хелперов БД): дать
 * тестам временное дерево вместо каталога, который на машине разработчика
 * заводится только root'ом.
 *
 * Привилегий переменная не даёт. Выставить её может лишь тот, кто уже
 * управляет окружением процесса панели, а кадр всё равно проходит проверку
 * `O_NOFOLLOW` + владелец-`fd-screenshot` (`readShooterFile`) — то есть
 * подсунуть через неё чужие байты в базу нельзя.
 */
function jobRootFrom(deps: ScreenshotDeps): string {
  return deps.jobRoot ?? process.env.FD_SCREENSHOT_JOB_ROOT ?? SCREENSHOT_JOB_ROOT;
}

/** Unix-юзер съёмщика: его uid обязан стоять на кадре (см. `readShooterFile`). */
export const SCREENSHOT_UNIX_USER = 'fd-screenshot';

/** Шаблонный юнит; `%i` — идентификатор задания. */
const UNIT_TEMPLATE = 'fd-screenshot@';

/**
 * Идентификатор задания. Он становится и частью ПУТИ (`in/<id>.job`), и именем
 * инстанса юнита, поэтому форма прибита белым списком с обеих сторон:
 * дословно та же проверка стоит в `scripts/fd-screenshot-run`. Точка запрещена
 * в том числе — она открывает `..`.
 */
export const SCREENSHOT_JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/**
 * Путь канарейки. Раннер принимает канареечное задание ТОЛЬКО с этим путём —
 * так задание нельзя превратить в «сходи куда-нибудь по http».
 */
const CANARY_PATH = '/fd-screenshot-canary';

/**
 * Потолок на один `systemctl start`. Юнит держит свой (`TimeoutStartSec=60`),
 * этот стоит снаружи на случай, если не ответит сам systemd: HTTP-запрос
 * владельца синхронный, и висеть вечно ему нельзя.
 */
const UNIT_START_TIMEOUT_MS = 70_000;

/**
 * Сколько ждать после выхода браузера, прежде чем судить канарейку.
 * Соединение могло долететь на слушатель уже после того, как процесс
 * завершился, — а судим мы именно по соединению.
 */
const CANARY_SETTLE_MS = 200;

/**
 * Подпись WebP. У формата она РАЗОРВАНА: `RIFF` в начале, длина файла
 * четырьмя байтами следом, и только потом `WEBP`. Поэтому проверяются два
 * куска, а не один префикс, — иначе под сигнатурой прошёл бы любой RIFF
 * (wav, avi), а маршрут байтов объявляет картинку.
 */
const WEBP_MAGIC_RIFF = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC_FORMAT = Buffer.from('WEBP', 'ascii');

/**
 * Кадры, снятые до 07.09.2026, лежат в БД как PNG и отдаются по своему
 * `content_type` из строки. Здесь подпись нужна только для СВЕЖЕГО кадра от
 * съёмщика, а он с той же даты всегда WebP.
 */
function looksLikeWebp(bytes: Buffer): boolean {
  return (
    // Проверка длины ИЗБЫТОЧНА по построению — `subarray` за границей отдаёт
    // короткий буфер, и `equals` на нём уже false; мутация «снять её» тестов
    // не роняет, и это норма, а не дыра в замке. Оставлена как явное
    // утверждение о минимальном размере подписи (12 байт), чтобы следующий
    // читатель не выводил его из поведения `subarray`.
    bytes.byteLength >= 12 &&
    bytes.subarray(0, 4).equals(WEBP_MAGIC_RIFF) &&
    bytes.subarray(8, 12).equals(WEBP_MAGIC_FORMAT)
  );
}

const execFileAsync = promisify(execFile);
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/* ────────────────────────── результат ────────────────────────── */

export type ScreenshotFailureCode =
  /** У проекта нет прикреплённого домена — снимать нечего. */
  | 'no-domain'
  /** Браузера на хосте нет. НЕ ошибка: превью просто не поддержано. */
  | 'no-browser'
  /** Браузер есть, а съёмщик не установлен (`fd-screenshot-setup --install`). */
  | 'no-shooter'
  /** Домен резолвится в непубличный адрес — отказ до всякого задания. */
  | 'private-address'
  /** DNS не дал адресов. */
  | 'dns'
  /** Уже снимаем: одна съёмка на панель за раз. */
  | 'busy'
  /** Периметр не доказан канарейкой — браузер НЕ заперт, съёмку не ведём. */
  | 'guard-broken'
  /** Кадр не влез в `SCREENSHOT_MAX_BYTES`. */
  | 'too-large'
  /** Всё остальное: сайт не ответил, страница не отрисовалась, юнит упал. */
  | 'capture';

export interface ScreenshotSuccess {
  ok: true;
  /** `unchanged` — байты те же, что уже лежат; строку не трогали. */
  status: 'stored' | 'unchanged';
  sourceUrl: string;
  etag: string;
  byteSize: number;
  width: number;
  height: number;
}

export interface ScreenshotFailure {
  ok: false;
  code: ScreenshotFailureCode;
  message: string;
  /**
   * Лёг ли отказ в `failed_at`/`failure`.
   *
   * `false` бывает штатно: у схемы `bytes` — NOT NULL, то есть строки без
   * кадра не существует, и записывать ПЕРВЫЙ в жизни проекта провал физически
   * некуда. Это не недосмотр схемы, а её решение — провал живёт рядом с
   * кадром, а не вместо него, чтобы пятиминутное падение сайта не стирало
   * вчерашнее превью (см. `packages/db/src/schema/project-screenshots.ts`).
   * Поэтому первый провал вызывающий обязан показать САМ, из ответа.
   */
  persisted: boolean;
}

export type ScreenshotResult = ScreenshotSuccess | ScreenshotFailure;

export class ScreenshotRefusal extends Error {
  constructor(
    readonly code: ScreenshotFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'ScreenshotRefusal';
  }
}

/* ────────────────────────── что умеет этот хост ────────────────────────── */

/**
 * Путь к браузеру или `null`.
 *
 * Панель браузер САМА НЕ ЗАПУСКАЕТ — этот поиск нужен ей ровно для одного:
 * ответить интерфейсу, есть ли на хосте чем снимать, чтобы не рисовать кнопку,
 * которая всегда падает. Порядок из контракта (`@fd/shared`) обязан совпадать
 * с порядком в `scripts/fd-screenshot-run`: разъедутся — панель отчитается
 * «снято системным chromium», а снимал скачанный.
 *
 * `exists` вынесен параметром, чтобы тест мог доказать ПОРЯДОК, не раскладывая
 * файлы по настоящим системным путям.
 */
export function findBrowserExecutable(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const override = env[SCREENSHOT_BROWSER_ENV]?.trim();
  if (override) return exists(override) ? override : null;
  return SCREENSHOT_BROWSER_CANDIDATES.find((candidate) => exists(candidate)) ?? null;
}

/**
 * uid юзера-съёмщика — тот, чьё имя обязано стоять на кадре.
 *
 * Читаем `/etc/passwd` напрямую, потому что у Node нет `getpwnam`, а звать
 * `id -u` ради одного числа — это процесс на каждую съёмку. Файл
 * общедоступен на чтение по построению.
 *
 * Не нашли — это НЕ «пропускаем проверку»: значит съёмщик не установлен, и
 * съёмки быть не должно (см. `readShooterFile`, политика «запрещено, если не
 * доказано обратное»).
 */
export function shooterUid(passwdPath = '/etc/passwd'): number | null {
  let text: string;
  try {
    text = readFileSync(passwdPath, 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    const fields = line.split(':');
    if (fields[0] !== SCREENSHOT_UNIX_USER) continue;
    const uid = Number(fields[2]);
    return Number.isInteger(uid) && uid >= 0 ? uid : null;
  }
  return null;
}

/** Точки, которые тест подменяет; в проде — настоящие. */
export interface ScreenshotDeps {
  resolveHost?: (host: string) => Promise<string[]>;
  findBrowser?: () => string | null;
  /** Корень каталогов обмена; тест подставляет временное дерево. */
  jobRoot?: string;
  /** Запуск инстанса юнита — в тесте фальшивка, играющая раннера. */
  startUnit?: (jobId: string) => Promise<UnitRun>;
  /** uid, которому обязан принадлежать кадр; `null` — съёмщика на хосте нет. */
  frameOwnerUid?: () => number | null;
}

export interface UnitRun {
  ok: boolean;
  /** Что сказал systemctl, если не ок. Для диагностики владельцу. */
  detail: string;
}

/**
 * Готов ли хост снимать: есть браузер И развёрнут съёмщик.
 *
 * Два условия, а не одно, потому что они ломаются по отдельности и лечатся
 * одинаково (`sudo fd-screenshot-setup --install`), а вот выглядят по-разному:
 * бинарник может лежать от системного chromium, поставленного админом руками,
 * при полном отсутствии юзера, юнита и каталогов обмена. Кнопка съёмки в таком
 * состоянии всегда падала бы — а кнопка, которая всегда падает, хуже
 * отсутствующей.
 */
export function shooterState(deps: ScreenshotDeps = {}): { browser: boolean; dirs: boolean } {
  const root = jobRootFrom(deps);
  return {
    browser: (deps.findBrowser ?? findBrowserExecutable)() !== null,
    dirs: existsSync(join(root, 'in')) && existsSync(join(root, 'out')),
  };
}

/* ────────────────────────── DNS-guard ────────────────────────── */

/**
 * Адрес, к которому прибиваем браузер.
 *
 * Проверяем ВСЕ адреса домена, а прибиваем первый: домен, у которого хоть
 * один A-record смотрит внутрь, — это домен, приготовленный для нас, и
 * выбирать из таких «хороший» бессмысленно.
 */
export async function resolvePinnedAddress(
  host: string,
  resolveHost: (name: string) => Promise<string[]> = defaultResolve,
): Promise<string> {
  let addresses: string[];
  try {
    addresses = await resolveHost(host);
  } catch (err) {
    throw new ScreenshotRefusal(
      'dns',
      `Домен ${host} не резолвится: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (addresses.length === 0) {
    throw new ScreenshotRefusal('dns', `DNS не дал адресов для ${host}`);
  }
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw new ScreenshotRefusal(
        'private-address',
        `${host} резолвится в непубличный адрес ${address} — съёмка отклонена`,
      );
    }
  }
  return addresses[0]!;
}

async function defaultResolve(host: string): Promise<string[]> {
  const rows = await lookup(host, { all: true });
  return rows.map((row) => row.address);
}

/* ────────────────────────── задание ────────────────────────── */

/**
 * Задание съёмщику.
 *
 * ЭТО КОНТРАКТ. Читающая половина — `scripts/fd-screenshot-run`, она на
 * TypeScript не смотрит и смотреть не может; замок на совпадение —
 * `scripts/__tests__/screenshot-contract.test.ts`, который гоняет НАСТОЯЩИЙ
 * раннер против заданий, собранных ЭТОЙ функцией.
 *
 * Форма — строки `ключ=значение`, ровно четыре ключа. Не JSON: разбирать JSON
 * в bash нечем, и «почти разбор» кавычек в shell — это способ получить
 * инъекцию там, где её не ждали.
 *
 *   mode  — `capture` (снять сайт) или `canary` (доказать периметр).
 *   url   — что открыть.
 *   host  — имя, к которому раннер прибьёт резолвинг.
 *   ip    — ПРОВЕРЕННЫЙ нами публичный адрес этого имени.
 *
 * Почему в задании есть и `url`, и `host`, хотя хост виден в URL: правило
 * резолвинга строится по `host`, навигация идёт по `url`, и разъехаться им
 * нельзя. Достать хост из URL в bash — значит написать парсер URL в языке без
 * парсера URL; вместо этого хост едет отдельным полем, а раннер проверяет
 * связь префиксом `https://<host>/`.
 *
 * Почему ip передаётся, а не резолвится раннером: решение «этот адрес
 * публичный» принимает панель, у которой есть `isPrivateAddress` и вся
 * история проекта. Раннер — недоверенная половина, он вокруг чужого
 * JavaScript; ему передают вердикт, а не право его выносить.
 *
 * Порт в задании отсутствует намеренно: он всегда 443 (Caddy) и живёт
 * константой в раннере — значение, которое обязано быть ровно одним, лучше
 * держать константой, чем валидировать.
 */
export interface ScreenshotJob {
  mode: 'capture' | 'canary';
  url: string;
  host: string;
  ip: string;
}

export function buildJobFile(job: ScreenshotJob): string {
  // Перевод строки в значении разрезал бы одну строку задания на две, то есть
  // позволил бы дописать ключ мимо проверки. Ни одно из полей его содержать не
  // может по построению, но проверка стоит копейки, а стоит на границе.
  for (const [key, value] of Object.entries(job)) {
    if (/[\r\n]/.test(String(value))) {
      throw new ScreenshotRefusal('capture', `перевод строки в поле задания ${key}`);
    }
  }
  return `mode=${job.mode}\nurl=${job.url}\nhost=${job.host}\nip=${job.ip}\n`;
}

/** Новый идентификатор задания: 16 hex-символов — форма из `SCREENSHOT_JOB_ID_RE`. */
function newJobId(): string {
  return randomBytes(8).toString('hex');
}

async function writeJob(inDir: string, jobId: string, job: ScreenshotJob): Promise<void> {
  // 0640: каталог setgid, группа — fd-screenshot, то есть съёмщик читает и
  // никто больше. Тот же режим, что даёт UMask=0027 у юнита.
  await writeFile(join(inDir, `${jobId}.job`), buildJobFile(job), { mode: 0o640 });
}

/** Убрать за собой. Файлы в `in/` наши — их удаляем мы; в `out/` метёт раннер. */
async function dropJob(inDir: string, jobId: string): Promise<void> {
  await rm(join(inDir, `${jobId}.job`), { force: true }).catch(() => {});
}

/**
 * Запустить инстанс юнита.
 *
 * `sudo fd-systemctl start fd-screenshot@<id>.service` проходит через общий
 * validating helper (инвариант 1 карты docs/map/security.md). Юнит
 * `Type=oneshot`, поэтому вызов возвращает управление,
 * когда съёмка закончилась, и ненулевым кодом — когда она провалилась.
 */
async function startShooterUnit(jobId: string): Promise<UnitRun> {
  try {
    await execFileAsync(
      'sudo',
      [
        process.env.FD_SYSTEMCTL_HELPER || '/usr/local/lib/frostdeploy/fd-systemctl',
        'start',
        `${UNIT_TEMPLATE}${jobId}.service`,
      ],
      {
        timeout: UNIT_START_TIMEOUT_MS,
      },
    );
    return { ok: true, detail: '' };
  } catch (err) {
    // systemctl отдаёт наружу только «Job failed, see journalctl»: настоящая
    // причина уходит в журнал юнита и — специально для этого случая — в
    // out/<id>.err, который читает вызывающий.
    const text = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: text.slice(0, 300) };
  }
}

/* ────────────────────────── чтение из out/ ────────────────────────── */

/**
 * Прочитать файл, оставленный съёмщиком, не дав себя обмануть.
 *
 * Каталогом `out/` владеет `fd-screenshot`, а внутри этого юзера крутится
 * браузер с чужим JavaScript. Скомпрометированный съёмщик может положить на
 * место кадра СИМЛИНК на `/opt/frostdeploy/.env` — и панель, читающая путь
 * наивно, положила бы ENCRYPTION_KEY себе в базу как «превью», а потом отдала
 * бы его по HTTP тому, кто откроет карточку.
 *
 * Поэтому:
 *   * `O_NOFOLLOW` — симлинк на последнем компоненте пути не разыменовывается,
 *     `open` падает с ELOOP. Родительские каталоги подменить нельзя: и
 *     `/var/lib/frostdeploy`, и `screenshots/` принадлежат не съёмщику
 *     (0755 root:root), так что подставить своё `out` он не может;
 *   * `fstat` НА ОТКРЫТОМ ДЕСКРИПТОРЕ, а не `stat` по пути: между проверкой
 *     пути и его открытием файл успевают подменить (классический TOCTOU),
 *     а дескриптор указывает ровно на то, что мы прочитаем;
 *   * обычный файл, один жёсткий линк, владелец — uid съёмщика, и никакой
 *     записи для группы и мира.
 *
 * uid не резолвится — отказ, а не «пропустим проверку»: политика та же, что в
 * `private-address.ts`, — запрещено, если не доказано обратное.
 */
async function readShooterFile(
  path: string,
  ownerUid: number | null,
  limit: number,
): Promise<Buffer | null> {
  if (ownerUid === null) {
    throw new ScreenshotRefusal(
      'no-shooter',
      `На хосте нет пользователя ${SCREENSHOT_UNIX_USER} — проверить владельца кадра нечем. ` +
        'Разверни съёмщика: sudo fd-screenshot-setup --install',
    );
  }

  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new ScreenshotRefusal(
        'capture',
        `На месте ${path} лежит символическая ссылка, а не файл — съёмщик скомпрометирован, ` +
          'ничего не читаем',
      );
    }
    throw new ScreenshotRefusal('capture', `${path} не открывается: ${String(code ?? err)}`);
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new ScreenshotRefusal('capture', `${path} — не обычный файл`);
    }
    if (st.nlink !== 1) {
      throw new ScreenshotRefusal('capture', `у ${path} ${st.nlink} жёстких ссылок — не наш файл`);
    }
    if (st.uid !== ownerUid) {
      throw new ScreenshotRefusal(
        'capture',
        `${path} принадлежит uid ${st.uid}, а должен — ${ownerUid} (${SCREENSHOT_UNIX_USER})`,
      );
    }
    if ((st.mode & 0o022) !== 0) {
      throw new ScreenshotRefusal('capture', `${path} доступен на запись группе или миру`);
    }
    if (st.size > limit) {
      throw new ScreenshotRefusal('too-large', `${path}: ${st.size} байт — больше лимита ${limit}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Причина отказа, которую съёмщик оставил рядом с несостоявшимся кадром.
 *
 * Текст пишет наш же раннер, но лежит он в каталоге, которым владеет юзер с
 * чужим JavaScript внутри, — значит это ЧУЖИЕ БАЙТЫ. Оставляем одну строку,
 * режем управляющие символы (иначе перевод строки и ANSI-escape уехали бы в
 * интерфейс владельца) и обрезаем по длине колонки `failure`.
 */
async function readShooterError(
  outDir: string,
  jobId: string,
  ownerUid: number | null,
): Promise<string> {
  const raw = await readShooterFile(join(outDir, `${jobId}.err`), ownerUid, 4096).catch(() => null);
  if (!raw) return '';
  return (
    raw
      .toString('utf8')
      .split('\n')[0]!
      // Управляющие символы (ANSI-escape в том числе) — в пробел: строка едет
      // в `failure`, оттуда в интерфейс владельца, и красить ему вывод чужими
      // байтами мы не подписывались.
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 300)
  );
}

/* ────────────────────────── канарейка ────────────────────────── */

/**
 * Доказать, что запрет резолвинга ДЕЙСТВИТЕЛЬНО в силе на этой сборке
 * браузера, — прежде чем открыть чужую страницу.
 *
 * Зачем не поверить флагу. `--host-resolver-rules` живьём проверен на
 * `chrome-headless-shell` 148 и Chrome 152, в том числе в CLI-режиме
 * `--screenshot`, которым и снимает раннер (см. отчёт волны 2026-09-04). Но
 * это флаг без гарантий совместимости: он служебный, менялся между версиями и
 * в чужих отчётах вёл себя под `--headless` иначе. Браузер на хост ставит
 * установщик или админ, и завтра там окажется сборка, которой мы не видели.
 * Разница между «флаг передан» и «флаг работает» — это разница между запертой
 * дверью и дверью с табличкой «заперто».
 *
 * Как доказываем. Поднимаем эфемерный слушатель на 127.0.0.1 и посылаем
 * съёмщику ОТДЕЛЬНОЕ задание `mode=canary`: сходить на этот слушатель ПО
 * IP-ЛИТЕРАЛУ, с ТЕМ ЖЕ пином, что поедет в настоящую съёмку. При работающем
 * `MAP * ~NOTFOUND` навигация падает с `ERR_NAME_NOT_RESOLVED` и до сокета не
 * доходит НИЧЕГО.
 *
 * Судим по СОКЕТУ, а не по коду возврата и не по наличию файла. Это не
 * педантизм, а измерение: живьём (Chrome 152, 2026-09-04) `--screenshot`
 * выходит НУЛЁМ и пишет PNG в обоих случаях — и когда навигация удалась, и
 * когда она провалилась. Оба «естественных» признака врут; сокет — нет.
 *
 * Литерал, а не имя, — намеренно: имя не резолвится и без всяких правил, то
 * есть проверка именем прошла бы и на браузере вообще без флага. Проверять
 * надо то, что без правила ДОСТУПНО.
 *
 * Почему отдельный прогон, а не «сначала канарейка, потом сайт в одном
 * процессе». Слушателя в bash нет, а вердикт обязан быть вынесен ДО того, как
 * открыта чужая страница: узнай мы о сломанном периметре после съёмки — SSRF
 * уже состоялся бы. Цена — второй запуск браузера (порядка секунды на ручное
 * нажатие кнопки). Честная слабость такого разделения: доказательство
 * получено в СОСЕДНЕМ процессе, а не в том самом. Процесс, впрочем, тот же
 * бинарник, тот же юнит и тот же набор флагов — а альтернатива «доказать в том
 * же процессе» означает доказывать ПОСЛЕ, то есть не доказывать вовсе.
 */
async function proveResolverPinned(
  jobId: string,
  host: string,
  ip: string,
  ctx: {
    inDir: string;
    outDir: string;
    startUnit: (id: string) => Promise<UnitRun>;
    uid: number | null;
  },
): Promise<void> {
  let reached = false;
  const listener = createServer((_req, res) => {
    reached = true;
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = (listener.address() as AddressInfo).port;

  try {
    await writeJob(ctx.inDir, jobId, {
      mode: 'canary',
      url: `http://127.0.0.1:${port}${CANARY_PATH}`,
      host,
      ip,
    });
    const run = await ctx.startUnit(jobId);

    // Соединение могло долететь уже после того, как процесс браузера вышел.
    await delay(CANARY_SETTLE_MS);

    if (reached) {
      throw new ScreenshotRefusal(
        'guard-broken',
        'Браузер достучался до 127.0.0.1 вопреки --host-resolver-rules: ' +
          'запрет резолвинга не действует на этой сборке, съёмка отменена',
      );
    }
    if (!run.ok) {
      // Периметр НЕ опровергнут — но и не доказан: браузер мог не запуститься
      // вовсе. Снимать после этого нельзя, иначе канарейка молча превратится в
      // заглушку на любом хосте, где съёмщик сломан.
      const detail = (await readShooterError(ctx.outDir, jobId, ctx.uid)) || run.detail;
      throw new ScreenshotRefusal(
        'guard-broken',
        `Самопроверка периметра не отработала, съёмка отменена: ${detail || 'юнит съёмщика не запустился'}`,
      );
    }
  } finally {
    listener.close();
    await dropJob(ctx.inDir, jobId);
  }
}

/* ────────────────────────── съёмка ────────────────────────── */

export interface CapturedFrame {
  bytes: Buffer;
  contentType: string;
  sourceUrl: string;
  width: number;
  height: number;
}

/**
 * Снять кадр. Бросает `ScreenshotRefusal` на всех разобранных отказах.
 *
 * Порядок здесь — часть защиты, а не стиль: сперва дешёвые синхронные проверки
 * хоста, потом канарейка, и только потом задание с чужим доменом. Домен,
 * смотрящий в `127.0.0.1`, до этой функции не доходит вовсе — его отсекает
 * `resolvePinnedAddress` у вызывающего.
 */
export async function captureFrame(
  host: string,
  ip: string,
  deps: ScreenshotDeps = {},
): Promise<CapturedFrame> {
  const root = jobRootFrom(deps);
  const inDir = join(root, 'in');
  const outDir = join(root, 'out');
  const startUnit = deps.startUnit ?? startShooterUnit;
  const uid = (deps.frameOwnerUid ?? (() => shooterUid()))();

  const state = shooterState(deps);
  if (!state.browser) {
    throw new ScreenshotRefusal('no-browser', 'На хосте панели нет браузера для съёмки превью');
  }
  if (!state.dirs) {
    throw new ScreenshotRefusal(
      'no-shooter',
      `Съёмщик не развёрнут (нет ${inDir}) — выполни: sudo fd-screenshot-setup --install`,
    );
  }

  const jobId = newJobId();
  // Канареечное задание — отдельный инстанс юнита, поэтому и отдельный
  // идентификатор. Суффикс, а не второй случайный: так в журнале видно, что
  // эти два прогона — одна съёмка.
  await proveResolverPinned(`${jobId}c`, host, ip, { inDir, outDir, startUnit, uid });

  const sourceUrl = `https://${host}/`;
  try {
    await writeJob(inDir, jobId, { mode: 'capture', url: sourceUrl, host, ip });
    const run = await startUnit(jobId);

    const bytes = await readShooterFile(
      join(outDir, `${jobId}.${SCREENSHOT_FILE_EXT}`),
      uid,
      SCREENSHOT_MAX_BYTES,
    );
    if (!bytes || bytes.byteLength === 0) {
      const detail = (await readShooterError(outDir, jobId, uid)) || run.detail;
      throw new ScreenshotRefusal(
        'capture',
        `Страница ${sourceUrl} не снялась: ${detail || 'съёмщик не оставил кадра'}`,
      );
    }
    // Подпись формата. Проверка почти бесплатна и закрывает случай «съёмщик
    // отдал не картинку»: маршрут байтов объявляет `Content-Type`, и класть
    // под этой подписью что попало нельзя, даже с `nosniff` и `sandbox`.
    if (!looksLikeWebp(bytes)) {
      throw new ScreenshotRefusal('capture', 'Съёмщик отдал не WebP — кадр отброшен');
    }

    return {
      bytes,
      contentType: SCREENSHOT_CONTENT_TYPE,
      sourceUrl,
      width: SCREENSHOT_VIEWPORT.width,
      height: SCREENSHOT_VIEWPORT.height,
    };
  } finally {
    await dropJob(inDir, jobId);
  }
}

/* ────────────────────────── хранение ────────────────────────── */

export function readProjectScreenshot(db: DbClient, projectId: string) {
  return db
    .select()
    .from(projectScreenshots)
    .where(eq(projectScreenshots.projectId, projectId))
    .get();
}

/**
 * Состояние превью для панели — всё, кроме байтов.
 *
 * Отдельный объект нужен потому, что байты грузит сам `<img>`, а он не отдаёт
 * тело в JS: ни `capturedAt`, ни причину провала через байтовый маршрут не
 * получить. И `404` там одинаков для «кадра ещё не снимали» и «снимать
 * нечем» — а это два совершенно разных сообщения владельцу.
 *
 * `capturedAt` панель читает не ради красоты: по нему она понимает, что кадр
 * снят ДО последнего успешного деплоя, то есть показывает вчерашний сайт.
 */
export interface ScreenshotStatus {
  capturedAt: string | null;
  width: number | null;
  height: number | null;
  failedAt: string | null;
  failure: string | null;
  /**
   * Свойство ХОСТА ПАНЕЛИ, а не строки БД: развёрнут ли съёмщик целиком —
   * браузер И каталоги обмена. В таблице его нет и быть не может: съёмщик
   * может появиться и исчезнуть между съёмками, а «превью не поддержано» это
   * не про проект, а про установку.
   */
  supported: boolean;
}

export function screenshotStatus(
  db: DbClient,
  projectId: string,
  deps: ScreenshotDeps = {},
): ScreenshotStatus {
  const row = readProjectScreenshot(db, projectId);
  const state = shooterState(deps);
  return {
    capturedAt: row?.capturedAt ?? null,
    width: row?.width ?? null,
    height: row?.height ?? null,
    failedAt: row?.failedAt ?? null,
    failure: row?.failure ?? null,
    supported: state.browser && state.dirs,
  };
}

/**
 * Записать провал — и только его.
 *
 * `update`, никогда `insert`: строки без кадра не существует (`bytes` NOT
 * NULL), и это ровно то свойство схемы, ради которого провал вынесен в
 * отдельные колонки. Обновление не трогает `bytes`/`etag`/`captured_at`,
 * поэтому вчерашнее превью переживает сегодняшнее падение сайта.
 */
function recordFailure(db: DbClient, projectId: string, message: string): boolean {
  const updated = db
    .update(projectScreenshots)
    .set({ failedAt: new Date().toISOString(), failure: message.slice(0, 500) })
    .where(eq(projectScreenshots.projectId, projectId))
    .run();
  return (updated.changes ?? 0) > 0;
}

/**
 * Одна съёмка на панель за раз.
 *
 * Не оптимизация. Каждая съёмка — это полноценный браузер: сотни мегабайт RSS
 * и все ядра под чужим скриптом, на хосте, который в базовой поставке имеет
 * гигабайт памяти (см. секцию 3d `harden-host.sh` — там ради сборки заводится
 * swap). Десять параллельных нажатий кнопки положили бы панель вместе со всеми
 * сайтами хоста. Второй запрос получает честное «занято», а не очередь:
 * очередь на такой ресурс — это тот же DoS с задержкой.
 *
 * Слот держит и вторую границу, о которой легко забыть: имя инстанса юнита
 * уникально на съёмку, но `MemoryMax=1G` в юните — на инстанс, а не на всех
 * сразу; десять инстансов это десять гигабайт.
 */
let inFlight: Promise<unknown> | null = null;

/**
 * Занят ли единственный слот съёмки прямо сейчас.
 *
 * Нужно фоновому планировщику (`screenshot-scheduler.ts`): его проход обязан
 * УСТУПАТЬ, а не вставать в очередь. Владелец, нажавший кнопку, и хук деплоя
 * ждут результата здесь и сейчас; фоновому тику ждать следующего часа
 * нестрашно, поэтому он спрашивает слот ДО того, как выберет жертву, и
 * молча уходит.
 *
 * Гонка между этим ответом и `captureProjectScreenshot` возможна и безвредна:
 * проигравший получит честное `busy` из самого слота, а не двойную съёмку —
 * решение по-прежнему принимает одна переменная, а не два независимых
 * механизма.
 */
export function isCapturing(): boolean {
  return inFlight !== null;
}

/**
 * Снять превью проекта и сохранить его. Никогда не бросает: превью —
 * украшение, и ни деплой, ни страница проекта не должны падать из-за того,
 * что чужой сайт не отрисовался.
 */
export async function captureProjectScreenshot(
  db: DbClient,
  projectId: string,
  deps: ScreenshotDeps = {},
): Promise<ScreenshotResult> {
  if (inFlight) {
    return {
      ok: false,
      code: 'busy',
      message: 'Панель уже снимает превью — дождитесь окончания',
      persisted: false,
    };
  }
  const run = runCapture(db, projectId, deps);
  inFlight = run;
  try {
    return await run;
  } finally {
    inFlight = null;
  }
}

async function runCapture(
  db: DbClient,
  projectId: string,
  deps: ScreenshotDeps,
): Promise<ScreenshotResult> {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) {
    return { ok: false, code: 'no-domain', message: 'Проект не найден', persisted: false };
  }

  // Свой домен, а если его нет — платформенный (`projectPublicDomain`). До
  // 0.14.3 здесь стоял только свой, и проект без него не получал превью
  // никогда, хотя платформенный адрес у него есть и работает.
  const domain = projectPublicDomain(db, project);
  if (!domain) {
    return {
      ok: false,
      code: 'no-domain',
      message: 'У проекта нет ни своего домена, ни платформенного адреса — снимать нечего',
      persisted: false,
    };
  }
  const host = domain.trim().toLowerCase();

  // Порядок проверок — часть защиты, а не стиль. Дешёвые синхронные проверки
  // хоста идут первыми, чтобы хост без съёмщика отвечал мгновенно и вообще без
  // сетевой активности: съёмка невозможна — значит и факт нашего интереса к
  // домену наружу не уходит. Резолвинг с guard'ом — сразу за ними и
  // ОБЯЗАТЕЛЬНО до того, как задание написано на диск.
  const state = shooterState(deps);
  if (!state.browser) {
    return {
      ok: false,
      code: 'no-browser',
      message: 'На хосте панели нет браузера — превью не поддержано',
      persisted: false,
    };
  }
  if (!state.dirs) {
    return {
      ok: false,
      code: 'no-shooter',
      message:
        'Съёмщик превью не развёрнут на этом хосте — выполни: sudo fd-screenshot-setup --install',
      persisted: false,
    };
  }

  let frame: CapturedFrame;
  try {
    const ip = await resolvePinnedAddress(host, deps.resolveHost);
    frame = await captureFrame(host, ip, deps);
  } catch (err) {
    const refusal =
      err instanceof ScreenshotRefusal
        ? err
        : new ScreenshotRefusal('capture', err instanceof Error ? err.message : String(err));
    return {
      ok: false,
      code: refusal.code,
      message: refusal.message,
      persisted: recordFailure(db, projectId, refusal.message),
    };
  }

  const etag = createHash('sha256').update(frame.bytes).digest('hex').slice(0, 32);
  const existing = readProjectScreenshot(db, projectId);
  const common = {
    sourceUrl: frame.sourceUrl,
    etag,
    byteSize: frame.bytes.byteLength,
    width: frame.width,
    height: frame.height,
  };

  // Байты те же — но строку всё равно трогаем, и по двум разным причинам.
  //
  // `capturedAt` ДВИГАЕТСЯ. Планировщик считает проект просроченным по этой
  // самой дате (`pickStaleProject`), а «кадр не изменился» — это норма для
  // статики, а не повод считать её непроверенной. Пока дата стояла на месте,
  // сайт, который никто не меняет, оставался «просроченным» после КАЖДОЙ
  // удачной съёмки: следующий часовой тик снова поднимал браузер, и так
  // навсегда. Замер на живом стенде 06.09.2026: 82 запуска юнита за сутки
  // (41 съёмка × канарейка) при семи реально обновившихся кадрах — браузер
  // работал вшестеро чаще, чем нужно, а для сайта, который не меняется
  // вовсе, — 24 раза в сутки вместо одного.
  //
  // Перекачивать картинку это не заставит: ETag маршрута считается по
  // БАЙТАМ (`row.etag`, routes/projects.ts), а не по дате, так что панель
  // получит на неё 304. Подпись «снято N назад» при этом становится честнее
  // — кадр действительно проверен только что.
  //
  // Прошлый провал снимаем здесь же: он больше не описывает положение дел,
  // а карточка по нему рисует предупреждение.
  if (existing?.etag === etag) {
    db.update(projectScreenshots)
      .set({ capturedAt: new Date().toISOString(), failedAt: null, failure: null })
      .where(eq(projectScreenshots.projectId, projectId))
      .run();
    return { ok: true, status: 'unchanged', ...common };
  }

  const row = {
    projectId,
    bytes: frame.bytes,
    contentType: frame.contentType,
    capturedAt: new Date().toISOString(),
    // Удачный кадр гасит прошлый провал: иначе карточка вечно жаловалась бы
    // на позавчерашнюю осечку рядом со свежим превью.
    failedAt: null,
    failure: null,
    ...common,
  };
  db.insert(projectScreenshots)
    .values(row)
    .onConflictDoUpdate({ target: projectScreenshots.projectId, set: row })
    .run();

  return { ok: true, status: 'stored', ...common };
}
