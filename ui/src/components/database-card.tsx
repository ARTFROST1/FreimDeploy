import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Loader2,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Skeleton,
} from '@fd/uikit';
import { toast } from 'sonner';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { mutationErrorText } from '@/lib/mutation-error';
import type { PgRestorePlan } from '@fd/shared';

import {
  createProjectDatabase,
  databaseDumpUrl,
  deleteProjectDatabase,
  fetchProjectDatabase,
  dryRunProjectDatabaseRestore,
  fetchProjectDatabaseSnapshots,
  restoreProjectDatabase,
  revealEnvVar,
  rotateProjectDatabasePassword,
} from '@/api/projects';
import {
  databaseCardState,
  databaseExposureWarning,
  databaseStatusView,
  formatBytes,
  manualEnsureCommand,
  maskedDatabaseUrl,
} from '@/lib/database';
import { cn } from '@/lib/utils';
import { ru, t } from '@/i18n';

/**
 * «База данных» на странице проекта (задача П6, «БД как сервис»).
 *
 * Пусто → одна кнопка. Создана → движок, имя, статус, `DATABASE_URL` с
 * раскрытием по клику (тот же путь `GET /:id/env/reveal`, что и глазик в
 * редакторе окружения — второго способа расшифровать секрет в панели нет и не
 * должно быть), «Скачать дамп», «Сменить пароль», «Восстановить из бэкапа» и
 * «Удалить» — последние три с подтверждением паролем панели.
 */
