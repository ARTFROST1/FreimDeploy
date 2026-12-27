/**
 * Текст ошибки мутации для тоста (QA F-19).
 *
 * `onError: () => toast.error('Ошибка удаления')` выбрасывает ровно ту часть
 * ответа, ради которой сервер и отвечал: отказ `409` на удаление проекта с
 * базой несёт точную инструкцию «сначала удалите базу», а владелец, который
 * только что набрал имя проекта для подтверждения, читает голое «Ошибка
 * удаления» как поломку панели — и идёт чинить не то. Инвариант 12 карты
 * docs/map/ui.md: сообщение сервера доезжает до владельца.
 *
 * `ui/src/api/client.ts` уже кладёт в `Error.message` разобранный текст (или
 * собранный из zod-`issues`), поэтому здесь остаётся отсеять пустое и две
 * СЛУЖЕБНЫЕ причины, у которых сообщение — не сообщение, а маркер уже
 * выполненного редиректа: `Unauthorized` (сессия истекла, браузер уже уехал
 * на `/login`) и `Setup required`.
 */
const INTERNAL_MARKERS = new Set(['Unauthorized', 'Setup required']);

export function mutationErrorText(err: unknown, fallback: string): string {
  if (typeof err !== 'object' || err === null) return fallback;
  const message = (err as { message?: unknown }).message;
  if (typeof message !== 'string') return fallback;
  const trimmed = message.trim();
  if (!trimmed || INTERNAL_MARKERS.has(trimmed)) return fallback;
  return trimmed;
}
