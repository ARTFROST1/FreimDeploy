import { Globe } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { projectFaviconSrc, projectInitial, projectInitials } from '@/lib/site-favicon';

const SIZE_CLASSES = {
  16: 'h-4 w-4',
  20: 'h-5 w-5',
  // 32px — единственный размер, где буквенный фолбэк ещё читается: инициалы
  // на text-xs (12px) внутри 32px круга. На 16/20 тот же расчёт был
  // измерен и провален (см. ICON_CLASSES ниже) — там вместо букв иконка.
  32: 'h-8 w-8 text-xs',
} as const;

/*
 * 16/20px — буквенный фолбэк там ломался, а не выглядел тесно: реальный
 * замер (тестовая страница с IBM Plex Sans 500, теми же классами, без
 * overflow-hidden, scrollWidth/clientWidth) показал переполнение бокса у
 * широких пар инициалов уже на 12px (пол этой же волны), а под pointer:
 * coarse (13px) — почти у любой пары, включая «AB». Расти боксу вместе с
 * текстом тут нельзя не глядя: `SiteFavicon` встроен в четыре разных тесных
 * макета (свёрнутый сайдбар со status-точкой внутри `-bottom-0.5 -right-0.5`,
 * command-palette, server-overview, project-row) — и обе ветки компонента
 * (эта, картинка ниже) должны остаться одного размера, иначе бокс прыгает
 * при смене «грузится/не грузится». Поэтому не рост бокса, а другой знак:
 * при 16/20px вместо инициалов — иконка сайта (та же идиома, что уже несёт
 * `Globe` в service-card.tsx и settings-domain-section.tsx). У SVG-глифа
 * нет метрик шрифта и кернинга — размер точный и не плавает, поэтому просто
 * держим его меньше бокса, и переполнить нечем структурно.
 */
const ICON_CLASSES = {
  16: 'size-2.5',
  20: 'size-3',
} as const;

interface SiteFaviconProps {
  /** Имя проекта — источник инициалов для фолбэка. */
  name: string;
  /** id проекта; без него сразу буквенный аватар. */
  projectId?: string | null;
  size?: 16 | 20 | 32;
  className?: string;
  /** Иконка загрузилась — вызывается с самим узлом (для выборки цветов). */
  onReady?: (img: HTMLImageElement) => void;
  /**
   * По умолчанию true: на 16/20px непрогрузившийся favicon рисуется как
   * иконка сайта (см. ICON_CLASSES выше) — этого достаточно, когда рядом
   * есть видимое имя проекта (project-row.tsx, command-palette.tsx,
   * server-overview.tsx), и разные проекты не путаются, потому что их
   * подписывает текст, а не аватар.
   *
   * Выключить (`false`) нужно там, где имени рядом НЕТ — единственный
   * пример: свёрнутый сайдбар (`sidebar-project-item.tsx`), где имя
   * проекта уходит в `sr-only`. Там аватар — единственный различающий
   * сигнал, и одинаковый глобус у всех проектов без favicon хуже разных
   * пар букв, ради ухода от которых заводился Globe (ре-ревью Task 6,
   * раунд 2). Фолбэк на этот случай — не пара инициалов (не помещается,
   * измерено раньше), а ОДНА буква: `projectInitial` вместо
   * `projectInitials`, тоже измерено — см. task-6-report.md.
   */
  iconFallback?: boolean;
}

/**
 * Фавиконка сайта проекта с фолбэком на буквенный аватар.
 *
 * Источник — СВОЙ роут `/api/projects/:id/favicon`, куда панель заранее
 * скачала иконку (server/src/services/favicon-service.ts). Раньше здесь был
 * прямой `https://<домен>/favicon.ico`, и он плох двумя вещами: браузер
 * владельца ходил в чужой домен при каждом показе списка (утечка факта
 * захода), а полученная картинка была cross-origin — из неё нельзя достать
 * цвета для градиента, canvas «отравлен». Со своего origin можно.
 *
 * 404 (иконку ещё не скачали или сайт её не отдал) — обычный случай:
 * `onError` рисует фолбэк. На 32px — всегда инициалы (`text-xs`, читается).
 * На 16/20px — иконка сайта по умолчанию, либо одна буква, если вызывающая
 * сторона просит `iconFallback={false}` (см. проп) — на этих размерах пара
 * инициалов физически не помещается ни в каком варианте.
 */
export function SiteFavicon({
  name,
  projectId,
  size = 20,
  className,
  onReady,
  iconFallback = true,
}: SiteFaviconProps) {
  const url = projectId ? projectFaviconSrc(projectId) : null;
  const [failed, setFailed] = useState(false);

  // Новый проект — дать <img> ещё один шанс вместо залипания в фолбэке от
  // предыдущего рендера этого же DOM-узла (списки переиспользуют компоненты
  // по позиции, не по ключу).
  useEffect(() => {
    setFailed(false);
  }, [url]);

  const sizeClass = SIZE_CLASSES[size];

  if (!url || failed) {
    let fallback: React.ReactNode;
    if (size === 32) {
      fallback = projectInitials(name);
    } else if (iconFallback) {
      fallback = <Globe className={ICON_CLASSES[size]} />;
    } else {
      fallback = projectInitial(name);
    }
    return (
      <span
        className={cn(
          // `leading-none` не для красоты: у буквенного фолбэка (32px и
          // единственная буква на 16/20px) дефолтный line-height даёт
          // строку выше самого бокса даже при узких буквах — измерено:
          // scrollHeight 17-18px против clientHeight 16px на mouse/coarse.
          // Ширина букв не проблема (см. text-micro ниже), высота строки —
          // была, leading-none её убирает.
          'inline-flex shrink-0 items-center justify-center rounded-full bg-secondary font-medium leading-none text-secondary-foreground',
          // Пол шрифта нужен только для буквы — у иконки нет текста, класс
          // ей ничего не даёт и не мешает.
          !iconFallback && size !== 32 && 'text-micro',
          sizeClass,
          className,
        )}
        aria-hidden="true"
      >
        {fallback}
      </span>
    );
  }

  return (
    <img
      src={url}
      alt=""
      aria-hidden="true"
      onError={() => setFailed(true)}
      onLoad={(e) => onReady?.(e.currentTarget)}
      className={cn('shrink-0 rounded-full object-contain', sizeClass, className)}
      width={size}
      height={size}
    />
  );
}
