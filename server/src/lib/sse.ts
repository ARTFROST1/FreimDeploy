import { streamSSE } from 'hono/streaming';
import type { Context } from 'hono';
import type { DeployStep, StepStatus } from '@fd/shared';

/**
 * Поля, общие для КАЖДОГО события шины (§3.9).
 *
 * `deploymentId` — «про какой именно деплой это событие». Шина адресуется
 * только по `projectId` (`worker-bootstrap.ts`: `subscribe(projectId…)` /
 * `emit(projectId…)`), поэтому подписчик проекта получает события ВСЕХ его
 * деплоев. Пока поле стояло на одних `status`-событиях (раунд ревью I2 отмены
 * деплоя), дыра оставалась открытой для остальных: консоль, подключённая к
 * очередному, ещё не начавшемуся деплою (`selectStreamTarget` берёт самый
 * новый активный — то есть как раз его), получала `complete`/`error`
 * ПАРАЛЛЕЛЬНОГО живого деплоя, закрывалась на нём и оставляла свой деплой без
 * читателя. С §3.9 поле ставит `emit` пайплайна централизованно — на каждом
 * событии, в обеих ветках сразу.
 *
 * Остаётся ОПЦИОНАЛЬНЫМ, и это не недоделка: фильтр в `tailUntilTerminal`
 * (`routes/deploys.ts`) fail-open — безымянное событие проходит. Иначе
 * консоль guest-деплоя (`guest-pipeline.ts`, режим похоронен и не трогается)
 * и любого будущего источника вне пайплайна молча ослепла бы.
 */
interface SSEEventBase {
  timestamp: string;
  deploymentId?: string;
}

export type SSEEvent =
  | (SSEEventBase & {
      type: 'step';
      step: DeployStep;
      status: StepStatus;
      message: string;
      /** Multi-service deploys only (D-P3-4): the service this step/log line
       * belongs to, when it was emitted from inside the per-service loop.
       * Absent for project-level steps (fetch/checkout/proxy/cleanup) and for
       * EVERY event in a legacy single-service deploy (byte-compat). */
      service?: string;
    })
  | (SSEEventBase & { type: 'log'; message: string; service?: string })
  | (SSEEventBase & { type: 'status'; status: string; message: string })
  | (SSEEventBase & { type: 'complete'; message: string })
  | (SSEEventBase & { type: 'error'; error: string });

export type DeployStreamCallback = (send: (event: SSEEvent) => Promise<void>) => Promise<void>;

export function createDeployStream(c: Context, callback: DeployStreamCallback) {
  return streamSSE(c, async (stream) => {
    const send = async (event: SSEEvent) => {
      await stream.writeSSE({
        event: event.type,
        data: JSON.stringify(event),
      });
    };
    await callback(send);
  });
}
