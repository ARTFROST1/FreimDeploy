import { useState, useEffect, useRef, useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Terminal, Trash2, ArrowDown, Search } from 'lucide-react';

import { fetchServiceLogs } from '@/api/system';
import {
  Button,
  Input,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@fd/uikit';
import { cn } from '@/lib/utils';
import { POLLING_INTERVALS } from '@/lib/constants';
import { ru, t } from '@/i18n';

// ── Types ───────────────────────────────────────────────────────
type TimeFilter = '1h' | '6h' | '24h' | '7d';
type LogLevel = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG';

interface ParsedLine {
  timestamp: string;
  level: LogLevel;
  message: string;
  raw: string;
}

// ── Constants ───────────────────────────────────────────────────
const LINES_MAP: Record<TimeFilter, number> = {
  '1h': 200,
  '6h': 500,
  '24h': 1_000,
  '7d': 2_000,
};

const TIME_LABELS: Record<TimeFilter, string> = {
  '1h': t('componentsLogsRange1h'),
  '6h': t('componentsLogsRange6h'),
  '24h': t('componentsLogsRange24h'),
  '7d': t('componentsLogsRange7d'),
};

/**
 * Сырая палитра, а не токены, — то же законное исключение, что в
 * `deploy-log.tsx`: поверхность журнала зафиксирована тёмной в обеих темах
 * (`bg-zinc-950` ниже), и цвет строки на ней не должен зависеть от темы
 * приложения. Токены статусов подобраны под ДВА фона (белый и почти чёрный) и
 * в светлой теме темнеют — на чёрном терминале это было бы потускнением без
 * причины. Всё, что вне рамки терминала — шапка, фильтры, счётчик строк, —
 * обычные токены.
 *
 * Карты `LEVEL_COLORS` больше нет: она существовала одним значением
 * (`ERROR`), с которым сравнивали строку, чтобы выбрать цвет сообщения, —
 * правка любого литерала в ней молча гасила подсветку ошибок. Сравнение теперь
 * идёт по самому уровню (см. рендер строки ниже).
 */
const LEVEL_BG: Record<LogLevel, string> = {
  ERROR: 'bg-red-500/10 text-red-400',
  WARN: 'bg-amber-500/10 text-amber-400',
  INFO: 'bg-zinc-500/10 text-zinc-400',
  DEBUG: 'bg-zinc-500/10 text-zinc-500',
};

// ── Helpers ─────────────────────────────────────────────────────
function detectLevel(text: string): LogLevel {
  const upper = text.toUpperCase();
  if (upper.includes('ERROR') || upper.includes('ERR')) return 'ERROR';
  if (upper.includes('WARNING') || upper.includes('WARN')) return 'WARN';
  if (upper.includes('DEBUG')) return 'DEBUG';
  return 'INFO';
}

function parseLine(raw: string): ParsedLine {
  // Try JSON format first (journalctl --output=json)
  try {
    const obj = JSON.parse(raw);
    return {
      timestamp: obj.__REALTIME_TIMESTAMP
        ? new Date(Number(obj.__REALTIME_TIMESTAMP) / 1000).toISOString()
        : obj._SOURCE_REALTIME_TIMESTAMP
          ? new Date(Number(obj._SOURCE_REALTIME_TIMESTAMP) / 1000).toISOString()
          : '',
      level: detectLevel(obj.MESSAGE ?? obj.message ?? raw),
      message: obj.MESSAGE ?? obj.message ?? raw,
      raw,
    };
  } catch {
    // Plain text: try common journalctl format "Mon DD HH:MM:SS host service[pid]: message"
    const tsMatch = raw.match(/^(\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+\S+\s+\S+:\s*(.*)/);
    if (tsMatch) {
      return {
        timestamp: tsMatch[1] ?? '',
        level: detectLevel(tsMatch[2] ?? ''),
        message: tsMatch[2] ?? '',
        raw,
      };
    }
    // ISO timestamp prefix
    const isoMatch = raw.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*)\s+(.*)/);
    if (isoMatch) {
      return {
        timestamp: isoMatch[1] ?? '',
        level: detectLevel(isoMatch[2] ?? ''),
        message: isoMatch[2] ?? '',
        raw,
      };
    }
    return { timestamp: '', level: detectLevel(raw), message: raw, raw };
  }
}

