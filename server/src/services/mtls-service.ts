import { readFileSync, statSync } from 'node:fs';
import type { DbClient } from '@fd/db';
import { getSetting, setSetting, deleteSetting } from './settings-service.js';

/**
 * State of the panel's client-certificate gate, for the security page.
 *
 * The panel deliberately does NOT issue certificates. Issuing means signing with
 * the CA private key, and that key must stay unreachable from the web process —
 * otherwise compromising the panel would let an attacker mint themselves a
 * device certificate, and the outer gate would protect nothing. Certificates are
 * issued by the operator over SSH with `fd-mtls`; the panel only reports what
 * exists and flips the switch that makes Caddy demand one.
 *
 * That split is why this file only ever READS from /etc/frostdeploy/mtls.
 */

/** Chain validation. */
const CA_FILE = process.env.FD_MTLS_CA_FILE || '/etc/frostdeploy/mtls/ca.crt';
/** Per-device allowlist — the file that makes revocation real. */
const BUNDLE = process.env.FD_MTLS_TRUST_BUNDLE || '/etc/frostdeploy/mtls/trusted-clients.pem';
/**
 * Public index of issued devices, written by fd-mtls.
 *
 * Needed because clients/ is 0700 root: it holds the private keys and .p12
 * exports, so the panel user cannot list it. Names and expiry dates are not
 * secrets, so fd-mtls mirrors just those into a 0644 JSON file.
 */
const MANIFEST = process.env.FD_MTLS_MANIFEST || '/etc/frostdeploy/mtls/clients.json';

export const MTLS_ENABLED_KEY = 'panel_mtls_enabled';

/**
 * Дедлайн ИСПЫТАТЕЛЬНОГО включения, epoch ms строкой. Ключа нет — испытания
 * нет (включено насовсем либо выключено). См. «Двухфазное включение» ниже.
 */
export const MTLS_TRIAL_KEY = 'panel_mtls_trial_until';

/**
 * Длина окна. Десять минут — не «примерно пять и не двадцать», а ответ на
 * вопрос «сколько нужно человеку, у которого сертификат УЖЕ установлен»:
 * открыть новое окно браузера по адресу панели, выбрать сертификат в
 * системном диалоге, дождаться страницы и нажать кнопку. Пять минут — это
 * окно `harden-host.sh` для sshd, где всё делается в уже открытом терминале;
 * тут в середине стоит выбор сертификата, иногда на другом устройстве.
 *
 * Верхняя граница тоже осмысленная: всё это время владелец, у которого
 * сертификат НЕ работает, смотрит на ошибку соединения и не знает, чинится
 * оно само или нет. Полчаса «на всякий случай» — это полчаса паники.
 */
export const MTLS_TRIAL_WINDOW_MS = 10 * 60 * 1000;

export interface MtlsClient {
  name: string;
  notAfter: string | null;
  /** Negative once expired. Null when the date could not be parsed. */
  expiresInDays: number | null;
  expired: boolean;
  /** Within 30 days of expiry — the point at which a reissue should be queued. */
  expiringSoon: boolean;
}

export interface MtlsStatus {
  /** The operator's intent, as stored. */
  enabled: boolean;
  /** Whether Caddy is ACTUALLY demanding a certificate right now. */
  active: boolean;
  /** `fd-mtls init` has been run. */
  caInitialised: boolean;
  /** At least one non-expired device certificate is in the allowlist. */
  hasClients: boolean;
  /** Safe to switch on without locking the operator out. */
  canEnable: boolean;
  clients: MtlsClient[];
  revoked: string[];
  /** Why `canEnable` is false, or what the operator should fix. */
  blockers: string[];
  paths: { ca: string; bundle: string };
  /**
   * Идёт испытательное включение: гейт уже требует сертификат, но откатится
   * сам, если владелец не подтвердит. `null` — испытания нет.
   */
  trial: MtlsTrial | null;
}

export interface MtlsTrial {
  /** Дедлайн отката, epoch ms. */
  until: number;
  /** Сколько осталось; `0`, когда окно уже вышло. */
  remainingMs: number;
  /** Окно истекло, а подтверждения не было — гейт уже не считается активным. */
  expired: boolean;
}

