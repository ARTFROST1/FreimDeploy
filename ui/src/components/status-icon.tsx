import { cn } from '@/lib/utils';
import { isAnimatedGlyph, statusGlyph, type StatusGlyph } from '@/lib/status-glyph';

/**
 * Значок статуса в идиоме GitHub Actions: залитый диск с «вырезанным» из него
 * символом (галка, крест, косая черта) либо кольцо с точкой в центре.
 *
 * Цвет диска — `currentColor`, то есть его задаёт родитель (`text-status-*`);
 * символ вырезается цветом карточки (`fill-card`/`stroke-card`), а не белым,
 * иначе в тёмной теме галка светилась бы на зелёном диске вместо того, чтобы
 * читаться как отверстие.
 *
 * Кольцо «идёт работа» крутится целиком вместе с `<svg>`: на самом элементе
 * `animate-spin` работает без возни с `transform-box`, а центральная точка
 * лежит ровно на оси, поэтому её вращение незаметно.
 */

const RING = { cx: 8, cy: 8, r: 7, fill: 'none', strokeWidth: 2 } as const;
/** Три сегмента по (10.66 + 4) = 43.98 ≈ длина окружности r=7: делится
 * нацело, поэтому у пунктира нет шва, который бы дёргался при вращении. */
const DASH = '10.66 4';

function Glyph({ glyph }: { glyph: StatusGlyph }) {
  switch (glyph) {
    case 'success':
      return (
        <>
          <circle cx="8" cy="8" r="8" fill="currentColor" />
          <path
            d="M4.7 8.3 6.9 10.5 11.3 6"
            fill="none"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="stroke-card"
          />
        </>
      );
    case 'failure':
      return (
        <>
          <circle cx="8" cy="8" r="8" fill="currentColor" />
          <path
            d="M5.7 5.7 10.3 10.3M10.3 5.7 5.7 10.3"
            fill="none"
            strokeWidth="1.8"
            strokeLinecap="round"
            className="stroke-card"
          />
        </>
      );
    case 'progress':
      return (
        <>
          <circle {...RING} stroke="currentColor" strokeDasharray={DASH} strokeLinecap="round" />
          <circle cx="8" cy="8" r="3" fill="currentColor" />
        </>
      );
    case 'pending':
      return (
        <>
          <circle {...RING} stroke="currentColor" />
          <circle cx="8" cy="8" r="3" fill="currentColor" />
        </>
      );
    case 'stopped':
      return (
        <>
          <circle cx="8" cy="8" r="8" fill="currentColor" />
          <path
            d="M5.3 10.7 10.7 5.3"
            fill="none"
            strokeWidth="1.8"
            strokeLinecap="round"
            className="stroke-card"
          />
        </>
      );
    case 'warning':
      return (
        <>
          <circle cx="8" cy="8" r="8" fill="currentColor" />
          <path
            d="M8 3.9v4.6"
            fill="none"
            strokeWidth="1.8"
            strokeLinecap="round"
            className="stroke-card"
          />
          <circle cx="8" cy="11.5" r="1.05" className="fill-card" />
        </>
      );
    case 'idle':
      return <circle {...RING} stroke="currentColor" />;
  }
}

interface StatusIconProps {
  status: string;
  className?: string;
}

export function StatusIcon({ status, className }: StatusIconProps) {
  const glyph = statusGlyph(status);
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      className={cn(
        'size-3.5 shrink-0',
        // Уважает системную настройку «меньше движения»: без неё кольцо
        // просто замирает пунктиром, силуэт статуса не теряется.
        isAnimatedGlyph(glyph) &&
          'animate-spin motion-reduce:animate-none [animation-duration:1.6s]',
        className,
      )}
    >
      <Glyph glyph={glyph} />
    </svg>
  );
}
