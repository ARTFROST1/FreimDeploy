// Регресс на fail2ban-джейл `caddy-auth` из scripts/harden-host.sh (QA F-27).
//
// Зачем файл существует. Фильтр считал отказом 401, 403 И 429 — а 429 на
// /api/auth/* выдаёт НАШ ЖЕ периметр (лимитер 5/мин, ACCOUNT_LOCKED,
// TOTP_LOCKED), 403 — тоже наш (csrf.ts без Origin, ip-whitelist.ts). Первая
// линия обороны кормила вторую: на живом стенде 5 настоящих 401 и 6
// собственных 429 за 20 минут дали 11 страйков при maxretry = 10, и владелец
// (та же машина, что и у проверяющего) получил бан на два часа с возвратом
// только по SSH. Правка на один символ в регулярке — и отказ в обслуживании,
// устроенный защитой, возвращается молча: увидеть это можно лишь на живом
// хосте, уже забанившись. Поэтому регулярка проверяется здесь.
//
// Настоящий fail2ban-regex тут не запускается: fail2ban — linux-only демон,
// на раннере GitHub его нет, и ставить пакет ради одной проверки дороже, чем
// прогнать саму регулярку по строкам-образцам НАСТОЯЩЕГО access-лога Caddy
// (JSON, поля remote_ip/method/uri/status — тот же формат, что на стенде).
// Если fail2ban под рукой есть, то же самое руками:
//   fail2ban-regex /var/log/caddy/access-<slug>.log /etc/fail2ban/filter.d/caddy-auth.conf
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const harden = readFileSync(path.join(ROOT, 'scripts', 'harden-host.sh'), 'utf8');

/** Тело heredoc'а, который уезжает в /etc/fail2ban/filter.d/caddy-auth.conf. */
function filterConf(): string {
  const m = harden.match(
    /install_file \/etc\/fail2ban\/filter\.d\/caddy-auth\.conf 0644 <<'EOF'\n([\s\S]*?)\nEOF\n/,
  );
  if (!m) throw new Error('в harden-host.sh не найден heredoc фильтра caddy-auth');
  return m[1];
}

/** Тело heredoc'а jail.d/90-frostdeploy.local (там подстановки, разделитель без кавычек). */
function jailConf(): string {
  const m = harden.match(
    /install_file \/etc\/fail2ban\/jail\.d\/90-frostdeploy\.local 0644 <<EOF\n([\s\S]*?)\nEOF\n/,
  );
  if (!m) throw new Error('в harden-host.sh не найден heredoc jail.d/90-frostdeploy.local');
  return m[1];
}

/** Значение ключа внутри секции [name] ini-подобного конфига fail2ban. */
function iniValue(conf: string, section: string, key: string): string | null {
  const lines = conf.split('\n');
  let inSection = false;
  for (const line of lines) {
    const header = line.match(/^\[([^\]]+)\]/);
    if (header) {
      inSection = header[1] === section;
      continue;
    }
    if (!inSection) continue;
    const kv = line.match(new RegExp(`^${key}\\s*=\\s*(.*)$`));
    if (kv) return kv[1].trim();
  }
  return null;
}

/**
 * Перевод fail2ban-регулярки в JS RegExp. Отличие ровно одно: `<HOST>` —
 * макрос fail2ban, который разворачивается в группу под IP/имя хоста. Берём
 * заведомо более широкий класс (IPv4, IPv6 и точки) — тест про СТАТУСЫ,
 * методы и пути, а не про то, как fail2ban разбирает адрес.
 */
function toJsRegex(failregex: string): RegExp {
  return new RegExp(failregex.replace('<HOST>', '(?<host>[0-9a-fA-F:.]+)'));
}

/**
 * Строка access-лога Caddy — реальный формат (JSON, поле "ts" — epoch с
 * плавающей точкой). Порядок полей внутри "request" тот же, что пишет Caddy:
 * remote_ip → method → uri, и именно на него опирается failregex.
 */
function caddyLine(opts: { ip?: string; method?: string; uri?: string; status: number }): string {
  const { ip = '203.0.113.7', method = 'POST', uri = '/api/auth/login', status } = opts;
  return JSON.stringify({
    level: 'info',
    ts: 1756500000.123456,
    logger: 'http.log.access',
    msg: 'handled request',
    request: {
      remote_ip: ip,
      remote_port: '51512',
      client_ip: ip,
      proto: 'HTTP/2.0',
      method,
      host: 'panel.example.com',
      uri,
      headers: { 'User-Agent': ['Mozilla/5.0'] },
    },
    bytes_read: 86,
    user_id: '',
    duration: 0.0123,
    size: 52,
    status,
    resp_headers: { 'Content-Type': ['application/json'] },
  });
}

