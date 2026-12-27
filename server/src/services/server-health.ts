import { eq } from 'drizzle-orm';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { getExecutor } from '../lib/executor/index.js';
import { makePrivateKeyResolver } from './ssh-key-service.js';
import { missingTools } from './server-scanner.js';

/**
 * «Жив ли сервер и готов ли он принимать деплой» — ОДИН путь для двух
 * вызывающих (ROADMAP §3.49).
 *
 * До этого файла ответ существовал ровно в одном месте — теле роута
 * `POST /api/servers/:id/check`, — и это делало `servers.status` полем, которое
 * пишет только человек. Из-за чего:
 *
 *   - тайл «Серверы» на Обзоре показывал не состояние, а ВОЗРАСТ снимка
 *     («проверено 9 дн назад»): свежее у панели ничего не было;
 *   - упавший клиентский сервер проявлялся упавшими деплоями задним числом.
 *
 * Фоновая проверка (`server-health-scheduler.ts`) обязана отвечать тем же
 * набором фактов, что и кнопка, иначе «online» у периодического пинга и
 * «online» у кнопки — два разных утверждения. Поэтому сбор фактов и запись
 * статуса живут здесь, а роут и планировщик — два вызывающих.
 *
 * Единственная разница между ними вынесена в `probeIp`: кнопка спрашивает у
 * сервера его публичный IP через `ifconfig.me`, фоновый тик — нет. Это
 * обращение к ЧУЖОМУ сервису, и делать его 144 раза в сутки на каждый сервер
 * парка (тик раз в 10 минут) значит стучаться туда без всякой нужды: IP
 * меняется примерно никогда, а когда меняется — владелец и так жмёт
 * «Проверить».
 */

/** Факты о хосте. `ip` собирается только когда `probeIp`. */
function factsCommand(probeIp: boolean): string {
  const lines = [
    `echo "node=$(node -v 2>/dev/null || echo missing)"`,
    `echo "caddy=$(caddy version 2>/dev/null | head -c40 || echo missing)"`,
    `echo "git=$(git --version 2>/dev/null || echo missing)"`,
    `echo "rsync=$(rsync --version 2>/dev/null | head -1 || echo missing)"`,
    ...(probeIp
      ? [`echo "ip=$(curl -sf -4 --max-time 5 https://ifconfig.me 2>/dev/null || echo unknown)"`]
      : []),
    // Заняты ли веб-порты и кем именно? На сервере с уже стоящими сервисами
    // (nginx/apache) caddy не сможет забрать 80/443.
    `echo "port80=$(ss -tlnH 2>/dev/null | grep -qE ':80\\s' && echo busy || echo free)"`,
    `echo "port443=$(ss -tlnH 2>/dev/null | grep -qE ':443\\s' && echo busy || echo free)"`,
    `echo "web=$(pgrep -x caddy >/dev/null && echo caddy || (pgrep -x nginx >/dev/null && echo nginx) || (pgrep -x apache2 >/dev/null && echo apache2) || echo unknown)"`,
  ];
  return lines.join(' && ');
}

export interface ServerHealthResult {
  reachable: boolean;
  ready?: boolean;
  missing?: string[];
  facts?: Record<string, string>;
  publicIp?: string | null;
  error?: string;
  /** Статус ДО проверки — планировщику, чтобы шуметь в журнал только на смене. */
  previousStatus: (typeof servers.$inferSelect)['status'];
  /** Статус ПОСЛЕ проверки. */
  status: (typeof servers.$inferSelect)['status'];
}

export interface ServerHealthOptions {
  /** Спрашивать публичный IP у ifconfig.me. Кнопка — да, фоновый тик — нет. */
  probeIp?: boolean;
  timeoutMs?: number;
}

/**
 * Проверяет один сервер и ЗАПИСЫВАЕТ результат в `servers.status`/`lastSeenAt`.
 * Никогда не бросает: недоступный сервер — это `reachable: false`, а не
 * исключение (фоновый тик крутится с голого таймера, см. планировщик).
 */
export async function checkServerHealth(
  db: DbClient,
  server: typeof servers.$inferSelect,
  opts: ServerHealthOptions = {},
): Promise<ServerHealthResult> {
  const probeIp = opts.probeIp ?? true;
  const previousStatus = server.status;

  try {
    const executor = await getExecutor(server, makePrivateKeyResolver(db));
    const result = await executor.execShell(factsCommand(probeIp), {
      timeout: opts.timeoutMs ?? 30_000,
    });

    const facts = Object.fromEntries(
      result.stdout
        .split('\n')
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    ) as Record<string, string>;

    // Какие инструменты нужны ИМЕННО на этом сервере, зависит от профиля. На
    // guest панель не гоняет caddy/node/git — она собирает на своей стороне и
    // только rsync'ит готовое, так что единственное жёсткое требование там —
    // rsync. Требование caddy/node оставляло guest навсегда в 'provisioning'
    // (AUDIT T2.7). Guest выведен из эксплуатации 2026-08-13 — ветка для
    // существующих строк, расширять её не нужно.
    const missing = missingTools(facts, server.profile === 'guest' ? 'guest' : 'owner');
    const publicIp = facts.ip && facts.ip !== 'unknown' ? facts.ip : server.publicIp;
    const status = missing.length ? 'provisioning' : 'online';

    db.update(servers)
      .set({
        status,
        lastSeenAt: new Date().toISOString(),
        publicIp,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(servers.id, server.id))
      .run();

    return {
      reachable: true,
      ready: missing.length === 0,
      missing,
      facts,
      publicIp,
      previousStatus,
      status,
    };
  } catch (err) {
    db.update(servers)
      .set({ status: 'unreachable', updatedAt: new Date().toISOString() })
      .where(eq(servers.id, server.id))
      .run();
    return {
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
      previousStatus,
      status: 'unreachable',
    };
  }
}