// ── Component ───────────────────────────────────────────────────
export interface LogViewerProps {
  /** systemd unit name (`Service.serviceName` / `Project.serviceName`). */
  serviceName: string | null | undefined;
  /**
   * false → nothing runs for this unit (static site/service): shows the
   * empty-runtime state below instead of polling `/api/system/logs/:name`.
   */
  hasRuntime: boolean;
  noRuntimeTitle: string;
  noRuntimeDescription: string;
}

/**
 * Polling journalctl log tail — search/time-range filter, auto-scroll,
 * level-colored lines. Used by both the project-level Логи tab
 * (`project-logs.tsx`, one service per project) and the per-service Логи tab
 * (`service-detail.tsx`, multiservice projects) — the same
 * `GET /api/system/logs/:serviceName` endpoint serves both.
 */
export function LogViewer({
  serviceName,
  hasRuntime,
  noRuntimeTitle,
  noRuntimeDescription,
}: LogViewerProps) {
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('1h');
  const [cleared, setCleared] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [searchFilter, setSearchFilter] = useState('');

  const scrollRef = useRef<HTMLDivElement>(null);
  const prevLengthRef = useRef(0);

  // ── Query ───────────────────────────────────────────────────
  const {
    data: logsData,
    isLoading,
    error: logsError,
  } = useQuery({
    queryKey: ['service-logs', serviceName, timeFilter],
    queryFn: () => fetchServiceLogs(serviceName!, LINES_MAP[timeFilter]),
    enabled: !!serviceName && hasRuntime,
    refetchInterval: POLLING_INTERVALS.logs,
    // Hold the previous lines while refetching so a poll every few seconds does
    // not blank the pane and throw the reader back to the top.
    placeholderData: (previous) => previous,
  });

  const rawLines = logsData?.logs ?? [];
  const allLines: ParsedLine[] = cleared ? [] : rawLines.map(parseLine);
  const lines = searchFilter
    ? allLines.filter((l) => l.message.toLowerCase().includes(searchFilter.toLowerCase()))
    : allLines;

  // ── Auto-scroll ─────────────────────────────────────────────
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (lines.length > prevLengthRef.current && isAtBottom) {
      scrollToBottom();
    }
    prevLengthRef.current = lines.length;
  }, [lines.length, isAtBottom, scrollToBottom]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const threshold = 40;
    setIsAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < threshold);
  }

  // ── Handlers ────────────────────────────────────────────────
  function handleClear() {
    setCleared(true);
    // Resume on next poll
    setTimeout(() => setCleared(false), POLLING_INTERVALS.logs + 500);
  }

  function handleTimeChange(value: string) {
    setTimeFilter(value as TimeFilter);
    setCleared(false);
  }

  // ── No process: nothing runs, so there is nothing to tail ───
  if (!hasRuntime) {
    return (
      <div className="flex h-full min-h-[400px] flex-col items-center justify-center gap-2 rounded-lg border border-border bg-zinc-950 text-center">
        <Terminal className="h-8 w-8 text-zinc-500" />
        <p className="text-sm font-medium text-zinc-300">{noRuntimeTitle}</p>
        <p className="max-w-md text-xs text-zinc-400">{noRuntimeDescription}</p>
      </div>
    );
  }

  // ── Render ──────────────────────────────────────────────────
  return (
    <div className="flex h-full flex-col gap-4">
      {/* Header — normal chrome, same idiom as ServiceLogCard's card header
          around DeployLog; only the terminal surface below stays fixed-dark. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-secondary">
            <Terminal className="h-4 w-4 text-muted-foreground" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-foreground">{t('componentsLogsTitle')}</h2>
            <span className="text-xs text-muted-foreground font-mono">{serviceName}</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder={t('componentsLogsFilterPlaceholder')}
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              className="h-8 w-48 pl-7 text-xs"
            />
          </div>
          <Select value={timeFilter} onValueChange={handleTimeChange}>
            <SelectTrigger className="h-8 w-44 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(TIME_LABELS) as TimeFilter[]).map((k) => (
                <SelectItem key={k} value={k}>
                  {TIME_LABELS[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button variant="outline" size="sm" className="gap-1.5" onClick={handleClear}>
            <Trash2 className="h-3.5 w-3.5" />
            {t('componentsLogsClear')}
          </Button>
        </div>
      </div>

      {/* Terminal — fixed-dark surface regardless of theme, same treatment as
          DeployLog (deploy-log.tsx): border-border + bg-zinc-950. */}
      <div className="relative flex-1 overflow-hidden rounded-lg border border-border bg-zinc-950">
        {/* Top bar accent line */}
        <div className="h-px w-full bg-gradient-to-r from-transparent via-zinc-700 to-transparent" />

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          // I9 (final review, fix-wave): same fix as deploy-log.tsx — the
          // wave dropped the Google-Fonts link that served JetBrains Mono,
          // so this hardcoded stack silently fell back to a system mono.
          // `font-mono` already on the class list resolves to the real
          // self-hosted `--font-mono` (IBM Plex Mono, tokens.css).
          className="h-full min-h-[400px] overflow-y-auto p-3 font-mono text-xs leading-relaxed"
        >
          {logsError && lines.length === 0 ? (
            <div className="flex h-full min-h-[380px] flex-col items-center justify-center gap-2 text-red-400">
              <Terminal className="h-8 w-8" />
              <p className="text-sm font-medium">{t('componentsLogsLoadError')}</p>
              <p className="text-xs text-zinc-500">{logsError.message}</p>
            </div>
          ) : isLoading && lines.length === 0 ? (
            <div className="flex h-full min-h-[380px] flex-col items-center justify-center gap-2 text-zinc-500">
              <Terminal className="h-8 w-8 animate-pulse" />
              <p className="text-sm font-medium">{t('componentsLogsLoading')}</p>
            </div>
          ) : lines.length === 0 ? (
            // Ступени приглушения на `bg-zinc-950` кончаются на zinc-500
            // (4.11:1). Пустой экран был набран zinc-600 (2.57:1) и zinc-700
            // (1.91:1) — объяснение «логи появятся после запуска проекта»
            // физически не читалось, а это единственное, что тут написано.
            <div className="flex h-full min-h-[380px] flex-col items-center justify-center gap-2 text-zinc-400">
              <Terminal className="h-8 w-8" />
              <p className="text-sm font-medium">{t('componentsLogsEmpty')}</p>
              <p className="text-xs text-zinc-500">{t('componentsLogsEmptyHint')}</p>
            </div>
          ) : (
            lines.map((line, i) => (
              <div
                key={i}
                className={cn(
                  'flex gap-2 rounded px-2 py-0.5 hover:bg-white/[0.02] transition-colors',
                  line.level === 'ERROR' && 'bg-red-500/[0.03]',
                )}
              >
                {line.timestamp && (
                  <span className="shrink-0 select-none text-zinc-600">{line.timestamp}</span>
                )}
                <span
                  className={cn(
                    'shrink-0 select-none w-14 text-center rounded px-1.5 py-px text-micro font-medium uppercase tracking-wider',
                    LEVEL_BG[line.level],
                  )}
                >
                  {line.level}
                </span>
                <span
                  className={cn(
                    'break-all',
                    line.level === 'ERROR' ? 'text-red-300' : 'text-zinc-300',
                  )}
                >
                  {line.message}
                </span>
              </div>
            ))
          )}
        </div>

        {/* Scroll-to-bottom FAB */}
        {!isAtBottom && lines.length > 0 && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="absolute bottom-4 right-4 flex h-8 w-8 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900/90 text-zinc-400 shadow-lg backdrop-blur transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          >
            <ArrowDown className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Footer status bar */}
      <div className="flex items-center justify-between text-micro text-muted-foreground">
        <span>
          {ru.componentsLogsLineCount(lines.length)}
          {searchFilter && ru.componentsLogsFilteredOf(allLines.length)}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="relative flex h-1.5 w-1.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-500" />
          </span>
          {t('componentsLogsRefreshNote')}
        </span>
      </div>
    </div>
  );
}

// Skeleton placeholder shown by callers while the owning project/service
// query is still loading (before we know `serviceName`/`hasRuntime`).
export function LogViewerSkeleton() {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="h-8 w-48 animate-pulse rounded bg-muted" />
        <div className="flex gap-2">
          <div className="h-9 w-40 animate-pulse rounded bg-muted" />
          <div className="h-9 w-24 animate-pulse rounded bg-muted" />
        </div>
      </div>
      <div className="rounded-lg border border-border bg-zinc-950 p-4">
        {Array.from({ length: 12 }).map((_, i) => (
          <div
            key={i}
            className="mb-2 h-4 animate-pulse rounded-md bg-primary/10"
            style={{ width: `${55 + Math.random() * 40}%` }}
          />
        ))}
      </div>
    </div>
  );
}