describe('fail2ban-фильтр caddy-auth (QA F-27)', () => {
  const conf = filterConf();
  const failregex = iniValue(conf, 'Definition', 'failregex');

  it('фильтр объявляет ровно одну failregex', () => {
    expect(failregex).toBeTruthy();
    expect(conf.match(/^failregex\s*=/gm)?.length).toBe(1);
  });

  const re = toJsRegex(failregex!);

  it('считает отказом настоящую неудачную попытку входа (401 на POST /api/auth/*)', () => {
    for (const uri of ['/api/auth/login', '/api/auth/totp', '/api/auth/recovery']) {
      const line = caddyLine({ uri, status: 401 });
      expect(re.test(line), `401 на ${uri} обязан считаться отказом`).toBe(true);
      expect(line.match(re)?.groups?.host).toBe('203.0.113.7');
    }
  });

  it('IPv6-адрес тоже вычленяется', () => {
    const line = caddyLine({ ip: '2001:db8::1', status: 401 });
    expect(re.test(line)).toBe(true);
    expect(line.match(re)?.groups?.host).toBe('2001:db8::1');
  });

  // ГЛАВНАЯ проверка файла. Вернуть 429 в failregex — значит вернуть F-27:
  // собственный лимитер снова начнёт копить страйки владельцу.
  it('НЕ считает отказом 429 — это ответ нашего же периметра, не атака', () => {
    // Один и тот же код отдают три наших механизма: лимитер 5/мин на
    // /api/auth/login (server/src/index.ts), ACCOUNT_LOCKED и TOTP_LOCKED
    // (server/src/routes/auth.ts).
    expect(re.test(caddyLine({ status: 429 }))).toBe(false);
    expect(failregex).not.toContain('429');
  });

  // 403 на этом пути не значит «неверный пароль»: до проверки пароля запрос
  // не дошёл (csrf.ts — нет Origin/Referer; ip-whitelist.ts — адрес вне
  // allowlist). Атакующий обходит его одним заголовком, владелец — нет.
  it('НЕ считает отказом 403 — запрос отвергнут до проверки пароля', () => {
    expect(re.test(caddyLine({ status: 403 }))).toBe(false);
    expect(failregex).not.toContain('403');
  });

  it('не трогает успешные ответы и чужие пути/методы', () => {
    expect(re.test(caddyLine({ status: 200 }))).toBe(false);
    // Протухшая сессия: SPA долбит свои API 401-ми. Именно этим фильтр
    // однажды уже банил оператора — путь обязан остаться только /api/auth/*.
    expect(re.test(caddyLine({ uri: '/api/projects', status: 401 }))).toBe(false);
    expect(re.test(caddyLine({ uri: '/api/auth/check', method: 'GET', status: 401 }))).toBe(false);
  });

  it('datepattern остаётся epoch-полем "ts" — иначе findtime считается от чужого времени', () => {
    expect(iniValue(conf, 'Definition', 'datepattern')).toBe('"ts":{EPOCH}');
  });
});

describe('fail2ban-jail 90-frostdeploy.local (QA F-27)', () => {
  const jail = jailConf();

  it('caddy-auth банит на 30 минут, а не на два часа', () => {
    // Перед веб-формой уже стоят PoW-капча, лимитер 5/мин и лочка аккаунта;
    // fail2ban тут четвёртый слой. Цена ошибки несимметрична: лишние полчаса
    // ничего не стоят атакующему, а владельцу два часа стоят похода за SSH.
    expect(iniValue(jail, 'caddy-auth', 'bantime')).toBe('30m');
  });

  it('bantime у sshd остаётся 2h — там перебор дёшев и ничем больше не сдержан', () => {
    expect(iniValue(jail, 'sshd', 'bantime')).toBe('2h');
  });

  it('caddy-auth читает оба имени access-лога Caddy (новое и legacy)', () => {
    // Задача П5 перевернула имя файла; без legacy-паттерна апдейт панели молча
    // выключил бы джейл на переходный период (см. комментарий в harden-host.sh).
    expect(jail).toContain('/var/log/caddy/access-*.log');
    expect(jail).toContain('/var/log/caddy/*-access.log');
  });
});
