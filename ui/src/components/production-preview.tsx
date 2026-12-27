import { useCallback, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Camera, RefreshCw, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@fd/uikit';
import type { Deployment, PaginatedResponse } from '@fd/shared';
import { SiteFavicon } from '@/components/site-favicon';
import { captureScreenshot, fetchScreenshotStatus, projectScreenshotSrc } from '@/api/projects';
import { extractPalette, type FaviconPalette } from '@/lib/favicon-colors';
import { formatRelativeTime } from '@/lib/format';
import { mutationErrorText } from '@/lib/mutation-error';
import { can } from '@/lib/permissions';
import { isScreenshotBusy, lastSuccessfulDeployAt, screenshotView } from '@/lib/screenshot';
import { useCurrentUser } from '@/hooks/use-current-user';
import { cn } from '@/lib/utils';
import { ru, t } from '@/i18n';

interface ProductionPreviewProps {
  /** Имя проекта — источник инициалов фолбэка favicon. */
  name: string;
  /** id проекта — по нему берётся скачанная иконка и снятый кадр. */
  projectId?: string | null;
  /** Домен, показываемый под кадром; null — «Домен не настроен». */
  domain: string | null;
  className?: string;
}

/** Размер, в который ужимаем иконку перед разбором: 32×32 = 1024 пикселя —
 *  достаточно для доминирующих цветов и незаметно по времени. */
const SAMPLE = 32;

/**
 * Достать палитру из уже загруженной иконки. Работает только потому, что
 * иконка отдаётся с нашего origin (`/api/projects/:id/favicon`): у
 * cross-origin картинки canvas помечается «отравленным» и `getImageData`
 * бросает SecurityError.
 */
function paletteFrom(img: HTMLImageElement): FaviconPalette | null {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = SAMPLE;
    canvas.height = SAMPLE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, SAMPLE, SAMPLE);
    return extractPalette(ctx.getImageData(0, 0, SAMPLE, SAMPLE).data);
  } catch {
    // SVG без явных размеров, битые байты, отравленный canvas — всё это
    // штатный «градиента не будет», а не повод ронять страницу.
    return null;
  }
}

/**
 * Кадр карточки «Продакшн» (§3.2 дизайн-спеки, Vercel-паттерн): снятый
 * скриншот главной страницы, а пока его нет — фирменная заглушка (иконка сайта
 * по центру, домен снизу, соотношение 16:10).
 *
 * Заглушка НЕ запасной вариант, а полноправное состояние: съёмка — best-effort
 * (`packages/shared/src/constants/screenshot.ts`), браузера на хосте панели
 * может не быть вовсе. Её фон — мягкий градиент из цветов самой фавиконки:
 * карточка перестаёт быть одинаково серой у всех проектов и начинает
 * узнаваться с первого взгляда. Тот же градиент остаётся подложкой под кадром
 * ЧУЖОЙ пропорции, который вписывается целиком и рамку не заполняет.
 *
 * Решение «что показать» целиком лежит в `ui/src/lib/screenshot.ts` — здесь
 * только разметка (инвариант 5 карты `docs/map/ui.md`: тесты панели не
 * поднимают jsdom и `.tsx` не читают).
 */
