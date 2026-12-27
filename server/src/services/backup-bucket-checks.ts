import { AwsClient } from 'aws4fetch';
import type { S3ProvisionCreds } from './backup-provision.js';

/**
 * Чек-лист бакета: ЧИТАЕТ настоящее состояние, не рассказывает о желаемом
 * (§6.22 п.1).
 *
 * ─── Почему не `PutObjectLockConfiguration` в провижининге ──────────────────
 *
 * Object Lock GOVERNANCE на 25 дней владелец включил РУКАМИ 2026-09-02
 * (runbook 10 §3.1 п.4), и в коде его не было вовсе. Заманчиво было бы
 * включать его провижинингом — и это неверно, ровно по той же причине, по
 * которой панель не применяет и bucket policy:
 *
 *   * у API-ключа панели нет ОБЯЗАННОСТИ иметь `PutBucketPolicy` /
 *     `PutObjectLockConfiguration`, а провижининг, который падает на праве,
 *     нужном одной необязательной настройке, ломает основной путь;
 *   * Object Lock — настройка БАКЕТА, а не репозитория, и на боевом бакете
 *     она частично необратима: удержание можно продлить, но не сократить, и
 *     COMPLIANCE не снимается вообще никем. Автоматически принимать такое
 *     решение за владельца на чужой инфраструктуре нельзя;
 *   * цифры зависят друг от друга: удержание обязано быть КОРОЧЕ
 *     `NoncurrentVersionExpiration`, иначе lifecycle не заберёт версию в свой
 *     срок. Панель не знает lifecycle бакета и не может выбрать 25 вместо 30
 *     обоснованно.
 *
 * Что панель может и обязана — СКАЗАТЬ ПРАВДУ: включено или нет. До этого
 * состояние бакета жило только в голове владельца и в строке runbook'а,
 * то есть «включено» проверялось памятью. Оба запроса read-only.
 */

/** Один пункт чек-листа — ровно то, что бакет ответил на самом деле. */
export interface BucketCheck {
  key: 'versioning' | 'object_lock';
  /**
   * `on` — включено; `off` — точно выключено; `unknown` — провайдер не
   * ответил внятно (нет права, не поддерживает ручку, сеть). Третье значение
   * обязательно: «не смогли спросить» и «выключено» — разные факты, и
   * показать первое как второе значит поднять ложную тревогу, а наоборот —
   * усыпить.
   */
  state: 'on' | 'off' | 'unknown';
  /** Человеческая деталь: режим и срок удержания, статус версионирования. */
  detail: string | null;
}

export interface BucketChecksResult {
  bucket: string;
  checks: BucketCheck[];
}

const TIMEOUT_MS = 15_000;

function makeClient(creds: S3ProvisionCreds): AwsClient {
  return new AwsClient({
    accessKeyId: creds.accessKey,
    secretAccessKey: creds.secretKey,
    region: creds.region,
    service: 's3',
  });
}

/** Path-style, как и весь остальной S3-код панели: российские провайдеры ждут его. */
function baseUrl(creds: S3ProvisionCreds): string {
  return `${creds.endpoint.replace(/\/+$/, '')}/${creds.bucket}`;
}

async function getXml(client: AwsClient, url: string): Promise<{ status: number; xml: string }> {
  const res = await client.fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { status: res.status, xml: await res.text().catch(() => '') };
}

function tag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return m ? m[1]!.trim() : null;
}

/**
 * Спрашивает бакет о двух вещах, от которых зависит, переживёт ли репозиторий
 * компрометацию клиентского сервера. Никогда не бросает: чек-лист — это
 * сведение, а не операция, и «не смогли спросить» обязано доехать до
 * интерфейса как есть.
 */
export async function checkBucket(creds: S3ProvisionCreds): Promise<BucketChecksResult> {
  const client = makeClient(creds);
  const base = baseUrl(creds);

  const checks: BucketCheck[] = [];

  // ─── Версионирование ─────────────────────────────────────────────────────
  // Единственная защита из списка runbook'а §3.1, которая работает без участия
  // владельца: удаление агентским ключом создаёт delete-маркер, а не стирает.
  try {
    const { status, xml } = await getXml(client, `${base}?versioning=`);
    if (status !== 200) {
      checks.push({ key: 'versioning', state: 'unknown', detail: `HTTP ${status}` });
    } else {
      const st = tag(xml, 'Status');
      checks.push({
        key: 'versioning',
        // Пустой ответ у S3 значит «никогда не включалось» — это `off`, а не
        // «не знаем»: ручка ответила, ей просто нечего сказать.
        state: st === 'Enabled' ? 'on' : 'off',
        detail: st ?? 'Suspended/Never enabled',
      });
    }
  } catch (err) {
    checks.push({
      key: 'versioning',
      state: 'unknown',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // ─── Object Lock ─────────────────────────────────────────────────────────
  // На бакете БЕЗ Object Lock провайдер отвечает 404
  // `ObjectLockConfigurationNotFoundError` — это твёрдое «выключено», а не
  // сбой. Любой другой не-200 (403 без права, 501 «не поддерживаю») — честное
  // «не знаем».
  try {
    const { status, xml } = await getXml(client, `${base}?object-lock=`);
    if (status === 404 || /ObjectLockConfigurationNotFound/.test(xml)) {
      checks.push({ key: 'object_lock', state: 'off', detail: null });
    } else if (status !== 200) {
      checks.push({ key: 'object_lock', state: 'unknown', detail: `HTTP ${status}` });
    } else if (tag(xml, 'ObjectLockEnabled') !== 'Enabled') {
      checks.push({ key: 'object_lock', state: 'off', detail: null });
    } else {
      const mode = tag(xml, 'Mode');
      const days = tag(xml, 'Days');
      const years = tag(xml, 'Years');
      const hold = days ? `${days} дн.` : years ? `${years} г.` : 'без срока по умолчанию';
      checks.push({
        key: 'object_lock',
        // Включённый Object Lock БЕЗ правила удержания по умолчанию не
        // защищает ничего: каждый объект пришлось бы запирать отдельно.
        // Поэтому это `off` с честной деталью, а не зелёная галочка.
        state: mode ? 'on' : 'off',
        detail: mode ? `${mode}, ${hold}` : 'включён, но без правила удержания по умолчанию',
      });
    }
  } catch (err) {
    checks.push({
      key: 'object_lock',
      state: 'unknown',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  return { bucket: creds.bucket, checks };
}
