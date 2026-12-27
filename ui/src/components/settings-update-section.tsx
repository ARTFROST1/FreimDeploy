import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import {
  checkSelfUpdate,
  fetchSelfUpdateLog,
  fetchSelfUpdateStatus,
  startSelfUpdate,
} from '@/api/system';
import { fetchSettings, updateSettings } from '@/api/settings';
import { confirmAction } from '@/components/confirm-dialog';
import { cn } from '@/lib/utils';
import { mutationErrorText } from '@/lib/mutation-error';
import {
  blockedReasonText,
  checkedAgoText,
  formatLastRun,
  isProgressBusy,
  pollIntervalMs,
  progressText,
  updateProgress,
} from '@/lib/self-update';
import { CardSkeleton } from './settings-card-skeleton';
import {
  Button,
  Label,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Separator,
  Switch,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

/**
 * Карточка «Обновления» (спека 2026-09-07-self-update, §5.1).
 *
 * Дом обновлений — «О программе», под `manage_settings`: тем же правом гейтятся
 * `POST /api/system/update` и журнал юнита, поэтому карточка не может
 * показаться тому, кому сервер откажет (инвариант 8, «скрытая кнопка =
 * отвергнутый запрос»).
 *
 * ГЛАВНАЯ ТОНКОСТЬ ЭКРАНА. Обновление убивает саму панель: пока systemd
 * поднимает новый релиз, `GET /api/system/update` падает. Это НЕ ошибка —
 * это ожидание, и `updateProgress` (`lib/self-update.ts`) разводит эти два
 * смысла по `startedFrom`: пока мы знаем, с какой версии стартовали, падающий
 * запрос читается как «перезапускается». Когда `currentVersion` меняется —
 * тост и `location.reload()`: у нового релиза новый бандл SPA, и без
 * перезагрузки владелец остаётся на старом коде против нового API.
 *
 * Вся логика состояний — в `lib/self-update.ts`, здесь только разметка и
 * запросы: jsdom в проекте `ui` не поднимается (инвариант 5 карты ui.md).
 */

/** Полночь-строкой для подписи ночного окна: `4` → `04:00`. */
function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

export function UpdateSection() {
  const queryClient = useQueryClient();

  /**
   * Версия, с которой начался прогон. `null` — прогона нет; всё остальное
   * состояние экрана выводится из неё и из ответа сервера, отдельного флага
   * «идёт» здесь нет намеренно: он неминуемо разъехался бы с сервером.
   */
  const [startedFrom, setStartedFrom] = useState<string | null>(null);
  /**
   * С какого момента опросы падают подряд. По нему считается потолок ожидания
   * (`RESTART_CEILING_MS`): панель, не вернувшаяся за три минуты, — уже не
   * «перезапускается», а повод идти на сервер.
   */
  const [restartingSince, setRestartingSince] = useState<number | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const reloaded = useRef(false);

  const {
    data: status,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ['self-update'],
    queryFn: fetchSelfUpdateStatus,
    // Функцией, а не числом: частота зависит от состояния ЭТОГО ЖЕ запроса
    // (`pollIntervalMs` — 3 с на время прогона, минута во всех остальных
    // случаях), а числом её пришлось бы считать до того, как ответ придёт.
    refetchInterval: (query) =>
      pollIntervalMs(
        updateProgress({
          status: query.state.data,
          startedFrom,
          fetchFailing: query.state.status === 'error' && startedFrom !== null,
          restartingSince,
          nowMs: Date.now(),
        }),
      ),
    // Ретрай тут вреден: во время рестарта он растянул бы каждый опрос на
    // минуты и спрятал бы от карточки сам факт «панели сейчас нет».
    retry: false,
  });

  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: fetchSettings });

  const fetchFailing = isError && startedFrom !== null;

  // Первый упавший опрос запускает отсчёт, первый удавшийся — сбрасывает.
  useEffect(() => {
    setRestartingSince((since) => (fetchFailing ? (since ?? Date.now()) : null));
  }, [fetchFailing]);

  const progress = updateProgress({
    status,
    startedFrom,
    fetchFailing,
    restartingSince,
    nowMs: Date.now(),
  });
  const busy = isProgressBusy(progress);
  const note = status ? progressText(progress, status.currentVersion) : null;

  /**
   * Тумблер читает состояние из СТАТУСА, а не из ответа `fetchSettings`.
   *
   * Оба показывают один и тот же ключ `self_update_auto_enabled`, но статус
   * приходит первым запросом карточки, а настройки — вторым и независимым:
   * на первом кадре включённая автоматика успевала моргнуть выключенной.
   * `settings` остаётся запасным путём ровно на те кадры, пока статуса нет.
   */
  const autoEnabled = status?.auto.enabled ?? settings?.self_update_auto_enabled === 'true';

  /**
   * Прогон могли запустить не отсюда — ночным окном или из соседней вкладки.
   * Тогда «идёт» видно только по статусу, и карточка перенимает его, чтобы
   * показывать индикатор и опрашивать чаще (§5.1). Вечного `pending` сервер
   * не оставляет — он сам закрывает запись по грейс-периоду.
   */
  useEffect(() => {
    if (startedFrom !== null || !status) return;
    if (status.unit === 'running' || status.lastRun?.result === 'pending') {
      setStartedFrom(status.currentVersion);
    }
  }, [status, startedFrom]);

  /**
   * Готово: один тост и одна перезагрузка на прогон.
   *
   * Две тонкости, и обе — из ревью, а не из осторожности.
   *
   * 1. **Зависимость — примитив, а не объект статуса.** Ключ `['self-update']`
   *    общий с подвалом сайдбара, и его собственный минутный опрос кладёт в
   *    кэш НОВЫЙ объект (хотя бы `lastRun.finishedAt` другой). Эффект,
   *    зависящий от объекта, перезапускался бы от чужого запроса.
   * 2. **Cleanup'а нет намеренно.** Он снимал бы уже взведённый таймер, а
   *    флаг `reloaded` не дал бы взвести новый — перезагрузка не случилась бы
   *    вовсе, и вкладка молча осталась бы на СТАРОМ бандле против нового API.
   *    Одноразовость и так обеспечена флагом, а таймер обязан дожить до
   *    перезагрузки: снимать его не за чем — страница всё равно уходит.
   */
  const doneVersion = progress === 'done' ? (status?.currentVersion ?? null) : null;
  useEffect(() => {
    if (doneVersion === null || reloaded.current) return;
    reloaded.current = true;
    toast.success(ru.platformSettingsUpdateDone(doneVersion));
    setTimeout(() => window.location.reload(), 1500);
  }, [doneVersion]);

  const check = useMutation({
    mutationFn: checkSelfUpdate,
    onSuccess: (fresh) => queryClient.setQueryData(['self-update'], fresh),
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsUpdateCheckFailed'))),
  });

  const start = useMutation({
    mutationFn: startSelfUpdate,
    onSuccess: (fresh) => {
      // От версии, на которой панель была В МОМЕНТ старта: смена именно её и
      // означает «доехало».
      setStartedFrom(fresh.currentVersion);
      queryClient.setQueryData(['self-update'], fresh);
    },
    // 409 несёт готовый русский текст причины — показываем его, а не «ошибка».
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsUpdateStartFailed'))),
  });

  const toggleAuto = useMutation({
    mutationFn: (enabled: boolean) =>
      updateSettings({ self_update_auto_enabled: enabled ? 'true' : 'false' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      queryClient.invalidateQueries({ queryKey: ['self-update'] });
      toast.success(t('platformSettingsUpdateAutoSaved'));
    },
    onError: (err) =>
      toast.error(mutationErrorText(err, t('platformSettingsUpdateAutoSaveFailed'))),
  });

  const log = useQuery({
    queryKey: ['self-update-log'],
    queryFn: () => fetchSelfUpdateLog(200),
    enabled: logOpen,
    retry: false,
  });

  if (isLoading) return <CardSkeleton />;
  // Статуса нет и не будет (нет прав, сервер старее этой волны) — карточка,
  // которая не может ответить ни на один свой вопрос, лучше отсутствует.
  if (!status) return null;

  const latestVersion = status.latest?.version ?? null;
  const checkedAgo = checkedAgoText(status.latest?.checkedAt, Date.now());
  const lastRun = formatLastRun(status.lastRun);
  const reason = blockedReasonText(status.blockedReason);
  /**
   * Терминальные состояния объясняют причину блокировки наравне с покоем.
   * Ревью: после `lost` (панель не вернулась) кнопка могла остаться серой без
   * единого слова почему — например при `queue_busy`, которую подхватил
   * поднявшийся воркер. Отключённая кнопка без объяснения — тупик.
   */
  const reasonVisible =
    progress === 'idle' || progress === 'lost' || progress === 'failed' || progress === 'noop';

  async function onStart() {
    const confirmed = await confirmAction({
      title: t('platformSettingsUpdateConfirmTitle'),
      description: t('platformSettingsUpdateConfirmText'),
      confirmText: t('platformSettingsUpdateConfirmOk'),
    });
    if (!confirmed) return;
    start.mutate();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <RefreshCw className="size-4" />
          {t('platformSettingsUpdateTitle')}
        </CardTitle>
        <CardDescription>{t('platformSettingsUpdateHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="font-mono">
            {ru.platformSettingsUpdateInstalled(status.currentVersion)}
          </span>
          {!status.updateAvailable && status.blockedReason !== 'dev' && (
            <span className="text-muted-foreground">{t('platformSettingsUpdateUpToDate')}</span>
          )}
          {checkedAgo && <span className="text-xs text-muted-foreground">{checkedAgo}</span>}
          <Button
            size="sm"
            onClick={status.updateAvailable && latestVersion ? onStart : () => check.mutate()}
            disabled={
              status.updateAvailable && latestVersion
                ? !status.canStart || start.isPending || busy
                : check.isPending
            }
          >
            {(check.isPending || start.isPending) && (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            )}
            {status.updateAvailable && latestVersion
              ? ru.platformSettingsUpdateButton(latestVersion)
              : t('platformSettingsUpdateCheck')}
          </Button>
        </div>

        {/* Ошибка ПРОВЕРКИ, а не обновления: версия на экране остаётся прежней,
            поэтому это предупреждение под строкой, а не красное состояние. */}
        {status.latest?.error && (
          <p className="text-xs text-status-warning">
            {ru.platformSettingsUpdateCheckError(status.latest.error)}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          {reasonVisible && reason && (
            <span className="text-xs text-muted-foreground">{reason}</span>
          )}
          {note && (
            <span
              className={cn(
                'flex items-center gap-2 text-sm',
                // Провал — состояние («сломалось»), потеря — предупреждение
                // («сломалось или нет, отсюда не видно»), остальное спокойно.
                progress === 'failed' && 'text-status-error',
                progress === 'lost' && 'text-status-warning',
                (progress === 'running' || progress === 'restarting' || progress === 'noop') &&
                  'text-muted-foreground',
              )}
            >
              {(progress === 'running' || progress === 'restarting') && (
                <Loader2 className="size-4 animate-spin" />
              )}
              {note}
            </span>
          )}
        </div>

        <div>
          <Button
            size="sm"
            variant="ghost"
            className="px-2"
            onClick={() => setLogOpen((open) => !open)}
          >
            {logOpen ? t('platformSettingsUpdateHideLog') : t('platformSettingsUpdateShowLog')}
          </Button>
          {logOpen && (
            <pre className="mt-2 max-h-72 overflow-auto rounded bg-muted p-3 font-mono text-xs">
              {log.isPending
                ? t('commonLoading')
                : log.data?.lines.length
                  ? log.data.lines.join('\n')
                  : t('platformSettingsUpdateLogEmpty')}
            </pre>
          )}
        </div>

        <Separator />

        <div className="flex items-center gap-3">
          <Switch
            id="self-update-auto"
            checked={autoEnabled}
            disabled={toggleAuto.isPending}
            onCheckedChange={(checked) => toggleAuto.mutate(checked)}
            aria-label={t('platformSettingsUpdateAutoLabel')}
          />
          <Label htmlFor="self-update-auto">{t('platformSettingsUpdateAutoLabel')}</Label>
        </div>
        <p className="text-xs text-muted-foreground">
          {ru.platformSettingsUpdateAutoHint(
            hourLabel(status.auto.windowStartHour),
            hourLabel(status.auto.windowEndHour),
          )}
        </p>

        {lastRun && <p className="text-xs text-muted-foreground">{lastRun}</p>}
      </CardContent>
    </Card>
  );
}