export function ProductionPreview({ name, projectId, domain, className }: ProductionPreviewProps) {
  const [palette, setPalette] = useState<FaviconPalette | null>(null);
  const [frameBroken, setFrameBroken] = useState(false);
  const queryClient = useQueryClient();
  const { user } = useCurrentUser();

  const handleReady = useCallback((img: HTMLImageElement) => {
    setPalette(paletteFrom(img));
  }, []);

  /**
   * Состояние превью. `retry: false` — маршрута может не быть вовсе (панель из
   * dist новее бэкенда), и три круга ретраев ради предсказуемого 404 только
   * задержали бы заглушку. Отказ сюда и приходит как `undefined`: карточка
   * рисует ровно то, что рисовала до §3.12.
   */
  const { data: status } = useQuery({
    queryKey: ['project-screenshot', projectId],
    queryFn: () => fetchScreenshotStatus(projectId!),
    enabled: !!projectId,
    retry: false,
  });

  /**
   * Последний удачный деплой — из УЖЕ загруженного кэша страницы, без своего
   * запроса (тот же приём, что у ⌘K-палитры). Кэша нет — карточка просто не
   * заявляет, что кадр устарел: молчание честнее догадки.
   */
  const deployments = queryClient.getQueryData<PaginatedResponse<Deployment>>([
    'deployments',
    projectId,
  ]);

  const view = screenshotView(status, {
    lastSuccessAt: lastSuccessfulDeployAt(deployments?.items),
    allowed: can(user, 'manage_projects'),
  });

  const capture = useMutation({
    mutationFn: () => captureScreenshot(projectId!),
    /**
     * Кладём ОТВЕТ, а не перезапрашиваем состояние.
     *
     * `invalidateQueries` здесь молча терял ПЕРВЫЙ в жизни проекта провал: у
     * схемы `bytes` NOT NULL, строки без кадра не существует, поэтому первый
     * провал записать в БД некуда — сервер подставляет его прямо в ответ
     * (`persisted:false`, см. `POST /:id/screenshot`). Перезапрос читал ту же
     * пустую таблицу и рисовал «кадра нет» вместо «съёмка только что упала и
     * вот почему».
     */
    onSuccess: (state) => {
      setFrameBroken(false);
      queryClient.setQueryData(['project-screenshot', projectId], state);
    },
    onError: (e) => {
      const text = mutationErrorText(e, t('componentsPreviewCaptureError'));
      // 429 SCREENSHOT_BUSY — не поломка, а «слот занят»: съёмка идёт по одной
      // на панель. Красный тост тут врёт, и владелец идёт чинить исправное.
      if (isScreenshotBusy(e)) toast.info(text);
      else toast.error(text);
    },
  });

  // Два мягких пятна, а не жёсткая линейная растяжка: радиальные градиенты
  // с низкой непрозрачностью читаются как подсветка позади иконки и не спорят
  // с текстом домена под ней.
  const background = palette
    ? `radial-gradient(120% 90% at 30% 25%, ${palette.from}59 0%, transparent 60%),
       radial-gradient(110% 90% at 75% 80%, ${palette.to}45 0%, transparent 62%)`
    : undefined;

  // Байты могли исчезнуть между ответом состояния и загрузкой картинки
  // (проект пересоздали, кадр вычистили) — тогда честнее вернуться к заглушке,
  // чем оставить дыру с alt-текстом.
  const showFrame = view.frame && !!projectId && !frameBroken;
  const domainLabel = domain ?? t('componentsPreviewNoDomain');

  return (
    <div className={cn('flex w-full shrink-0 flex-col gap-1.5', className)}>
      <div className="relative flex aspect-[16/10] w-full flex-col items-center justify-center gap-3 overflow-hidden rounded-lg border border-border bg-secondary px-4">
        {background && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 transition-opacity duration-500"
            style={{ background }}
          />
        )}

        {showFrame ? (
          <>
            <img
              src={projectScreenshotSrc(projectId, view.capturedAt)}
              alt={t('componentsPreviewFrameAlt')}
              onError={() => setFrameBroken(true)}
              className={cn(
                'absolute inset-0 h-full w-full',
                // `contain` — только для кадра чужой пропорции: растянуть его
                // под рамку значило бы показать сайт, которого не было.
                view.fit === 'cover' ? 'object-cover' : 'object-contain',
              )}
            />
            {/* Домен остаётся на месте и поверх кадра: карточка узнаётся по
                адресу, а не по картинке, и без подложки он тонет в скриншоте. */}
            <span className="absolute inset-x-0 bottom-0 truncate bg-background/75 px-3 py-1.5 text-center font-mono text-xs text-muted-foreground backdrop-blur-sm">
              {domainLabel}
            </span>
          </>
        ) : (
          <>
            <SiteFavicon name={name} projectId={projectId} size={32} onReady={handleReady} />
            <span className="relative max-w-full truncate font-mono text-xs text-muted-foreground">
              {domainLabel}
            </span>
          </>
        )}
      </div>

      {/* Подпись под кадром — возраст и то, чему в кадре нельзя верить.
          Внутрь рамки это не лезет: карточка «Продакшн» показывает сайт, а не
          управляет съёмкой. Строки нет вовсе, когда сказать нечего. */}
      {(view.capturedAt || view.failed || view.canCapture) && (
        <div className="flex min-h-6 items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5 text-xs leading-5">
            {view.capturedAt && (
              <span className="truncate text-muted-foreground">
                {ru.componentsPreviewCapturedAt(formatRelativeTime(view.capturedAt))}
              </span>
            )}
            {view.failed && (
              <span
                className="flex items-center gap-1 truncate text-status-error"
                title={view.failure ? ru.componentsPreviewFailureReason(view.failure) : undefined}
              >
                <TriangleAlert className="h-3 w-3 shrink-0" />
                {t('componentsPreviewFailed')}
              </span>
            )}
            {/* «Устарел» и «сломалось» — разные новости, но обе про одно:
                перед тобой прошлый вид сайта. Когда съёмка упала, о возрасте
                уже сказано красной строкой, второй раз не повторяемся. */}
            {view.stale && !view.failed && (
              <span className="truncate text-status-warning">{t('componentsPreviewStale')}</span>
            )}
          </div>

          {view.canCapture && (
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 gap-1.5 px-2 text-muted-foreground"
              disabled={capture.isPending}
              onClick={() => capture.mutate()}
              aria-label={
                view.frame ? t('componentsPreviewRecapture') : t('componentsPreviewCapture')
              }
            >
              {capture.isPending ? (
                <>
                  <RefreshCw className="h-3 w-3 animate-spin" />
                  {t('componentsPreviewCapturing')}
                </>
              ) : view.frame ? (
                <>
                  <RefreshCw className="h-3 w-3" />
                  {t('componentsPreviewRecapture')}
                </>
              ) : (
                <>
                  <Camera className="h-3 w-3" />
                  {t('componentsPreviewCapture')}
                </>
              )}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
