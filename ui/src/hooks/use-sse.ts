import { useCallback, useEffect, useRef, useState } from 'react';

export interface SSEEvent {
  type: 'step' | 'log' | 'status' | 'complete' | 'error';
  /** Multi-service deploys only (D-P3-4): the service a `step`/`log` event
   * belongs to when it fired from inside the per-service loop. Absent for
   * project-level events and for every event in a legacy single-service
   * deploy. */
  service?: string;
  [key: string]: unknown;
}

type SSEStatus = 'connecting' | 'connected' | 'closed' | 'error';

interface UseSSEReturn {
  events: SSEEvent[];
  status: SSEStatus;
  isComplete: boolean;
  error: string | null;
}

const EVENT_NAMES = ['step', 'log', 'status', 'complete', 'error'] as const;
const MAX_RETRIES = 3;
// A noisy build must not retain its entire lifetime in React state. The server
// persists the complete log; the live console only needs a bounded tail.
export const MAX_SSE_EVENTS = 2_000;

export function useSSE(url: string | null): UseSSEReturn {
  const [events, setEvents] = useState<SSEEvent[]>([]);
  const [status, setStatus] = useState<SSEStatus>('connecting');
  const [isComplete, setIsComplete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retriesRef = useRef(0);
  const esRef = useRef<EventSource | null>(null);

  const cleanup = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!url) {
      setStatus('closed');
      return;
    }

    setEvents([]);
    setStatus('connecting');
    setIsComplete(false);
    setError(null);
    retriesRef.current = 0;

    function connect() {
      cleanup();

      const es = new EventSource(url!, { withCredentials: true });
      esRef.current = es;

      es.onopen = () => {
        setStatus('connected');
        retriesRef.current = 0;
      };

      const handleEvent = (e: MessageEvent) => {
        try {
          const data = JSON.parse(e.data) as SSEEvent;
          setEvents((prev) =>
            prev.length >= MAX_SSE_EVENTS
              ? [...prev.slice(prev.length - MAX_SSE_EVENTS + 1), data]
              : [...prev, data],
          );

          if (data.type === 'complete') {
            setIsComplete(true);
            setStatus('closed');
            es.close();
          } else if (data.type === 'error') {
            setError((data.error as string) ?? 'Deploy failed');
            setIsComplete(true);
            setStatus('closed');
            es.close();
          } else if (data.type === 'status' && data.status === 'cancelled') {
            // A cancelled deploy is a terminal event too (deploy-cancel
            // feature) — the server emits exactly this shape, live and on
            // reconnect (routes/deploys.ts's terminalEvent), and never
            // follows it with 'complete'. Leaving this branch unhandled left
            // the source open: the server then closes its end, the browser's
            // EventSource auto-reconnects, and the stream route re-serves the
            // same already-terminal deploy — looping until MAX_RETRIES and
            // surfacing a fake "Connection lost" error for a deploy that
            // actually finished cleanly. Closed exactly like 'complete', but
            // WITHOUT touching `error` and without folding the event into a
            // generic complete — the raw {type:'status', status:'cancelled'}
            // stays in `events` so consumers (deploy-console's liveStatus)
            // can still tell a cancel apart from success/failure.
            setIsComplete(true);
            setStatus('closed');
            es.close();
          }
        } catch {
          // skip malformed events
        }
      };

      for (const name of EVENT_NAMES) {
        es.addEventListener(name, handleEvent);
      }

      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED) {
          // server closed normally
          setStatus('closed');
          return;
        }

        retriesRef.current += 1;
        if (retriesRef.current >= MAX_RETRIES) {
          setStatus('error');
          setError('Connection lost');
          es.close();
        }
        // otherwise EventSource auto-reconnects
      };
    }

    connect();

    return cleanup;
  }, [url, cleanup]);

  return { events, status, isComplete, error };
}