function fileHasContent(path: string): boolean {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

interface RawManifest {
  clients?: Array<{ name?: unknown; notAfter?: unknown }>;
  revoked?: unknown[];
}

function readManifest(): RawManifest {
  try {
    const parsed: unknown = JSON.parse(readFileSync(MANIFEST, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as RawManifest;
  } catch {
    // Absent before the first `fd-mtls init`, which is a normal state, not an
    // error. A malformed file is treated the same way: report "no clients" and
    // let the blockers explain, rather than failing the whole security page.
    return {};
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

function toClient(name: string, notAfter: string | null, now: number): MtlsClient {
  // openssl prints `Nov  1 10:51:47 2028 GMT`, which Date.parse handles. Guard
  // anyway: an unparseable date must not silently become "expired" and make the
  // UI claim the operator has no working certificate.
  const parsed = notAfter ? Date.parse(notAfter) : NaN;
  if (!Number.isFinite(parsed)) {
    return { name, notAfter, expiresInDays: null, expired: false, expiringSoon: false };
  }
  const days = Math.floor((parsed - now) / DAY_MS);
  return {
    name,
    notAfter,
    expiresInDays: days,
    expired: days < 0,
    expiringSoon: days >= 0 && days <= 30,
  };
}

/**
 * Читает состояние испытательного окна. Нечисловое или отсутствующее значение
 * — «испытания нет»: мусор в этом ключе не должен уметь притвориться вечным
 * испытанием и тем самым погасить работающий гейт.
 */
function readTrial(db: DbClient, now: number): MtlsTrial | null {
  const raw = getSetting(db, MTLS_TRIAL_KEY);
  if (!raw) return null;
  const until = Number(raw);
  if (!Number.isFinite(until)) return null;
  return { until, remainingMs: Math.max(0, until - now), expired: until <= now };
}

export function getMtlsStatus(db: DbClient, now: number = Date.now()): MtlsStatus {
  const enabled = getSetting(db, MTLS_ENABLED_KEY) === 'true';
  const trial = readTrial(db, now);
  const caInitialised = fileHasContent(CA_FILE);
  const bundleReady = fileHasContent(BUNDLE);

  const manifest = readManifest();
  const clients = (manifest.clients ?? [])
    .filter((c): c is { name: string; notAfter?: unknown } => typeof c.name === 'string')
    .map((c) => toClient(c.name, typeof c.notAfter === 'string' ? c.notAfter : null, now));
  const revoked = (manifest.revoked ?? []).filter((r): r is string => typeof r === 'string');

  const usable = clients.filter((c) => !c.expired);
  const hasClients = usable.length > 0;

  const blockers: string[] = [];
  if (!caInitialised) {
    blockers.push('Центр сертификации не создан — выполните на сервере: sudo fd-mtls init');
  } else if (!bundleReady || !hasClients) {
    // Enabling now would demand a certificate that nobody holds. Caddy would
    // reject every handshake on the panel's domain, and a TLS-layer refusal
    // cannot render an explanation — the browser just shows a connection error.
    blockers.push(
      'Ни одного действующего сертификата не выпущено — выполните: sudo fd-mtls issue macbook',
    );
  }

  return {
    enabled,
    // `enabled` is intent; this is reality. They diverge when the operator turned
    // the switch on and the certificate material later went missing — и, с F-10,
    // когда испытательное окно истекло без подтверждения: неподтверждённый
    // гейт перестаёт быть активным САМ, до всякого таймера. Это делает откат
    // свойством ДАННЫХ, а не удачи процесса: любой следующий рендер конфига
    // Caddy — хоть от деплоя — снимет требование сертификата.
    active: enabled && caInitialised && bundleReady && hasClients && !(trial?.expired ?? false),
    caInitialised,
    hasClients,
    canEnable: blockers.length === 0,
    clients,
    revoked,
    blockers,
    paths: { ca: CA_FILE, bundle: BUNDLE },
    trial,
  };
}

/**
 * Whether Caddy should demand a client certificate on the panel's host.
 *
 * Gated on the certificate material actually being present, not just on the
 * setting — a stored `true` with a missing bundle would render a config that
 * locks the operator out at the TLS layer.
 */
export function isPanelMtlsActive(db: DbClient): boolean {
  const status = getMtlsStatus(db);
  if (status.enabled && !status.active) {
    // Причины две, и путать их нельзя: «материала нет» чинится выпуском
    // сертификата, «испытание не подтвердили» — повторным включением с
    // подтверждением. Одинаковая строка отправила бы владельца не туда.
    const why = status.trial?.expired
      ? 'испытательное включение не подтверждено в отведённое окно (F-10)'
      : `материал сертификатов недоступен (${status.blockers.join('; ')})`;
    console.warn(
      `[mtls] ${MTLS_ENABLED_KEY}=true, но ${why} — mTLS НЕ включён, ` +
        `иначе панель стала бы недоступна.`,
    );
  }
  return status.active;
}

/**
 * Persist the operator's intent. Applying it to Caddy is the caller's job.
 *
 * Выключение всегда снимает и испытательное окно: «выключено» — это конечное
 * состояние, а оставленный дедлайн потом уронил бы таймер на уже выключенный
 * гейт и переприменил бы конфиг без причины.
 */
export function setMtlsEnabled(db: DbClient, enabled: boolean): void {
  setSetting(db, MTLS_ENABLED_KEY, enabled ? 'true' : 'false');
  if (!enabled) clearMtlsTrial(db);
}

// ─────────────────────────────────────────────────────────────────────────────
// Двухфазное включение (F-10)
//
// ЧТО БЫЛО НЕ ТАК. `canEnable` смотрел только на файлы: CA есть, бандл есть,
// хотя бы один неистёкший клиентский сертификат. Это ответ на вопрос «выписан
// ли сертификат НА СЕРВЕРЕ», а включение задаёт другой — «сможет ли владелец
// его ПРЕДЪЯВИТЬ». Установлен ли `.p12` в связку ключей его ноутбука, выбран
// ли он браузером, не отозван ли — сервер не знает ничего из этого. Именно
// так доступ был потерян 30 июля: файлы на месте, устройство — нет.
//
// Цена ошибки здесь выше обычной: `require_and_verify` рвёт TLS-рукопожатие,
// то есть браузер показывает голую ошибку соединения. Странице не на чем
// отрисоваться, кнопке «отменить» негде появиться.
//
// КАК УСТРОЕНО. По образцу авто-отката sshd в `harden-host.sh` (секция 5d):
// включили → вооружили откат → человек ДОКАЗЫВАЕТ доступ из нового
// соединения → откат снимается.
//
//   1. Первое включение заводит дедлайн (`MTLS_TRIAL_KEY`). Гейт уже
//      требует сертификат — иначе доказывать было бы нечего.
//   2. Подтверждение — повторное «включить», пришедшее ЧЕРЕЗ CADDY, а не
//      через SSH-туннель. Разница здесь и есть всё доказательство: запрос,
//      дошедший сквозь Caddy при включённом гейте, физически не мог не
//      предъявить валидный клиентский сертификат — рукопожатие иначе не
//      состоялось бы. Туннель идёт мимо Caddy и не доказывает ничего.
//   3. Не подтвердили — гейт гаснет сам, двумя независимыми путями (см.
//      `active` выше и таймер в роуте).
//
// ЧЕГО ЭТО НЕ ДЕЛАЕТ. Настоящая первая фаза из разбора F-10 — Caddy просит
// сертификат НЕОБЯЗАТЕЛЬНО (`mode: request`), панель смотрит на предъявленный
// в СВОЁМ запросе и только потом ужесточает — потребовала бы менять рендер
// конфига (`pipeline/caddy-config.ts`: режим плюс проброс сертификата
// заголовком). Здесь окно всё же жёсткое: десять минут владелец может быть
// заперт, если сертификата у него нет. Разница с прежним поведением — в том,
// что раньше он был заперт НАСОВСЕМ.
// ─────────────────────────────────────────────────────────────────────────────

/** Вооружает окно отката. Возвращает дедлайн (epoch ms). */
export function armMtlsTrial(db: DbClient, now: number = Date.now()): number {
  const until = now + MTLS_TRIAL_WINDOW_MS;
  setSetting(db, MTLS_TRIAL_KEY, String(until));
  return until;
}

/** Снимает окно: гейт либо подтверждён, либо выключен. */
export function clearMtlsTrial(db: DbClient): void {
  deleteSetting(db, MTLS_TRIAL_KEY);
}

/** Идёт ли прямо сейчас неподтверждённое испытание (истёкшее — тоже да). */
export function hasPendingMtlsTrial(db: DbClient): boolean {
  return getSetting(db, MTLS_TRIAL_KEY) !== null;
}
