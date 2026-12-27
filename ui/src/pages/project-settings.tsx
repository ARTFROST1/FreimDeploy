import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ExternalLink, AlertCircle, Loader2, Copy } from 'lucide-react';

import {
  fetchProject,
  updateProject,
  deleteProject,
  grantAccess,
  revokePortalKey,
  issueWebhookSecret,
  revokeWebhookSecret,
  fetchProjectDatabase,
  deleteProjectDatabase,
  databaseDumpUrl,
  fetchBranches,
} from '@/api/projects';
import {
  Button,
  Input,
  Label,
  Switch,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
  Separator,
  Skeleton,
  Alert,
  AlertTitle,
  AlertDescription,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@fd/uikit';
import { ConfirmDialog, confirmAction } from '@/components/confirm-dialog';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { SearchCombobox } from '@/components/search-combobox';
import { branchComboboxOptions } from '@/lib/combobox';
import {
  projectFormFields,
  shouldSeedProjectForm,
  isAutoDeployDirty,
} from '@/lib/project-settings-form';
import { projectDeletePlan, databaseDropWarning } from '@/lib/project-delete';
import { mutationErrorText } from '@/lib/mutation-error';
import { buildWebhookUrl } from '@/lib/webhook-url';
import { ru, t } from '@/i18n';

export default function ProjectSettingsPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const {
    data: project,
    isLoading,
    error: projectError,
  } = useQuery({
    queryKey: ['project', id],
    queryFn: () => fetchProject(id!),
    enabled: !!id,
  });

  /**
   * Список веток репозитория для комбобокса «Branch» (ROADMAP §3.28).
   *
   * Отдельный ключ, а не часть `['project', id]`: маршрут ходит в GitHub, и
   * привязывать его к ключу, который инвалидирует каждая мутация страницы,
   * значило бы дёргать чужой API на каждое «Сохранить». Отказ (приватный репо
   * без доступа, GitHub недоступен) ничего не блокирует — поле остаётся
   * ручным, ровно как в мастере.
   */
  const branchesQuery = useQuery({
    queryKey: ['branches', project?.repoUrl],
    queryFn: () => fetchBranches(project!.repoUrl),
    enabled: !!project?.repoUrl,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const [branch, setBranch] = useState('');
  const [buildCmd, setBuildCmd] = useState('');
  const [startCmd, setStartCmd] = useState('');
  const [outputDir, setOutputDir] = useState('');
  const [rootDir, setRootDir] = useState('');
  const [memMax, setMemMax] = useState('');
  const [cpuQuota, setCpuQuota] = useState('');
  const [showGrantForm, setShowGrantForm] = useState(false);
  const [grantEmail, setGrantEmail] = useState('');
  const [grantPat, setGrantPat] = useState('');
  const [grantedAccess, setGrantedAccess] = useState<{
    email: string;
    password: string;
    portalUrl: string;
  } | null>(null);
  const [autoDeploy, setAutoDeploy] = useState(false);
  const [autoDeployBranch, setAutoDeployBranch] = useState('');
  const [webhookSecretShown, setWebhookSecretShown] = useState<string | null>(null);

  /**
   * QA F-20: судьбу управляемой базы решают ЗДЕСЬ, в диалоге удаления, а не
   * лишним походом на страницу проекта. Тот же ключ, что у карточки «База
   * данных» (`ui/src/components/database-card.tsx`), — react-query отдаёт из
   * кэша, второго SSH-похода это не стоит: `health` не запрашиваем.
   */
  const { data: databaseData } = useQuery({
    queryKey: ['project-database', id, false],
    queryFn: () => fetchProjectDatabase(id!),
    enabled: !!id,
  });
  const managedDatabase = databaseData?.database ?? null;

  const [deleteTypedName, setDeleteTypedName] = useState('');
  const [dropDatabase, setDropDatabase] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [dumpRequested, setDumpRequested] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const deletePlan = projectDeletePlan({
    projectName: project?.name ?? '',
    typedName: deleteTypedName,
    dbName: managedDatabase?.dbName ?? null,
    dropDatabase,
    password: deletePassword,
    // `busy` не передаём: план считается ДО объявления мутации, а «запрос в
    // полёте» кнопка и так читает из `deleteMutation.isPending`.
  });

  /** Диалог закрылся — набранное имя, согласие и пароль не переживают его. */
  const closeDeleteDialog = (open: boolean): void => {
    setConfirmOpen(open);
    if (!open) {
      setDeleteTypedName('');
      setDropDatabase(false);
      setDeletePassword('');
      setDumpRequested(false);
    }
  };

  /**
   * QA F-1. Раньше этот эффект пересевал ВСЕ поля на каждый новый объект
   * `project`, а `['project', id]` инвалидирует почти каждая мутация страницы
   * (секрет вебхука, доступ клиента, лимиты) — рефетч молча возвращал форму к
   * тому, что лежит в базе, и несохранённое исчезало. Живой случай: тумблер
   * «Автодеплой по git push» откатывался в OFF после «Сгенерировать секрет»,
   * `auto_deploy` оставался `0`, а вебхук GitHub отвечал неотличимым `401` —
   * и владелец шёл чинить секрет вместо тумблера.
   *
   * Теперь засев ровно один раз на проект (`shouldSeedProjectForm`): дальше
   * форма принадлежит пользователю до «Сохранить» или до ухода со страницы.
   * Правило одно на все девять полей — рассуждать проще, чем про
   * per-field dirty-флаги, и оно не зависит от того, какая мутация дёрнула
   * инвалидацию.
   */
  const seededProjectIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!project) return;
    if (!shouldSeedProjectForm(seededProjectIdRef.current, project.id)) return;
    seededProjectIdRef.current = project.id;

    const fields = projectFormFields(project);
    setBranch(fields.branch);
    setBuildCmd(fields.buildCmd);
    setStartCmd(fields.startCmd);
    setOutputDir(fields.outputDir);
    setRootDir(fields.rootDir);
    setMemMax(fields.memMax);
    setCpuQuota(fields.cpuQuota);
    setAutoDeploy(fields.autoDeploy);
    setAutoDeployBranch(fields.autoDeployBranch);
  }, [project]);

  const updateMutation = useMutation({
    mutationFn: (data: Parameters<typeof updateProject>[1]) => updateProject(id!, data),
    onSuccess: () => {
      toast.success(t('projectsSettingsSaved'));
      queryClient.invalidateQueries({ queryKey: ['project', id] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: (err) =>
      toast.error(t('projectsSettingsSaveFailed'), {
        description: mutationErrorText(err, t('projectsSettingsServerRefused')),
      }),
  });

  /**
   * Удаление проекта — одна или две ступени (QA F-20).
   *
   * Сервер отказывает удалять проект с управляемой базой (409
   * `DATABASE_EXISTS`), и это правильно: каскад по FK снёс бы строку, а
   * `fdb_<slug>` осталась бы на сервере вне панели и вне бэкапа. Но владелец,
   * который удаляет проект, почти никогда не хочет сохранить его базу —
   * поэтому согласие на снос базы спрашивается прямо в диалоге, отдельной
   * галкой, и панель выполняет ДВА существующих запроса по очереди: сначала
   * `DELETE /:id/database` (он и требует пароль — снос данных, которые не
   * пересоберёт ни один деплой), потом `DELETE /:id`.
   *
   * Порядок именно такой: если второй запрос упадёт, останется проект без
   * базы — состояние неприятное, но видимое и поправимое. Обратный порядок
   * оставил бы осиротевшую базу, которую панель уже не покажет.
   */
  const deleteMutation = useMutation({
    mutationFn: async (): Promise<void> => {
      if (deletePlan.steps.includes('database')) {
        try {
          await deleteProjectDatabase(id!, deletePassword);
        } catch (err) {
          // Ступень в ошибке: «Не удалось удалить проект» на неверный пароль
          // от базы отправило бы владельца чинить не то.
          throw Object.assign(err as Error, { step: 'database' as const });
        }
      }
      await deleteProject(id!);
    },
    onSuccess: () => {
      toast.success(
        deletePlan.steps.includes('database')
          ? t('projectsSettingsDeletedWithDb')
          : t('projectsSettingsDeleted'),
      );
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      navigate('/');
    },
    // QA F-19: отказ несёт точный текст («сначала удалите базу», конфликт
    // адресов, занятый порт) — выбросить его значит превратить защиту сервера
    // в «панель сломалась».
    onError: (err: Error & { step?: 'database' }) =>
      toast.error(
        err.step === 'database'
          ? t('projectsSettingsDeleteDbFailed')
          : t('projectsSettingsDeleteFailed'),
        {
          description: mutationErrorText(err, t('projectsSettingsServerRefusedSilently')),
        },
      ),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['project-database', id] });
    },
  });

  const grantAccessMutation = useMutation({
    mutationFn: (data: { email: string; githubPat: string }) => grantAccess(id!, data),
    onSuccess: (data) => {
      setGrantedAccess(data);
      setShowGrantForm(false);
      setGrantEmail('');
      setGrantPat('');
      queryClient.invalidateQueries({ queryKey: ['project', id] });
    },
    onError: (err: Error & { code?: string }) => {
      if (err.code === 'CMS_NOT_ENABLED') {
        toast.error(t('projectsSettingsCmsNotEnabled'));
      } else if (err.code === 'CONFLICT') {
        toast.error(t('projectsSettingsClientExists'));
      } else {
        toast.error(mutationErrorText(err, t('projectsSettingsGrantFailed')));
      }
    },
  });

  const revokePortalKeyMutation = useMutation({
    mutationFn: () => revokePortalKey(id!),
    onSuccess: (data) => {
      setGrantedAccess(null);
      queryClient.invalidateQueries({ queryKey: ['project', id] });
      if (data.warning) toast.warning(data.warning);
      else toast.success(t('projectsSettingsPortalRevoked'));
    },
    onError: (err) =>
      toast.error(t('projectsSettingsPortalRevokeFailed'), {
        description: mutationErrorText(err, t('projectsSettingsServerRefused')),
      }),
  });

  const saveAutoDeployMutation = useMutation({
    mutationFn: () =>
      updateProject(id!, { autoDeploy, autoDeployBranch: autoDeployBranch.trim() || null }),
    onSuccess: () => {
      toast.success(t('projectsSettingsSaved'));
      queryClient.invalidateQueries({ queryKey: ['project', id] });
    },
    onError: (err) =>
      toast.error(t('projectsSettingsSaveFailed'), {
        description: mutationErrorText(err, t('projectsSettingsServerRefused')),
      }),
  });

  const issueWebhookSecretMutation = useMutation({
    mutationFn: () => issueWebhookSecret(id!),
    onSuccess: (data) => {
      setWebhookSecretShown(data.secret);
      queryClient.invalidateQueries({ queryKey: ['project', id] });
    },
    onError: (err) =>
      toast.error(t('projectsSettingsSecretIssueFailed'), {
        description: mutationErrorText(err, t('projectsSettingsServerRefused')),
      }),
  });

  const revokeWebhookSecretMutation = useMutation({
    mutationFn: () => revokeWebhookSecret(id!),
    onSuccess: () => {
      setWebhookSecretShown(null);
      queryClient.invalidateQueries({ queryKey: ['project', id] });
      toast.success(t('projectsSettingsSecretRevoked'));
    },
    onError: (err) =>
      toast.error(t('projectsSettingsSecretRevokeFailed'), {
        description: mutationErrorText(err, t('projectsSettingsServerRefused')),
      }),
  });

  /**
   * Ротация секрета вебхука — вопрос перед действием (§3.6).
   *
   * Кнопка одна, а действий за ней два. ПЕРВАЯ выдача ничего не ломает:
   * вебхука на стороне GitHub ещё нет, спрашивать не о чем. ПОВТОРНАЯ —
   * ломает уже настроенный: старый секрет перестаёт подходить в тот же миг,
   * и каждый следующий push получает `401`, неотличимый от «неверная
   * подпись». Владелец узнаёт об этом не по ошибке, а по тишине — деплои
   * просто перестают происходить.
   *
   * Поэтому подтверждение спрашивается ровно там, где есть что ломать, и
   * текст называет ЦЕНУ («придётся заменить секрет в настройках репозитория»),
   * а не переспрашивает «вы уверены».
   *
   * Отзыв спрашивается ВСЕГДА: он не заменяет секрет, а убирает его, и
   * старое значение после этого не восстановить ничем.
   */
  const rotateWebhookSecret = async (): Promise<void> => {
    if (project?.hasWebhookSecret) {
      const confirmed = await confirmAction({
        title: t('projectsSettingsRotateTitle'),
        description: t('projectsSettingsRotateDescription'),
        confirmText: t('projectsSettingsRotateConfirm'),
      });
      if (!confirmed) return;
    }
    issueWebhookSecretMutation.mutate();
  };

  const revokeWebhookSecretWithConfirm = async (): Promise<void> => {
    const confirmed = await confirmAction({
      title: t('projectsSettingsRevokeTitle'),
      description: t('projectsSettingsRevokeDescription'),
      confirmText: t('projectsSettingsRevokeConfirm'),
    });
    if (!confirmed) return;
    revokeWebhookSecretMutation.mutate();
  };

  const handleSave = () => {
    updateMutation.mutate({
      branch,
      buildCmd,
      startCmd,
      outputDir,
      rootDir: rootDir || null,
    });
  };

  // Чистый хелпер, а не шаблон по месту (§3.6): панель тут ПУБЛИКУЕТ свой
  // контракт наружу — этот адрес владелец вставляет в настройки репозитория,
  // и ошибка в нём не даёт ни одной внятной жалобы (GitHub доставит POST,
  // панель ответит 404, обе стороны выглядят исправными).
  const webhookUrl = buildWebhookUrl(window.location.origin, project?.id);

  // Форма больше не откатывается сама (QA F-1) — значит владельцу нужно
  // видеть, что на экране намерение, а не то, чем руководствуется вебхук.
  const autoDeployDirty = isAutoDeployDirty(project, { autoDeploy, autoDeployBranch });

  const showLimits = project?.kind === 'node' && project?.server?.profile !== 'guest';
  const saveLimits = () => {
    updateMutation.mutate({
      memMax: memMax.trim() || null,
      cpuQuota: cpuQuota.trim() || null,
    });
  };

  if (isLoading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-[360px] w-full rounded-xl" />
        <Skeleton className="h-[140px] w-full rounded-xl" />
      </div>
    );
  }

  if (projectError) {
    return (
      <div className="space-y-6">
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{t('projectsSettingsLoadError')}</AlertTitle>
          <AlertDescription>{projectError.message}</AlertDescription>
        </Alert>
      </div>
    );
  }

  if (!project) return null;

  return (
    <div className="space-y-6">
      {/* Build configuration */}
      <Card>
        <CardHeader>
          <CardTitle>{t('projectsBuildConfigTitle')}</CardTitle>
          <CardDescription>{t('projectsSettingsBuildConfigDescription')}</CardDescription>
        </CardHeader>

        <CardContent className="grid gap-4 sm:grid-cols-2">
          {/* Editable fields */}
          {/* ROADMAP §3.28: ветка проекта была голым текстовым полем —
              опечатка в ней ловилась только упавшим деплоем. Список тот же,
              что у мастера (`GET /api/projects/branches`), ручной ввод
              сохранён: ветку могут ещё не создать. */}
          <div className="space-y-2">
            <Label htmlFor="branch">{t('projectsFieldBranch')}</Label>
            <SearchCombobox
              id="branch"
              value={branch}
              onChange={setBranch}
              options={branchComboboxOptions(
                branchesQuery.data?.branches ?? [],
                branchesQuery.data?.defaultBranch,
              )}
              loading={branchesQuery.isLoading}
              placeholder="main"
              searchPlaceholder={t('projectsSettingsBranchSearch')}
              emptyText={t('projectsSettingsBranchEmpty')}
              unavailableNote={
                branchesQuery.error ? t('projectsSettingsBranchUnavailable') : undefined
              }
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="buildCmd">{t('projectsFieldBuildCommand')}</Label>
            <Input
              id="buildCmd"
              value={buildCmd}
              onChange={(e) => setBuildCmd(e.target.value)}
              placeholder="npm run build"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="startCmd">{t('projectsFieldStartCommand')}</Label>
            <Input
              id="startCmd"
              value={startCmd}
              onChange={(e) => setStartCmd(e.target.value)}
              placeholder="npm start"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="outputDir">{t('projectsFieldOutputDir')}</Label>
            <Input
              id="outputDir"
              value={outputDir}
              onChange={(e) => setOutputDir(e.target.value)}
              placeholder="dist"
            />
          </div>

          <div className="space-y-2">
            {/* Регистр как у соседей и как на `service-detail.tsx` — то же
                поле, две страницы: «Build command», «Output directory»,
                «Root directory». */}
            <Label htmlFor="rootDir">{t('projectsFieldRootDir')}</Label>
            <Input
              id="rootDir"
              value={rootDir}
              onChange={(e) => setRootDir(e.target.value)}
              placeholder={t('projectsFieldRootDirPlaceholder')}
            />
            <p className="text-xs text-muted-foreground">
              {t('projectsSettingsRootDirHintPrefix')}{' '}
              <code className="text-foreground">apps/frontend</code>
              {t('projectsSettingsRootDirHintSuffix')}
            </p>
          </div>

          {/* Read-only fields */}
          <div className="space-y-2">
            <Label htmlFor="port">{t('projectsFieldPort')}</Label>
            <Input
              id="port"
              value={
                project.port ??
                (project.server?.profile === 'guest'
                  ? t('projectsSettingsPortGuest')
                  : t('projectsSettingsPortStatic'))
              }
              disabled
            />
          </div>

          <div className="space-y-2">
            <Label>{t('projectsFieldFramework')}</Label>
            <p className="text-sm text-muted-foreground pt-2">{project.framework ?? '—'}</p>
          </div>

          <div className="space-y-2">
            <Label>{t('projectsFieldRepository')}</Label>
            <a
              href={project.repoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 text-sm text-primary hover:underline pt-2"
            >
              {project.repoUrl}
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </CardContent>

        <CardFooter>
          <Button onClick={handleSave} disabled={updateMutation.isPending}>
            {updateMutation.isPending ? t('projectsSaving') : t('commonSave')}
          </Button>
        </CardFooter>
      </Card>

      {/* Resource limits — node projects on owner servers (systemd cgroups) */}
      {showLimits && (
        <Card>
          <CardHeader>
            <CardTitle>{t('projectsResourceLimitsTitle')}</CardTitle>
            <CardDescription>{t('projectsSettingsLimitsDescription')}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="memMax">{t('projectsFieldMemMax')}</Label>
              <Input
                id="memMax"
                value={memMax}
                onChange={(e) => setMemMax(e.target.value.trim())}
                placeholder="512M"
              />
              {/* `512M`/`2G` — образцы значения, не подписи: остаются здесь. */}
              <p className="text-xs text-muted-foreground">
                {t('projectsSettingsMemHintPrefix')} <code className="text-foreground">512M</code>{' '}
                {t('projectsSettingsMemHintMiddle')} <code className="text-foreground">2G</code>.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="cpuQuota">{t('projectsFieldCpuQuota')}</Label>
              <Input
                id="cpuQuota"
                value={cpuQuota}
                onChange={(e) => setCpuQuota(e.target.value.trim())}
                placeholder="50%"
              />
              <p className="text-xs text-muted-foreground">
                {t('projectsSettingsCpuHintPrefix')} <code className="text-foreground">50%</code>{' '}
                {t('projectsSettingsCpuHintHalf')} <code className="text-foreground">200%</code>{' '}
                {t('projectsSettingsCpuHintTwo')}
              </p>
            </div>
          </CardContent>
          <CardFooter>
            <Button onClick={saveLimits} disabled={updateMutation.isPending}>
              {updateMutation.isPending ? t('projectsSaving') : t('projectsSaveLimits')}
            </Button>
          </CardFooter>
        </Card>
      )}

      {/* Auto-deploy — git-push webhook (task П1) */}
      <Card>
        <CardHeader>
          <CardTitle>{t('projectsAutoDeployLabel')}</CardTitle>
          {/* Описание — про СОХРАНЁННОЕ состояние (`project.autoDeploy`), не
              про положение тумблера: иначе карточка рапортует «Включён», пока
              в базе `auto_deploy = 0` и вебхук отвечает 401 (QA F-1). */}
          <CardDescription>
            {project.autoDeploy
              ? t('projectsSettingsAutoDeployOn')
              : t('projectsSettingsAutoDeployOff')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center gap-3">
            <Switch
              id="autoDeploy"
              checked={autoDeploy}
              onCheckedChange={setAutoDeploy}
              aria-label={t('projectsAutoDeployLabel')}
            />
            <Label htmlFor="autoDeploy">{t('projectsAutoDeployLabel')}</Label>
          </div>

          <div className="space-y-2">
            <Label htmlFor="autoDeployBranch">{t('projectsSettingsAutoDeployBranch')}</Label>
            <Input
              id="autoDeployBranch"
              value={autoDeployBranch}
              onChange={(e) => setAutoDeployBranch(e.target.value)}
              placeholder={project.branch}
              disabled={!autoDeploy}
            />
            <p className="text-xs text-muted-foreground">
              {t('projectsSettingsAutoDeployBranchHintPrefix')}
              <code className="text-foreground">{project.branch}</code>
              {t('projectsSettingsAutoDeployBranchHintSuffix')}
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="webhookUrl">{t('projectsSettingsWebhookUrl')}</Label>
            <div className="flex gap-2">
              <Input id="webhookUrl" value={webhookUrl} readOnly className="font-mono text-xs" />
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="shrink-0"
                aria-label={t('projectsSettingsCopyWebhookUrl')}
                onClick={() => void copyWithToast(webhookUrl)}
              >
                <Copy className="h-4 w-4" />
              </Button>
            </div>
          </div>

          {webhookSecretShown && (
            <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm">
              <p className="font-medium">{t('projectsSettingsSecretShownOnce')}</p>
              <div className="mt-2 flex items-start gap-2">
                <code className="flex-1 overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">
                  {webhookSecretShown}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="shrink-0"
                  aria-label={t('projectsSettingsCopyWebhookSecret')}
                  onClick={() => void copyWithToast(webhookSecretShown)}
                >
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          <div className="rounded-md border p-3 text-xs text-muted-foreground">
            {/*
              Секрет и ручной вебхук — ЗАПАСНОЙ путь, а не обязательный шаг.
              С установленным GitHub App один вебхук приложения покрывает все
              репозитории установки, и per-project секрет не нужен вовсе
              (проверено на живой панели). Без этой строки владелец снова
              решит, что без «Сгенерировать секрет» автодеплой не работает, и
              пойдёт заводить вебхук вручную там, где он уже есть.
            */}
            <p className="mb-2 font-medium text-foreground">
              {t('projectsSettingsManualWebhookNote')}
            </p>
            <p>{t('projectsSettingsManualWebhookStep1')}</p>
            <p>{t('projectsSettingsManualWebhookStep2')}</p>
            <p>{t('projectsSettingsManualWebhookStep3')}</p>
          </div>

          {autoDeployDirty && (
            <p className="text-xs font-medium text-status-warning">
              {t('projectsSettingsAutoDeployDirty')}
            </p>
          )}
        </CardContent>
        <CardFooter className="gap-2">
          <Button
            onClick={() => saveAutoDeployMutation.mutate()}
            disabled={saveAutoDeployMutation.isPending}
          >
            {saveAutoDeployMutation.isPending ? t('projectsSaving') : t('commonSave')}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void rotateWebhookSecret()}
            disabled={issueWebhookSecretMutation.isPending}
          >
            {project.hasWebhookSecret
              ? t('projectsSettingsRotateSecret')
              : t('projectsSettingsIssueSecret')}
          </Button>
          {project.hasWebhookSecret && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void revokeWebhookSecretWithConfirm()}
              disabled={revokeWebhookSecretMutation.isPending}
            >
              {t('projectsSettingsRevokeSecret')}
            </Button>
          )}
        </CardFooter>
      </Card>

      {/* Client-portal access — CMS-side client account + redeploy API key */}
      <Card>
        <CardHeader>
          <CardTitle>{t('projectsSettingsPortalTitle')}</CardTitle>
          <CardDescription>
            {project.hasPortalAccess
              ? t('projectsSettingsPortalGranted')
              : t('projectsSettingsPortalNotGranted')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {grantedAccess && (
            <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm">
              <p className="font-medium">{t('projectsSettingsPasswordShownOnce')}</p>
              <dl className="mt-2 space-y-1.5">
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('projectsSettingsPortalLogin')}
                  </dt>
                  <dd className="break-all font-mono text-xs">{grantedAccess.email}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('projectsSettingsPortalPassword')}
                  </dt>
                  <dd className="mt-0.5 flex items-start gap-2">
                    <code className="flex-1 overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">
                      {grantedAccess.password}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="shrink-0"
                      aria-label={t('projectsSettingsCopyClientPassword')}
                      onClick={() => void copyWithToast(grantedAccess.password)}
                    >
                      <Copy className="h-4 w-4" />
                    </Button>
                  </dd>
                </div>
              </dl>
              <a
                href={grantedAccess.portalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-primary hover:underline"
              >
                {grantedAccess.portalUrl}
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          )}

          {project.hasPortalAccess && (
            <p className="text-xs text-muted-foreground">{t('projectsSettingsChangeClientHint')}</p>
          )}

          {!project.hasPortalAccess && showGrantForm && (
            <form
              className="space-y-3 rounded-md border p-3"
              onSubmit={(e) => {
                e.preventDefault();
                grantAccessMutation.mutate({ email: grantEmail, githubPat: grantPat });
              }}
            >
              <div className="space-y-2">
                <Label htmlFor="grantEmail">{t('projectsSettingsClientEmail')}</Label>
                <Input
                  id="grantEmail"
                  type="email"
                  value={grantEmail}
                  onChange={(e) => setGrantEmail(e.target.value)}
                  placeholder="client@example.com"
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="grantPat">{t('projectsSettingsClientPat')}</Label>
                <Input
                  id="grantPat"
                  type="password"
                  value={grantPat}
                  onChange={(e) => setGrantPat(e.target.value)}
                  placeholder="github_pat_…"
                  required
                />
                {/* `Contents: Read and write` — имя права в интерфейсе GitHub,
                    то есть значение: остаётся здесь, а не в словаре. */}
                <p className="text-xs text-muted-foreground">
                  {t('projectsSettingsPatHintPrefix')}{' '}
                  <a
                    href="https://github.com/settings/personal-access-tokens/new"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    {t('projectsSettingsPatLink')}
                  </a>{' '}
                  {t('projectsSettingsPatHintMiddle')}{' '}
                  <code className="text-foreground">Contents: Read and write</code>
                  {t('projectsSettingsPatHintSuffix')}
                </p>
              </div>
              <div className="flex gap-2 pt-1">
                <Button type="submit" disabled={grantAccessMutation.isPending}>
                  {grantAccessMutation.isPending && (
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  )}
                  {t('projectsSettingsGrantSubmit')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowGrantForm(false)}
                  disabled={grantAccessMutation.isPending}
                >
                  {t('commonCancel')}
                </Button>
              </div>
            </form>
          )}
        </CardContent>
        <CardFooter className="gap-2">
          {!project.hasPortalAccess && !showGrantForm && (
            <Button onClick={() => setShowGrantForm(true)}>{t('projectsSettingsGrantOpen')}</Button>
          )}
          {project.hasPortalAccess && (
            <Button
              variant="outline"
              onClick={() => revokePortalKeyMutation.mutate()}
              disabled={revokePortalKeyMutation.isPending}
            >
              {t('projectsSettingsRevokePortal')}
            </Button>
          )}
        </CardFooter>
      </Card>

      <Separator />

      {/* Опасная зона — та же идиома, что на `service-detail.tsx`; классы
          обязаны совпадать. `--destructive-text`, а не `--destructive`:
          последний в тёмной теме тёмно-бордовая заливка (#7f1d1d), и рамка на
          30% от неё почти неотличима от обычного `--border`. */}
      <Card className="border-destructive-text/30">
        <CardHeader>
          <CardTitle className="text-destructive-text">{t('projectsDangerZone')}</CardTitle>
          <CardDescription>
            {t('projectsSettingsDangerDescription')}
            {managedDatabase && t('projectsSettingsDangerDatabaseNote')}
          </CardDescription>
        </CardHeader>

        <CardContent>
          <Button variant="destructive" onClick={() => setConfirmOpen(true)}>
            {t('projectsSettingsDeleteButton')}
          </Button>
        </CardContent>
      </Card>

      {/*
        Два диалога, а не один с ветвлением (QA F-20).

        Без базы удаление проекта — обычное необратимое действие, и его
        спрашивает общий <ConfirmDialog> панели (инвариант 11 карты
        docs/map/ui.md): набрать имя и подтвердить.

        С базой решений становится три — имя проекта, ОТДЕЛЬНОЕ согласие на
        снос `fdb_<slug>` и пароль-re-auth на него, — плюс предложение забрать
        дамп до сноса. Общий диалог такого не умеет и не должен: он живёт в
        `ui/src/components/confirm-dialog.tsx` и обслуживает всю панель.
        Прецедент ровно такой же — диалог удаления базы в
        `ui/src/components/database-card.tsx` (там тоже пароль).
      */}
      {managedDatabase ? (
        <Dialog open={confirmOpen} onOpenChange={closeDeleteDialog}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('projectsSettingsDeleteTitle')}</DialogTitle>
              <DialogDescription>{t('projectsSettingsDeleteDescription')}</DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-2">
              <div className="rounded-md border border-destructive-text/40 bg-destructive-text/5 p-3 text-sm">
                {/* Имя базы `fdb_<slug>` — значение с диска клиента: в разметке. */}
                <p className="font-medium text-destructive-text">
                  {t('projectsSettingsDeleteDbPrefix')} <code>{managedDatabase.dbName}</code>
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {databaseDropWarning(managedDatabase.dbName)}
                </p>

                <div className="mt-3 flex items-start gap-3">
                  <Switch
                    id="dropDatabase"
                    checked={dropDatabase}
                    onCheckedChange={setDropDatabase}
                    aria-label={t('projectsSettingsDeleteDbSwitchAria')}
                  />
                  <Label htmlFor="dropDatabase" className="text-sm leading-snug">
                    {t('projectsSettingsDeleteDbSwitchPrefix')}{' '}
                    <code>{managedDatabase.dbName}</code>{' '}
                    {t('projectsSettingsDeleteDbSwitchSuffix')}
                  </Label>
                </div>

                {/* Дамп предлагается ДО сноса и тем же роутом, что кнопка на
                    карточке базы: навигация в новую вкладку (ответ приходит с
                    Content-Disposition, а ошибка — своей вкладкой, из которой
                    не выкидывает со страницы). */}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="mt-3"
                  onClick={() => {
                    setDumpRequested(true);
                    const link = document.createElement('a');
                    link.href = databaseDumpUrl(id!);
                    link.target = '_blank';
                    link.rel = 'noopener';
                    document.body.appendChild(link);
                    link.click();
                    link.remove();
                  }}
                >
                  {t('projectsSettingsDownloadDump')}
                </Button>
                {dumpRequested && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t('projectsSettingsDumpRequested')}
                  </p>
                )}

                {/* QA F-32: причина живёт в ОДНОМ месте — здесь, вплотную к
                    тумблеру, который её снимает. Дубль под полем имени убран:
                    он говорил то же самое, только длиннее и дальше от
                    действия. */}
                {deletePlan.willBeRefused && (
                  <p className="mt-3 text-xs text-status-warning">
                    {t('projectsSettingsDropRefused')}
                  </p>
                )}
              </div>

              {deletePlan.needsPassword && (
                <div className="space-y-1.5">
                  <Label htmlFor="deletePassword">{t('projectsSettingsDeletePassword')}</Label>
                  <Input
                    id="deletePassword"
                    type="password"
                    autoComplete="current-password"
                    placeholder={t('projectsSettingsDeletePasswordPlaceholder')}
                    value={deletePassword}
                    onChange={(e) => setDeletePassword(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('projectsSettingsDeletePasswordHint')}
                  </p>
                </div>
              )}

              {/* QA F-23: имя показано ПОСТОЯННО, а не только в placeholder'е.
                  Placeholder гаснет с первым символом, а рядом трижды написано
                  похожее имя базы `fdb_<slug>` — списывали именно его, и кнопка
                  молча оставалась серой. */}
              <div className="space-y-1.5">
                <Label htmlFor="deleteTypedName">
                  {t('projectsSettingsTypeNamePrefix')}{' '}
                  <code className="font-mono">{project.name}</code>
                  {t('projectsSettingsTypeNameSuffix')}
                </Label>
                <Input
                  id="deleteTypedName"
                  value={deleteTypedName}
                  onChange={(e) => setDeleteTypedName(e.target.value)}
                  placeholder={project.name}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                />
                {deletePlan.blockedReason && (
                  <p className="text-xs text-status-warning">{deletePlan.blockedReason}</p>
                )}
              </div>
            </div>

            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => closeDeleteDialog(false)}
                disabled={deleteMutation.isPending}
              >
                {t('commonCancel')}
              </Button>
              <Button
                variant="destructive"
                disabled={!deletePlan.canConfirm || deleteMutation.isPending}
                onClick={() => deleteMutation.mutate()}
              >
                {deleteMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {deletePlan.confirmLabel}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : (
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={closeDeleteDialog}
          title={t('projectsSettingsDeleteTitle')}
          description={ru.projectsSettingsDeleteConfirmDescription(project.name)}
          confirmText={project.name}
          onConfirm={() => deleteMutation.mutate()}
          loading={deleteMutation.isPending}
        />
      )}
    </div>
  );
}
