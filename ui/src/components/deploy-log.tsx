import { useEffect, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';

export interface LogLine {
  message: string;
  timestamp: string;
  type?: 'log' | 'error' | 'info';
  /** Multi-service deploys only (D-P3-4): which service this line belongs to
   * — used to group lines into sections upstream; DeployLog itself just
   * renders whatever list it's given. */
  service?: string;
}

interface DeployLogProps {
  lines: LogLine[];
  isStreaming: boolean;
  /** Height class for the scroll container. Defaults to `flex-1` (fill the
   * parent) — the original single-log-per-page behavior. Task 5's
   * per-service cards pass a fixed `h-[40vh]` so the page never grows from
   * log volume; the fullscreen dialog passes a taller fixed height. */
  heightClassName?: string;
}

/**
 * Консоль деплоя — ЗАКОННОЕ исключение из правила «только токены».
 *
 * Поверхность лога зафиксирована тёмной в обеих темах (`bg-zinc-950` ниже, тот
 * же приём в `log-viewer.tsx`): это терминал, и владелец читает его теми же
 * глазами, что `journalctl` по ssh. Раз фон не зависит от темы, то и цвета
 * строк на нём не должны: токен `--status-error` в светлой теме темнеет под
 * БЕЛЫЙ фон (#dc2626 против #ef4444) — на чёрном терминале он бы потускнел
 * ровно тогда, когда владелец включил светлую тему, то есть цвет менялся бы
 * без единой причины со стороны того, что он показывает. Поэтому здесь сырая
 * палитра, подобранная под один известный фон, а не токен, подобранный под два
 * неизвестных.
 *
 * Граница исключения проходит по рамке терминала: шапка карточки, кнопки и
 * подписи ВОКРУГ лога — обычные токены (см. `service-log-card.tsx`).
 */
const typeColor: Record<string, string> = {
  log: 'text-zinc-300',
  error: 'text-red-400',
  info: 'text-emerald-400',
};

/** How close to the bottom (px) still counts as "at the bottom" — scrolling
 * up past this disables auto-stick; scrolling back within it re-enables it. */
const STICK_THRESHOLD_PX = 32;

function formatTs(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('ru-RU', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function DeployLog({ lines, isStreaming, heightClassName = 'flex-1' }: DeployLogProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  // Auto-stick to the newest line by default (Task 5, spec §3.3) — a manual
  // scroll away from the bottom turns it off so a reader isn't yanked back
  // down mid-read; scrolling back to the bottom (or the "К концу" button)
  // turns it back on.
  const [stickToBottom, setStickToBottom] = useState(true);

  useEffect(() => {
    // I2 (final review): `groupDeployLogLines` caps a group at 5000 lines
    // (head-truncated), so once a long deploy hits the cap `lines.length`
    // stops changing and this effect stopped firing — the log looked frozen
    // for the rest of the deploy even though new lines kept arriving.
    // `lines` itself is still a fresh array/reference on every new event
    // (deploy-console.tsx recomputes `buildLogs`/`groupDeployLogLines` off
    // `events`), so depending on the array instead of its length keeps
    // triggering past the cap.
    if (isStreaming && stickToBottom && viewportRef.current) {
      // I3 (final review): `scrollIntoView` walks up every scrollable
      // ancestor, including `<main class="overflow-auto">` (app-layout.tsx)
      // — with 2+ service cards each one dragged the whole page to itself on
      // every new line. Scrolling only this card's own viewport keeps the
      // page still.
      viewportRef.current.scrollTo({ top: viewportRef.current.scrollHeight, behavior: 'smooth' });
    }
  }, [lines, isStreaming, stickToBottom]);

  function handleScroll() {
    const el = viewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setStickToBottom(distanceFromBottom < STICK_THRESHOLD_PX);
  }

  function scrollToBottom() {
    const el = viewportRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setStickToBottom(true);
  }

  return (
    <div
      className={cn(
        // I9 (final review): the wave dropped the Google-Fonts <link> that
        // used to serve JetBrains Mono — an inline `fontFamily` here kept
        // naming a font the panel no longer loads, silently falling back to
        // whatever monospace the OS ships. `font-mono` resolves to
        // `--font-mono` (self-hosted IBM Plex Mono, tokens.css) like every
        // other mono usage in the wave.
        'relative overflow-hidden rounded-lg border border-border bg-zinc-950 font-mono text-xs',
        heightClassName,
      )}
    >
      <div ref={viewportRef} onScroll={handleScroll} className="h-full overflow-y-auto p-4">
        {lines.length === 0 ? (
          // zinc-500, а не zinc-600: на `bg-zinc-950` шестисотый даёт 2.57:1, а
          // это единственная строка на экране, пока лог пуст. Тусклость тут не
          // «второстепенность», а невидимость.
          <p className="animate-pulse text-zinc-500">{t('componentsDeployLogWaiting')}</p>
        ) : (
          <div className="space-y-px">
            {lines.map((line, i) => (
              // Minor 12 (финальное ревью поставки 1): `groupDeployLogLines`
              // обрезает голову группы по капу — чистый индекс `i` тогда
              // указывает на другую строку после каждой обрезки, и React
              // переиспользует DOM-узлы под чужой контент. Строк без id нет,
              // поэтому ключ строим из содержимого (timestamp+message), а `i`
              // оставляем только тай-брейкером на дублирующиеся строки.
              <div key={`${line.timestamp}-${line.message}-${i}`} className="flex gap-3 leading-5">
                <span className="shrink-0 select-none text-zinc-600">
                  {formatTs(line.timestamp)}
                </span>
                <span className={cn(typeColor[line.type ?? 'log'])}>{line.message}</span>
              </div>
            ))}
          </div>
        )}

        {isStreaming && lines.length > 0 && (
          <div className="mt-1 flex items-center gap-2 text-zinc-600">
            {/* Жёлтый, как «идёт работа» во всей панели, — раньше был синий и
                спорил с бэйджем «Сборка» прямо над логом. Сырой `yellow-500`,
                а не токен `--status-building`: терминал всегда тёмный
                (`bg-zinc-950` выше), а токен в светлой теме приглушается под
                белый фон и на этом фоне тускнеет. */}
            <span className="inline-block size-1.5 animate-pulse rounded-full bg-yellow-500" />
            {t('componentsDeployLogStreaming')}
          </div>
        )}
      </div>

      {!stickToBottom && lines.length > 0 && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-3 right-3 flex items-center gap-1 rounded-full border border-zinc-700 bg-zinc-900/95 px-2.5 py-1 text-micro font-medium text-zinc-300 shadow-md backdrop-blur transition-colors hover:bg-zinc-800"
        >
          <ArrowDown className="size-4" />
          {t('componentsDeployLogToBottom')}
        </button>
      )}
    </div>
  );
}