export function DatabaseCard({
  projectId,
  projectName,
}: {
  projectId: string;
  /** Текущее имя проекта — только чтобы заметить расхождение со слагом базы. */
  projectName?: string;
}) {
  const queryClient = useQueryClient();
  const [checkHealth, setCheckHealth] = useState(false);
  const [checking, setChecking] = useState(false);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotatePassword, setRotatePassword] = useState('');
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restoreSnapshot, setRestoreSnapshot] = useState('');
  const [restorePassword, setRestorePassword] = useState('');
  /** §3.18: ответ dry-run — есть ли дамп ЭТОЙ базы в выбранном снимке. */
  const [restorePlan, setRestorePlan] = useState<PgRestorePlan | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [justCreated, setJustCreated] = useState(false);
  /**
   * §3.32(а). Отказ `--ensure`, который владелец обходит сам: apt не может
   * писать внутри mount-namespace юнита панели, и лечится это тем же хелпером,
   * запущенным по SSH. Держим отдельным состоянием, а НЕ только тостом: тост
   * исчезает через несколько секунд, а команду из него надо выделять мышью —
   * это ровно то, из-за чего отказ и был недейственным.
   */
  const [manualFix, setManualFix] = useState<{ command: string; message: string } | null>(null);

  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey: ['project-database', projectId, checkHealth],
    queryFn: () => fetchProjectDatabase(projectId, { health: checkHealth }),
    enabled: !!projectId,
    // «Проверить на сервере» меняет `checkHealth`, то есть КЛЮЧ запроса, а у
    // нового ключа своих данных нет. Без этой строки карточка на время
    // SSH-раундтрипа теряла уже известную строку базы и схлопывалась в
    // скелетон — а с прежним условием рендера (дефект B2) и вовсе в «У проекта
    // нет базы данных» с кнопкой создания. Держим предыдущий ответ, пока не
    // придёт новый.
    placeholderData: (previous) => previous,
  });

  /**
   * «Проверить на сервере» must ASK THE SERVER every time (review M10).
   * Flipping a one-way state flag only worked once: the second click changed
   * nothing, react-query answered from cache, and the card kept showing a
   * verdict from minutes ago — precisely when the owner is clicking because
   * they think something has changed.
   */
  const runHealthCheck = async (): Promise<void> => {
    setChecking(true);
    setCheckHealth(true);
    try {
      await refetch();
    } finally {
      setChecking(false);
    }
  };

  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['project-database', projectId] });
    // Создание/удаление меняет набор env-переменных проекта, а вместе с ним и
    // признак envStale в карточке проекта — обе очереди надо обновить.
    void queryClient.invalidateQueries({ queryKey: ['env', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
  };

  const create = useMutation({
    mutationFn: () => createProjectDatabase(projectId),
    onSuccess: (result) => {
      toast.success(t('componentsDbCreated'), { description: result.warning });
      setJustCreated(true);
      setManualFix(null);
    },
    onError: (err: Error) => {
      toast.error(t('componentsDbCreateFailed'), {
        description: mutationErrorText(err, t('componentsDbServerRefusedNoReason')),
      });
      // §3.32(а): если отказ несёт команду, она остаётся на странице с кнопкой
      // копирования — тост тут только чтобы отказ был заметен.
      const command = manualEnsureCommand(err);
      setManualFix(command ? { command, message: err.message } : null);
    },
    // Именно onSettled, а не onSuccess (дефект B2): провижининг базы — это
    // SSH-сессия на сервер проекта, и она может доехать до конца, а ответ до
    // браузера — нет (обрыв связи, 502 от прокси). Тогда база на сервере ЕСТЬ,
    // а карточка, не перечитав состояние, продолжает предлагать её создать —
    // и следующая попытка отвечает 409 ALREADY_EXISTS без объяснения, что же
    // на самом деле произошло. Перечитываем на любом исходе.
    onSettled: invalidate,
  });

  const remove = useMutation({
    mutationFn: (pw: string) => deleteProjectDatabase(projectId, pw),
    // Тот же приём, что у создания выше (§3.33а): `warning` сервера — не
    // косметика. Там едет «бэкап-агент не узнал, что базы больше нет» (он
    // будет каждую ночь пытаться снять её дамп, QA F-21) и «DATABASE_URL
    // оставлена без изменений» (ревью M8). Фиксированный текст успеха, который
    // здесь стоял, превращал оба предупреждения в тишину — а починить их можно
    // только зная о них.
    onSuccess: (result) => {
      toast.success(t('componentsDbDeleted'), { description: result.warning ?? undefined });
      setDeleteOpen(false);
      setPassword('');
      setRevealed(null);
      invalidate();
    },
    onError: (err) =>
      toast.error(t('componentsDbDeleteFailed'), {
        description: mutationErrorText(err, t('componentsDbServerRefusedNoReason')),
      }),
  });

  const rotate = useMutation({
    mutationFn: (pw: string) => rotateProjectDatabasePassword(projectId, pw),
    onSuccess: (result) => {
      // `warning` тут ВСЕГДА непустой: даже на самом успешном пути надо
      // сказать, что сайт увидит новый пароль только со следующим деплоем.
      toast.success(t('componentsDbPasswordRotated'), { description: result.warning });
      setRotateOpen(false);
      setRotatePassword('');
      // Раскрытое значение стало неверным ровно в этот момент — прячем, иначе
      // владелец скопирует строку, которая уже не подключается.
      setRevealed(null);
      invalidate();
    },
    onError: (err) =>
      toast.error(t('componentsDbRotateFailed'), {
        description: mutationErrorText(err, t('componentsDbServerRefusedNoReason')),
      }),
  });

  // §3.18. Список снимков — у сервера, где база РЕАЛЬНО создана; запрос
  // включается только когда диалог открыт: это SSH-плюс-restic по бакету, и
  // платить за него при каждой отрисовке страницы проекта незачем.
  const snapshots = useQuery({
    queryKey: ['project-database-snapshots', projectId],
    queryFn: () => fetchProjectDatabaseSnapshots(projectId),
    enabled: restoreOpen,
  });

  const dryRun = useMutation({
    mutationFn: (snapshotId: string) => dryRunProjectDatabaseRestore(projectId, snapshotId),
    onSuccess: setRestorePlan,
    onError: (err) =>
      toast.error(t('componentsDbSnapshotCheckFailed'), {
        description: mutationErrorText(err, t('componentsDbServerRefusedNoReason')),
      }),
  });

  const restore = useMutation({
    mutationFn: ({ snapshotId, pw }: { snapshotId: string; pw: string }) =>
      restoreProjectDatabase(projectId, snapshotId, pw),
    onSuccess: (result) => {
      // `warning` тут ВСЕГДА непустой: даже чистое восстановление требует
      // перезапуска сайта, а `ignoredErrors > 0` — это отдельное состояние
      // базы, которое нельзя накрыть словом «Восстановлено».
      toast.success(t('componentsDbRestored'), { description: result.warning });
      setRestoreOpen(false);
      setRestorePassword('');
      setRestorePlan(null);
      invalidate();
    },
    onError: (err) =>
      toast.error(t('componentsDbRestoreFailed'), {
        description: mutationErrorText(err, t('componentsDbServerRefusedNoReason')),
      }),
  });

  const reveal = useMutation({
    mutationFn: () => revealEnvVar(projectId, 'DATABASE_URL'),
    onSuccess: (result) => setRevealed(result.value),
    onError: (err) =>
      toast.error(t('componentsDbRevealFailed'), {
        description: mutationErrorText(err, t('componentsDbServerRefusedNoReason')),
      }),
  });

  // Дефект B2: «базы нет» — это ОТВЕТ сервера, а не отсутствие ответа. Разбор
  // трёх исходов живёт в `ui/src/lib/database.ts` (фронт-тесты не импортируют
  // .tsx), здесь — только рисование.
  const cardState = databaseCardState({ isPending, isError, error, data });

  if (cardState.kind === 'loading') {
    return (
      <Card className="p-4">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="mt-4 h-10 w-full" />
      </Card>
    );
  }

  if (cardState.kind === 'error') {
    return (
      <Card className="flex flex-col items-center justify-center gap-3 p-4 py-10 text-center">
        <Database className="h-8 w-8 text-status-error/40" />
        <p className="max-w-xs text-sm text-muted-foreground">{t('componentsDbLoadError')}</p>
        <p className="max-w-xs text-xs text-status-error">{cardState.message}</p>
        <Button size="sm" variant="outline" disabled={checking} onClick={() => void refetch()}>
          <RefreshCw className={cn('mr-2 h-4 w-4', checking && 'animate-spin')} />
          {t('commonRetry')}
        </Button>
      </Card>
    );
  }

  if (cardState.kind === 'empty') {
    return (
      <Card className="flex flex-col items-center justify-center gap-3 p-4 py-10 text-center">
        <Database className="h-8 w-8 text-muted-foreground/30" />
        <p className="max-w-xs text-sm text-muted-foreground">
          {t('componentsDbEmptyLead')}
          <code>DATABASE_URL</code>.
        </p>
        <Button size="sm" onClick={() => create.mutate()} disabled={create.isPending}>
          {create.isPending ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Database className="mr-2 h-4 w-4" />
          )}
          {t('componentsDbCreateButton')}
        </Button>
        {/*
          §3.32(а). Панель не может поставить PostgreSQL на СВОЁМ хосте: apt не
          пишет внутри mount-namespace её юнита (ProtectSystem=strict), а
          выйти из него нечем. Сделать это может владелец — тем же хелпером по
          SSH. Раньше команда приезжала абзацем внутри тоста: он исчезает, а
          команду из него надо выделять мышью. Здесь она остаётся на странице
          и забирается в один клик.
        */}
        {manualFix && (
          <div className="mt-2 w-full max-w-md rounded border border-status-warning/40 bg-muted/40 p-3 text-left">
            <p className="text-xs text-muted-foreground">{manualFix.message}</p>
            <div className="mt-2 flex items-center gap-2">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded bg-muted px-2 py-1 font-mono text-xs">
                {manualFix.command}
              </code>
              <Button
                size="icon"
                variant="ghost"
                title={t('componentsDbCopyCommand')}
                onClick={() => void copyWithToast(manualFix.command)}
              >
                <Copy className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}
      </Card>
    );
  }

  const database = cardState.database;

  const status = databaseStatusView(database, data?.health ?? null);
  const exposure = databaseExposureWarning(data?.health ?? null);

  return (
    <Card className="p-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Database className="h-4 w-4" />
          {t('componentsDbCardTitle')}
        </h2>
        <div className="flex items-center gap-2">
          <Badge
            variant={status.tone === 'ok' ? 'secondary' : 'outline'}
            className={cn(
              status.tone === 'error' && 'border-status-error/40 text-status-error',
              status.tone === 'pending' && 'border-status-warning/40 text-status-warning',
            )}
          >
            {status.label}
          </Badge>
          <Button
            size="icon"
            variant="ghost"
            title={t('componentsDbCheckOnServer')}
            disabled={checking}
            onClick={() => void runHealthCheck()}
          >
            <RefreshCw className={cn('h-4 w-4', checking && 'animate-spin')} />
          </Button>
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-xs text-muted-foreground">{t('componentsDbEngineLabel')}</dt>
          <dd className="font-medium text-foreground">PostgreSQL</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">{t('componentsDbNameLabel')}</dt>
          <dd className="truncate font-mono text-xs text-foreground">{database.dbName}</dd>
        </div>
        {projectName && projectName !== database.slug && (
          <div className="col-span-2">
            <dt className="text-xs text-muted-foreground">{t('componentsDbSlugLabel')}</dt>
            {/*
              Проект переименован после создания базы. Имя базы за ним НЕ
              идёт — она так и осталась fdb_<исходный слаг>, и это правильно:
              переезд данных переименованием переменной не делается.
            */}
            <dd className="font-mono text-xs text-foreground">{database.slug}</dd>
          </div>
        )}
      </dl>

      {status.hint && <p className="mt-3 text-xs text-status-error">{status.hint}</p>}

      {/*
        §3.19. Строка подключения указывает на 127.0.0.1, и на свежем Debian
        это правда. На сервере, где PostgreSQL стоял ДО Freim Deploy, конфиг
        чужой — база может слушать весь мир, а карточка без этой строки
        показывала бы только loopback-URL и слово «Готова». Панель чужой
        postgresql.conf не трогает: рестарт кластера оборвал бы соединения
        чужих баз. Ответ приходит от `fd-db --status`, то есть после кнопки
        «Проверить на сервере».
      */}
      {exposure && <p className="mt-3 text-xs text-status-warning">{exposure}</p>}

      {/*
        Ночной бэкап узнаёт о базе из ключа PG_DATABASES, который панель
        отправляет агенту при ПРОВИЖИНИНГЕ бэкапов — то есть база, созданная
        после настройки бэкапов, в снимок не попадёт, пока провижининг не
        прогнали ещё раз. Определить «уже отправлен ли её слаг» дёшево нельзя:
        панель не хранит последний отправленный конфиг, а спрашивать сервер —
        ещё одна SSH-сессия на отрисовку карточки. Поэтому подсказка
        статическая и показывается сразу после создания, когда она и нужна.
      */}
      {justCreated && (
        <p className="mt-3 text-xs text-muted-foreground">{t('componentsDbBackupPickupNote')}</p>
      )}

      <div className="mt-4">
        <p className="text-xs text-muted-foreground">DATABASE_URL</p>
        {/*
          QA F-18. Строку подключения раскрывают ровно затем, чтобы её ЗАБРАТЬ:
          вставить в psql, в GUI-клиент, в локальный .env. Раньше здесь стоял
          `truncate` и никакой кнопки — длинный `postgres://…` обрывался
          многоточием, не прокручивался и не выделялся целиком, то есть глазик
          показывал секрет, которым нельзя воспользоваться. Теперь значение
          прокручивается по горизонтали, а рядом та же кнопка копирования, что
          у URL вебхука и секрета автодеплоя в настройках проекта.
        */}
        <div className="mt-1 flex items-center gap-2">
          <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded bg-muted px-2 py-1 font-mono text-xs">
            {revealed ?? maskedDatabaseUrl(database)}
          </code>
          <Button
            size="icon"
            variant="ghost"
            title={revealed ? t('componentsDbHide') : t('componentsRevealValue')}
            disabled={reveal.isPending}
            onClick={() => (revealed ? setRevealed(null) : reveal.mutate())}
          >
            {revealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </Button>
          {/*
            Кнопка появляется только у раскрытого значения: копировать маску
            `postgres://user:••••••••@…` — это дать владельцу строку, которая
            молча не подключится.
          */}
          {revealed && (
            <Button
              size="icon"
              variant="ghost"
              title={t('componentsDbCopy')}
              onClick={() => void copyWithToast(revealed)}
            >
              <Copy className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={downloading}
          onClick={() => {
            // Обычная авторизованная навигация: ответ приходит с
            // Content-Disposition: attachment, поэтому браузер скачивает файл
            // и со страницы никуда не уходит. Через api.get дамп прошёл бы
            // через JSON-парсер и перестал бы быть архивом.
            setDownloading(true);
            const link = document.createElement('a');
            link.href = databaseDumpUrl(projectId);
            // target="_blank" (review M11): the response can also be an ERROR
            // — a 502 from the helper, a 429 from the narrow rate-limit — and
            // navigating the current tab to that JSON would throw the owner
            // out of the panel and lose the page state behind it. With a new
            // tab, a successful download leaves the panel exactly where it was
            // and a failure is a tab they can close.
            link.target = '_blank';
            link.rel = 'noopener';
            document.body.appendChild(link);
            link.click();
            link.remove();
            // Ответа тут не дождаться — снимаем блокировку по таймеру, чтобы
            // повторный клик не ушёл вторым дампом того же размера.
            window.setTimeout(() => setDownloading(false), 3000);
          }}
        >
          <Download className="mr-2 h-4 w-4" />
          {t('componentsDbDownloadDump')}
        </Button>
        {/*
          §3.17. Глагол `--set-password` жил в хелпере с самого начала задачи
          П6, а нажать было негде: пароль базы можно было только «сменить»
          удалив её вместе с данными. Действие тихое — креды меняются под
          работающим сайтом, — поэтому подтверждение паролем панели, как у
          удаления, и запись в журнал на сервере.
        */}
        <Button size="sm" variant="outline" onClick={() => setRotateOpen(true)}>
          <KeyRound className="mr-2 h-4 w-4" />
          {t('componentsDbRotatePassword')}
        </Button>
        {/*
          §3.18. Ночной снимок содержал `pg/<slug>.dump` с самого появления
          управляемых баз, а обратного пути из панели не было: восстановление
          жило ручной процедурой в runbook 07 и требовало SSH. Диалог тот же по
          устройству, что у гранулярного восстановления shared/: снимок →
          проверка → пароль.
        */}
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setRestoreOpen(true);
            setRestorePlan(null);
            setRestoreSnapshot('');
          }}
        >
          <History className="mr-2 h-4 w-4" />
          {t('componentsDbRestoreFromBackup')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setDeleteOpen(true)}>
          <Trash2 className="mr-2 h-4 w-4" />
          {t('commonDelete')}
        </Button>
      </div>

      <Dialog open={restoreOpen} onOpenChange={setRestoreOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('componentsDbRestoreTitle')}</DialogTitle>
            <DialogDescription>
              {t('componentsDbRestoreDesc1')}
              <code>{database.dbName}</code>
              {t('componentsDbRestoreDesc2')}
              <code>pg_restore --clean</code>
              {t('componentsDbRestoreDesc3')}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2">
            {snapshots.isPending && <Skeleton className="h-9 w-full" />}
            {snapshots.isError && (
              <p className="text-xs text-status-error">
                {ru.componentsDbSnapshotsLoadFailed(snapshots.error.message)}
              </p>
            )}
            {snapshots.data && (
              <div>
                <label className="text-xs text-muted-foreground" htmlFor="pg-restore-snapshot">
                  {t('componentsDbSnapshotLabel')}
                </label>
                {/*
                  Снимки СЛОЯ ПЛАТФОРМЫ отфильтрованы (BKP-F14): данных проектов
                  в них нет по определению, а предлагать их означало бы вести
                  владельца к отказу «в снимке нет дампа».
                */}
                <select
                  id="pg-restore-snapshot"
                  className="mt-1 w-full rounded border border-border bg-background px-2 py-1.5 text-sm"
                  value={restoreSnapshot}
                  onChange={(e) => {
                    setRestoreSnapshot(e.target.value);
                    setRestorePlan(null);
                  }}
                >
                  <option value="">{t('componentsDbSnapshotPlaceholder')}</option>
                  {snapshots.data
                    .filter((s) => s.instance !== 'platform')
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {new Date(s.time).toLocaleString('ru-RU')} · {s.shortId}
                        {s.predeploy ? t('componentsDbSnapshotPredeploy') : ''}
                      </option>
                    ))}
                </select>
              </div>
            )}

            <Button
              size="sm"
              variant="outline"
              disabled={!restoreSnapshot || dryRun.isPending}
              onClick={() => dryRun.mutate(restoreSnapshot)}
            >
              {dryRun.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('componentsDbCheckSnapshot')}
            </Button>

            {restorePlan && (
              <p
                className={cn(
                  'text-xs',
                  restorePlan.found ? 'text-muted-foreground' : 'text-status-error',
                )}
              >
                {restorePlan.found
                  ? ru.componentsDbDumpFound(restorePlan.dbName, formatBytes(restorePlan.bytes))
                  : ru.componentsDbDumpMissing(restorePlan.dbName)}
              </p>
            )}

            <Input
              type="password"
              autoComplete="current-password"
              placeholder={t('componentsDbPanelPasswordPlaceholder')}
              value={restorePassword}
              onChange={(e) => setRestorePassword(e.target.value)}
            />
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setRestoreOpen(false)}>
              {t('commonCancel')}
            </Button>
            {/*
              Кнопка ждёт УСПЕШНОЙ проверки: восстановление из снимка без дампа
              — это `--clean` впустую, то есть пустая база и нечем её наполнить.
            */}
            <Button
              variant="destructive"
              disabled={
                !restorePassword || !restorePlan?.found || restore.isPending || !restoreSnapshot
              }
              onClick={() => restore.mutate({ snapshotId: restoreSnapshot, pw: restorePassword })}
            >
              {restore.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('componentsDbRestoreSubmit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={rotateOpen} onOpenChange={setRotateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('componentsDbRotateTitle')}</DialogTitle>
            <DialogDescription>
              {t('componentsDbRotateDesc1')}
              <code>{database.dbUser}</code>
              {t('componentsDbRotateDesc2')}
              <code>DATABASE_URL</code>
              {t('componentsDbRotateDesc3')}
              <code>.env</code>
              {t('componentsDbRotateDesc4')}
            </DialogDescription>
          </DialogHeader>
          <div className="py-2">
            <Input
              type="password"
              autoComplete="current-password"
              placeholder={t('componentsDbPanelPasswordPlaceholder')}
              value={rotatePassword}
              onChange={(e) => setRotatePassword(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRotateOpen(false)}>
              {t('commonCancel')}
            </Button>
            <Button
              disabled={!rotatePassword || rotate.isPending}
              onClick={() => rotate.mutate(rotatePassword)}
            >
              {rotate.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('componentsDbRotatePassword')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('componentsDbDeleteTitle')}</DialogTitle>
            <DialogDescription>
              {t('componentsDbDeleteDesc1')}
              <code>{database.dbName}</code>
              {t('componentsDbDeleteDesc2')}
              <code>DATABASE_URL</code>
              {t('componentsDbDeleteDesc3')}
            </DialogDescription>
          </DialogHeader>
          <div className="py-2">
            <Input
              type="password"
              autoComplete="current-password"
              placeholder={t('componentsDbPanelPasswordPlaceholder')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>
              {t('commonCancel')}
            </Button>
            <Button
              variant="destructive"
              disabled={!password || remove.isPending}
              onClick={() => remove.mutate(password)}
            >
              {remove.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('commonDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
