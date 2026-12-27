/**
 * Guard против SSRF для исходящих запросов панели на адреса, которые задаёт
 * чужой DNS. Читателей два: скачивание фавиконки с домена проекта
 * (services/favicon-service.ts) и съёмка превью
 * (services/screenshot-service.ts).
 *
 * У второго этой проверки МАЛО, и это важно понимать, прежде чем считать её
 * достаточной где-то ещё: она отвечает на вопрос «публичен ли адрес, который
 * DNS дал НАМ», а браузер резолвит заново и сам. Там поверх неё стоит пиннинг
 * резолвинга самого браузера — см. шапку screenshot-service.ts.
 *
 * Зачем: панель — единственный хост, где лежат SSH-ключи ко ВСЕМ клиентским
 * серверам. Домен клиента резолвится тем, кто им владеет, поэтому запись
 * `A 127.0.0.1` или `A 169.254.169.254` — это способ заставить панель
 * постучаться в саму себя или в метаданные облака. Резолвим адрес заранее и
 * отказываемся идти в частные диапазоны.
 *
 * Политика — «запрещено, если не доказано обратное»: всё, что не разобралось
 * в валидный публичный адрес, считается приватным.
 */

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4(value: string): [number, number, number, number] | null {
  const m = IPV4_RE.exec(value);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function isPrivateIpv4(value: string): boolean | null {
  const octets = parseIpv4(value);
  if (!octets) return null;
  const [a, b] = octets;

  if (a === 0) return true; // 0.0.0.0/8 — «этот хост»
  if (a === 10) return true; // RFC 1918
  if (a === 127) return true; // loopback /8 целиком, не только .0.0.1
  if (a === 169 && b === 254) return true; // link-local, включая метаданные облака
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT, RFC 6598
  if (a === 255) return true; // broadcast
  return false;
}

/**
 * Приватный ли адрес. Принимает IPv4, IPv6 и IPv4-mapped IPv6.
 * Нераспознанная строка → `true` (не пускаем).
 */
export function isPrivateAddress(address: string): boolean {
  const value = address.trim().toLowerCase();
  if (!value) return true;

  const v4 = isPrivateIpv4(value);
  if (v4 !== null) return v4;

  // Без явного IPv6-признака дальше делать нечего: это не адрес.
  if (!value.includes(':')) return true;

  if (value === '::' || value === '::1') return true;

  // IPv4-mapped (::ffff:1.2.3.4) — иначе ::ffff:127.0.0.1 обходит проверку
  // выше, попадая в «это IPv6, значит не IPv4».
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(value);
  if (mapped) {
    const inner = isPrivateIpv4(mapped[1]!);
    return inner === null ? true : inner;
  }

  const head = value.split(':')[0] ?? '';
  if (/^f[cd]/.test(head)) return true; // fc00::/7 — unique local
  if (/^fe[89ab]/.test(head)) return true; // fe80::/10 — link local

  // Похоже на нормальный публичный IPv6 — но только если состоит из
  // допустимых символов, иначе это мусор.
  if (!/^[0-9a-f:]+$/.test(value)) return true;
  return false;
}
