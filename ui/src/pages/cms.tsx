import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { mutationErrorText } from '@/lib/mutation-error';
import { Link } from 'react-router';
import { PanelsTopLeft, Loader2, ExternalLink, RefreshCw, Users, Copy } from 'lucide-react';
import { toast } from 'sonner';

import {
  getCmsStatus,
  enableCms,
  disableCms,
  getCmsClients,
  resetClientPassword,
  deleteCmsClient,
  restartCms,
  type CmsStatus,
  type CmsClient,
} from '@/api/cms';
import { fetchProjects, grantAccess } from '@/api/projects';
import {
  Button,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Badge,
  Skeleton,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@fd/uikit';
import { confirmAction } from '@/components/confirm-dialog';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { ru, t } from '@/i18n';

// Локальный вокабуляр (active/down — жив ли процесс портала) не совпадает со
// глобальным status-enum @/components/status-badge («active» там значит
// «готово/успех» проекта) — переиспользуем формулу, не сам компонент, и
// называем иначе, чтобы не затенять глобальный (см. project-domain.tsx).
function CmsStatusBadge({ active }: { active: boolean }) {
  return (
    <Badge
      variant="outline"
      className={`border-0 font-normal ${
        active
          ? 'bg-status-success/12 text-status-success'
          : 'bg-status-warning/12 text-status-warning'
      }`}
    >
      {active ? t('platformCmsStatusActive') : t('platformCmsStatusDown')}
    </Badge>
  );
}

function notifyResult(status: CmsStatus) {
  if (status.caddyWarning) toast.warning(status.caddyWarning);
}

/**
 * sqlite's `datetime('now')` yields `'YYYY-MM-DD HH:MM:SS'` (UTC, no timezone
 * marker) — parsing that directly with `new Date(...)` is unreliable across
 * browsers (some read it as local time, some reject it outright). Normalize
 * to an ISO-UTC string first; if the result still doesn't parse, fall back to
 * the raw date portion instead of showing "Invalid Date".
 */
function formatClientDate(createdAt: string): string {
  const isoLike = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(createdAt)
    ? `${createdAt.replace(' ', 'T')}${createdAt.endsWith('Z') ? '' : 'Z'}`
    : createdAt;
  const date = new Date(isoLike);
  if (Number.isNaN(date.getTime())) return createdAt.split(/[ T]/)[0] ?? createdAt;
  return date.toLocaleDateString('ru-RU');
}

function DisabledState({ status }: { status: CmsStatus }) {
  const queryClient = useQueryClient();

  const enableMutation = useMutation({
    mutationFn: enableCms,
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['cms-status'] });
      toast.success(t('platformCmsEnabled'));
      notifyResult(result);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformCmsEnableFailed'))),
  });

  const canEnable = status.platformDomainSet;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2.5">
          <PanelsTopLeft className="h-[18px] w-[18px] text-muted-foreground" />
          <CardTitle className="text-base">{t('platformCmsPortalTitle')}</CardTitle>
        </div>
        <CardDescription>
          {t('platformCmsAboutBefore')} <code>cms.&lt;домен&gt;</code> {t('platformCmsAboutAfter')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-3">
          <Button
            onClick={() => enableMutation.mutate()}
            disabled={!canEnable || enableMutation.isPending}
          >
            {enableMutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            {t('platformCmsEnable')}
          </Button>
          {!canEnable && (
            <p className="text-xs text-muted-foreground">
              {t('platformCmsNeedDomain')}{' '}
              <Link to="/settings" className="underline underline-offset-4">
                {t('platformCmsSettingsLink')}
              </Link>
              .
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function EnabledState({ status }: { status: CmsStatus }) {
  const queryClient = useQueryClient();

  // Shared query key with ClientsSection below — React Query dedupes the
  // fetch, so this only reads the cache for the count, it doesn't refetch.
  // Gated on `active`, not `enabled`: `disableCms` keeps the unit file (so
  // `enabled` stays true) but stops the process, so its admin API isn't
  // listening — firing this against a down portal just raised a raw 500.
  const { data: clients } = useQuery({
    queryKey: ['cms-clients'],
    queryFn: getCmsClients,
    enabled: status.active,
  });

  const enableMutation = useMutation({
    mutationFn: enableCms,
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['cms-status'] });
      toast.success(t('platformCmsEnabled'));
      notifyResult(result);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformCmsEnableFailed'))),
  });

  const disableMutation = useMutation({
    mutationFn: disableCms,
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['cms-status'] });
      toast.success(t('platformCmsDisabled'));
      notifyResult(result);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformCmsDisableFailed'))),
  });

  /**
   * ROADMAP §3.24c: собственное состояние диалога здесь ничего не держало,
   * кроме «открыт/закрыт», и требовало гасить его в `onSuccess` мутации.
   * Выключение обратимо (кнопка «Включить CMS» стоит на том же месте) —
   * набора текста не требуем, AUDIT T3.6.
   */
  const askDisable = async () => {
    const confirmed = await confirmAction({
      title: t('platformCmsDisableConfirmTitle'),
      description: t('platformCmsDisableConfirmText'),
      confirmText: t('platformCmsDisableConfirmButton'),
    });
    if (!confirmed) return;
    disableMutation.mutate();
  };

  const restartMutation = useMutation({
    mutationFn: restartCms,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['cms-status'] });
      toast.success(t('platformCmsRestarted'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformCmsRestartFailed'))),
  });

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <PanelsTopLeft className="h-[18px] w-[18px] text-muted-foreground" />
            <CardTitle className="text-base">{t('platformCmsPortalTitle')}</CardTitle>
          </div>
          <div className="flex items-center gap-3">
            {clients && (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Users className="h-3.5 w-3.5" />
                {ru.platformCmsClientCount(clients.length)}
              </span>
            )}
            <CmsStatusBadge active={status.active} />
          </div>
        </div>
        <CardDescription>
          {status.url ? (
            <a
              href={status.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 underline underline-offset-4"
            >
              {status.url}
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          ) : (
            t('platformCmsNoDomain')
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex items-center gap-3">
        {status.active ? (
          <>
            <Button
              variant="outline"
              onClick={() => restartMutation.mutate()}
              disabled={restartMutation.isPending}
            >
              {restartMutation.isPending ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-4 w-4" />
              )}
              {t('platformCmsRestart')}
            </Button>
            <Button
              variant="outline"
              className="text-destructive-text hover:text-destructive-text"
              onClick={() => void askDisable()}
              disabled={disableMutation.isPending}
            >
              {disableMutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              {t('platformCmsDisable')}
            </Button>
          </>
        ) : (
          // The unit file survives a soft-disable (`enabled` stays true), so
          // without this the page had no way back in short of the CLI — the
          // confirm-dialog copy below promised "включить обратно можно в
          // любой момент" but nothing on screen delivered it.
          <Button onClick={() => enableMutation.mutate()} disabled={enableMutation.isPending}>
            {enableMutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            {t('platformCmsEnable')}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Grant a client access straight from the CMS tab — pick a project that has no
 * client yet, enter email + PAT, get the one-time password. Mirrors the flow on
 * the project settings card but starts from the project picker instead of a
 * single known project. Only projects without a client appear (`!hasPortalAccess`)
 * — one client per project, enforced server-side by the CLIENT_EXISTS guard too.
 */
function GrantAccessSection() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [email, setEmail] = useState('');
  const [pat, setPat] = useState('');
  const [granted, setGranted] = useState<{
    email: string;
    password: string;
    portalUrl: string;
  } | null>(null);

  const { data: projects } = useQuery({ queryKey: ['projects'], queryFn: fetchProjects });
  const available = (projects ?? []).filter((p) => !p.hasPortalAccess);

  const grantMutation = useMutation({
    mutationFn: () => grantAccess(projectId, { email, githubPat: pat }),
    onSuccess: (data) => {
      setGranted(data);
      setOpen(false);
      setProjectId('');
      setEmail('');
      setPat('');
      queryClient.invalidateQueries({ queryKey: ['cms-clients'] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: (err: Error & { code?: string }) => {
      if (err.code === 'CLIENT_EXISTS') toast.error(t('platformCmsGrantClientExists'));
      else if (err.code === 'CONFLICT') toast.error(t('platformCmsGrantEmailTaken'));
      else toast.error(mutationErrorText(err, t('platformCmsGrantFailed')));
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('platformCmsGrantTitle')}</CardTitle>
        <CardDescription>{t('platformCmsGrantHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {granted && (
          <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm">
            <p className="font-medium">{t('platformCmsPasswordOnce')}</p>
            <dl className="mt-2 space-y-1.5">
              <div>
                <dt className="text-xs text-muted-foreground">{t('platformCmsLoginLabel')}</dt>
                <dd className="break-all font-mono text-xs">{granted.email}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('platformCmsPasswordLabel')}</dt>
                <dd className="mt-0.5 flex items-start gap-2">
                  <code className="flex-1 overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">
                    {granted.password}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    aria-label={t('platformCmsCopyClientPassword')}
                    // `copyWithToast` сам показывает результат — и честный
                    // отказ тоже (ROADMAP §6.20б). Второй безусловный
                    // `toast.success` рядом рисовал «Скопировано» поверх «не
                    // удалось скопировать»: ровно тот дефект, ради которого
                    // хелпер и заведён.
                    onClick={() => void copyWithToast(granted.password)}
                  >
                    <Copy className="h-4 w-4" />
                  </Button>
                </dd>
              </div>
            </dl>
            <a
              href={granted.portalUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-2 inline-flex items-center gap-1 text-primary underline underline-offset-4"
            >
              {granted.portalUrl}
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
            <div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-2"
                onClick={() => setGranted(null)}
              >
                {t('commonClose')}
              </Button>
            </div>
          </div>
        )}

        {open ? (
          <form
            className="space-y-3 rounded-md border p-3"
            onSubmit={(e) => {
              e.preventDefault();
              grantMutation.mutate();
            }}
          >
            <div className="space-y-2">
              <Label>{t('platformCmsProjectLabel')}</Label>
              <Select value={projectId} onValueChange={setProjectId}>
                <SelectTrigger>
                  <SelectValue placeholder={t('platformCmsProjectPlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {available.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="cmsGrantEmail">{t('platformCmsEmailLabel')}</Label>
              <Input
                id="cmsGrantEmail"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t('platformCmsEmailPlaceholder')}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="cmsGrantPat">{t('platformCmsPatLabel')}</Label>
              <Input
                id="cmsGrantPat"
                type="password"
                value={pat}
                onChange={(e) => setPat(e.target.value)}
                placeholder={t('platformCmsPatPlaceholder')}
                required
              />
              {/* `Contents: Read and write` — подпись переключателя в самом
                  GitHub: перевести её значит дать инструкцию, по которой на
                  экране GitHub нечего искать. Поэтому она остаётся здесь. */}
              <p className="text-xs text-muted-foreground">
                {t('platformCmsPatHintBefore')}{' '}
                <a
                  href="https://github.com/settings/personal-access-tokens/new"
                  target="_blank"
                  rel="noreferrer"
                  className="text-primary hover:underline"
                >
                  {t('platformCmsPatLinkText')}
                </a>{' '}
                {t('platformCmsPatHintAfter')}{' '}
                <code className="text-foreground">Contents: Read and write</code>.
              </p>
            </div>
            <div className="flex gap-2 pt-1">
              <Button type="submit" disabled={!projectId || grantMutation.isPending}>
                {grantMutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                {t('platformCmsGrantSubmit')}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpen(false)}
                disabled={grantMutation.isPending}
              >
                {t('commonCancel')}
              </Button>
            </div>
          </form>
        ) : available.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('platformCmsGrantNoProjects')}</p>
        ) : (
          <Button onClick={() => setOpen(true)}>{t('platformCmsGrantTitle')}</Button>
        )}
      </CardContent>
    </Card>
  );
}

function ClientsSection({ active }: { active: boolean }) {
  const queryClient = useQueryClient();
  const [newPassword, setNewPassword] = useState<{
    clientId: string;
    email: string;
    password: string;
  } | null>(null);

  // Gated on `active`, not `enabled` (final review I1): a soft-disabled
  // portal keeps its unit file (`enabled` stays true) but its process is
  // down, so this query would just fire against a dead admin API and surface
  // a raw 500 in the table. All hooks below still run unconditionally — only
  // the JSX branches on `active`, right before the return.
  const {
    data: clients,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['cms-clients'],
    queryFn: getCmsClients,
    enabled: active,
  });

  /**
   * ROADMAP §3.24c: мутация принимает КЛИЕНТА, а не его id. Раньше письмо для
   * блока «пароль показан один раз» бралось из `resetTarget` внутри
   * `onSuccess` — то есть из состояния диалога, которое тот же обработчик
   * следом и гасил. Ответ приходит асинхронно, состояние диалога к нему
   * отношения не имеет; теперь клиент приезжает переменной мутации.
   */
  const resetMutation = useMutation({
    mutationFn: (client: CmsClient) => resetClientPassword(client.id),
    onSuccess: (result, client) => {
      setNewPassword({ clientId: client.id, email: client.email, password: result.password });
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformCmsResetFailed'))),
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => deleteCmsClient(id),
    onSuccess: (result, id) => {
      queryClient.invalidateQueries({ queryKey: ['cms-clients'] });
      // The revoked project now has no client, so it must reappear in the
      // grant picker above — refresh the projects list it reads from too.
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast.success(t('platformCmsRevoked'));
      if (result.warning) toast.warning(result.warning);
      // The one-time password block may still be showing a password for the
      // client that was just revoked — clear it so a dead account's
      // credentials don't linger on screen.
      setNewPassword((current) => (current?.clientId === id ? null : current));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformCmsRevokeFailed'))),
  });

  const askReset = async (client: CmsClient) => {
    const confirmed = await confirmAction({
      title: t('platformCmsResetConfirmTitle'),
      description: ru.platformCmsResetConfirmText(client.email),
      confirmText: t('platformCmsResetConfirmButton'),
    });
    if (!confirmed) return;
    resetMutation.mutate(client);
  };

  const askRevoke = async (client: CmsClient) => {
    const confirmed = await confirmAction({
      title: t('platformCmsRevokeConfirmTitle'),
      description: ru.platformCmsRevokeConfirmText(client.email),
      confirmText: t('platformCmsRevokeConfirmButton'),
    });
    if (!confirmed) return;
    revokeMutation.mutate(client.id);
  };

  const isEmpty = !isLoading && !isError && (clients?.length ?? 0) === 0;

  if (!active) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformCmsClientsTitle')}</CardTitle>
          <CardDescription>{t('platformCmsClientsHint')}</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">{t('platformCmsClientsUnavailable')}</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('platformCmsClientsTitle')}</CardTitle>
        <CardDescription>{t('platformCmsClientsHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {newPassword && (
          <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm">
            <p className="font-medium">{t('platformCmsPasswordOnce')}</p>
            <dl className="mt-2 space-y-1.5">
              <div>
                <dt className="text-xs text-muted-foreground">{t('platformCmsLoginLabel')}</dt>
                <dd className="break-all font-mono text-xs">{newPassword.email}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('platformCmsPasswordLabel')}</dt>
                <dd className="mt-0.5 flex items-start gap-2">
                  <code className="flex-1 overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">
                    {newPassword.password}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    aria-label={t('platformCmsCopyNewPassword')}
                    // См. соседний блок «Выдать доступ»: тост рисует сам
                    // `copyWithToast`, второй безусловный лгал на отказе.
                    onClick={() => void copyWithToast(newPassword.password)}
                  >
                    <Copy className="h-4 w-4" />
                  </Button>
                </dd>
              </div>
            </dl>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mt-2"
              onClick={() => setNewPassword(null)}
            >
              {t('commonClose')}
            </Button>
          </div>
        )}

        {isError ? (
          <Card className="flex flex-col items-center gap-2 p-6 text-center text-sm text-muted-foreground">
            <p>
              {ru.platformCmsClientsLoadFailed(
                error instanceof Error ? error.message : t('platformCmsUnknownError'),
              )}
            </p>
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              {t('commonRetry')}
            </Button>
          </Card>
        ) : isEmpty ? (
          // Канонический вид пустого состояния панели — тот же блок, что в
          // `project-deploys.tsx` и `EmptyRow` на `backups.tsx`. Вынесен из
          // таблицы наружу — общий для обеих раскладок, а не дублируется.
          <Card className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
            <Users className="h-10 w-10 opacity-20" />
            <div>
              <p className="font-medium">{t('platformCmsClientsEmpty')}</p>
              <p className="text-xs">{t('platformCmsClientsEmptyHint')}</p>
            </div>
          </Card>
        ) : (
          <>
            {/* Ниже md таблица из четырёх колонок (email, проект, создан,
                действия — две кнопки) не влезала в 375px и давала
                горизонтальный скролл внутри вертикально скроллящейся
                страницы. Таблица остаётся для md и выше без изменений. */}
            <div className="hidden overflow-hidden rounded-xl border border-border/60 md:block">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>{t('platformCmsColEmail')}</TableHead>
                    <TableHead>{t('platformCmsColProject')}</TableHead>
                    <TableHead>{t('platformCmsColCreated')}</TableHead>
                    <TableHead className="text-right">{t('platformCmsColActions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLoading &&
                    Array.from({ length: 3 }).map((_, i) => (
                      <TableRow key={i}>
                        <TableCell>
                          <Skeleton className="h-4 w-40" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-24" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-32" />
                        </TableCell>
                      </TableRow>
                    ))}

                  {clients?.map((client) => (
                    <TableRow key={client.id}>
                      <TableCell className="font-mono text-xs">{client.email}</TableCell>
                      <TableCell>
                        {client.projectName ? (
                          <Link
                            to={`/projects/${client.frostdeployProjectId}`}
                            className="underline underline-offset-4"
                          >
                            {client.projectName}
                          </Link>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatClientDate(client.createdAt)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void askReset(client)}
                            disabled={resetMutation.isPending}
                          >
                            {t('platformCmsResetPassword')}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="text-destructive-text hover:text-destructive-text"
                            onClick={() => void askRevoke(client)}
                            disabled={revokeMutation.isPending}
                          >
                            {t('platformCmsRevokeAccess')}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="space-y-2 md:hidden">
              {isLoading &&
                Array.from({ length: 3 }).map((_, i) => (
                  <Card key={i} className="space-y-2 p-3">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-4 w-24" />
                  </Card>
                ))}

              {clients?.map((client) => (
                <Card key={client.id} className="p-3">
                  <p className="break-all font-mono text-xs">{client.email}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {client.projectName ? (
                      <Link
                        to={`/projects/${client.frostdeployProjectId}`}
                        className="text-foreground underline underline-offset-4"
                      >
                        {client.projectName}
                      </Link>
                    ) : (
                      '—'
                    )}
                    {' · '}
                    {formatClientDate(client.createdAt)}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1"
                      onClick={() => void askReset(client)}
                      disabled={resetMutation.isPending}
                    >
                      {t('platformCmsResetPassword')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1 text-destructive-text hover:text-destructive-text"
                      onClick={() => void askRevoke(client)}
                      disabled={revokeMutation.isPending}
                    >
                      {t('platformCmsRevokeAccess')}
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default function CmsPage() {
  const { data: status, isLoading } = useQuery({
    queryKey: ['cms-status'],
    queryFn: getCmsStatus,
  });

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6 p-6">
      <div>
        <h1 className="text-xl font-semibold">{t('platformCmsTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('platformCmsSubtitle')}</p>
      </div>

      {isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : status ? (
        status.enabled ? (
          <>
            <EnabledState status={status} />
            {status.active && <GrantAccessSection />}
            <ClientsSection active={status.active} />
          </>
        ) : (
          <DisabledState status={status} />
        )
      ) : null}
    </div>
  );
}
