import { useEffect, useRef, useState } from 'react';
import { deployElapsedMs, type ServerClockAnchor } from '@/lib/deploy-timer';

/**
 * Ticking elapsed time (ms) since `startIso`, re-computed every second while
 * `running` is true. Once `running` flips false the interval stops and the
 * last computed value is frozen — callers typically then swap in the
 * server's own authoritative duration instead of this client-side estimate
 * (deploy-console.tsx: `displayDuration ?? liveElapsed`).
 *
 * `serverNowIso` — метка времени свежайшего серверного события. Она делает
 * таймер невосприимчивым к расхождению часов браузера и сервера; вся
 * арифметика и история вопроса — в `@/lib/deploy-timer`.
 *
 * `null` when there's nothing to time from yet (`startIso` missing/unparsable).
 */
export function useElapsedTimer(
  startIso: string | null | undefined,
  running: boolean,
  serverNowIso?: string | null,
): number | null {
  const [, tick] = useState(0);
  const anchorRef = useRef<ServerClockAnchor | null>(null);

  useEffect(() => {
    if (!serverNowIso) return;
    anchorRef.current = { serverIso: serverNowIso, clientMs: Date.now() };
  }, [serverNowIso]);

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);

  return deployElapsedMs(startIso, anchorRef.current, Date.now());
}
