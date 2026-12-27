import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { mutationErrorText } from '@/lib/mutation-error';
import {
  UserPlus,
  Copy,
  Check,
  Trash2,
  ShieldAlert,
  ScrollText,
  Loader2,
  TerminalSquare,
  Bot,
  User,
} from 'lucide-react';
import { toast } from 'sonner';
import type { PanelUser, AuditEntry, Role } from '@fd/shared';
import { ROLES, ROLE_DESCRIPTIONS, isRole } from '@fd/shared';

import {
  listUsers,
  createUser,
  updateUser,
  deleteUser,
  resetUserPassword,
  listAudit,
} from '@/api/users';
import { useCurrentUser } from '@/hooks/use-current-user';
import { getLoginAttempts } from '@/api/auth';
import { accountAuditEntries } from '@/lib/account-audit';
import {
  userLabel,
  roleLabel,
  lastLoginLabel,
  auditEventLabel,
  isAlarmingEvent,
  auditActor,
} from '@/lib/permissions';
import { cn } from '@/lib/utils';
import {
  Button,
  Input,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Badge,
  Skeleton,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
  Switch,
} from '@fd/uikit';
import { HelpNote } from '@/components/help-note';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { ru, t } from '@/i18n';

/**
 * Аккаунты панели (задача П4).
 *
 * Две вещи, из-за которых страница выглядит именно так:
 *
 *  - Одноразовый пароль показывается ОДИН раз и больше нигде не хранится, как
 *    ключ доступа в CMS-портале («Выдать доступ»). Поэтому он живёт в модалке,
 *    которую нельзя закрыть случайным кликом мимо, и с явной кнопкой копирования.
 *  - Лента действий рядом, а не на отдельной странице: «кто это сделал» —
 *    вопрос, который задают глядя на список людей, а не отдельным походом.
 */
/**
 * A role the panel does not know (a database restored from a newer build) has
 * no description to show — and must not borrow another role's. Review M4: the
 * API stopped rounding unknown roles to `operator`, so the UI has to cope with
 * the honest value instead of assuming one of three.
 */
function roleDescription(role: string): string {
  return isRole(role) ? ROLE_DESCRIPTIONS[role] : t('platformUsersRoleUnknown');
}

/**
 * Колонка «Кто» в журнале (ROADMAP §3.41). Три природы актора — вход в панель,
 * запуск инструмента из шелла на хосте, действие самой панели — печатались
 * одинаковой моноширинной строкой, и `cli@<host>` читался как вход. Форма
 * (иконка + бейдж) — второй канал рядом с текстом, та же идиома, что у
 * `status-glyph.ts`; логика — `auditActor` в `ui/src/lib/permissions.ts`.
 */
function AuditActorCell({ username }: { username: string }) {
  const actor = auditActor(username);
  const Icon = actor.kind === 'shell' ? TerminalSquare : actor.kind === 'system' ? Bot : User;

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" title={actor.hint ?? undefined}>
      <Icon
        className={cn(
          'size-3.5 shrink-0',
          actor.kind === 'shell' ? 'text-status-warning' : 'text-muted-foreground',
        )}
        aria-hidden
      />
      <span className="font-mono">{actor.label}</span>
      {actor.badge && (
        <Badge
          variant="outline"
          className={cn(
            'px-1.5 py-0 text-micro font-normal',
            actor.kind === 'shell' && 'border-status-warning/40 text-status-warning',
          )}
        >
          {actor.badge}
        </Badge>
      )}
    </span>
  );
}

export default function SettingsUsersPage() {
  const queryClient = useQueryClient();
  const { user: me } = useCurrentUser();

  const [createOpen, setCreateOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newRole, setNewRole] = useState<Role>('operator');
  const [issued, setIssued] = useState<{ username: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<PanelUser | null>(null);
  const [eventFilter, setEventFilter] = useState<string>('');

  const usersQuery = useQuery({ queryKey: ['users'], queryFn: () => listUsers() });
  const auditQuery = useQuery({
    queryKey: ['audit', eventFilter],
    queryFn: () => listAudit({ limit: 200, event: eventFilter || undefined }),
  });
  // Счётчик и блокировка есть только в старом API попыток; сами события
  // показываются один раз, в общем журнале аудита с фильтром по событию.
  const loginStatusQuery = useQuery({
    queryKey: ['login-attempts-summary'],
    queryFn: () => getLoginAttempts(200),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['users'] });
    void queryClient.invalidateQueries({ queryKey: ['audit'] });
  };

  const createMutation = useMutation({
    mutationFn: () =>
      createUser({
        username: newUsername,
        displayName: newDisplayName || undefined,
        role: newRole,
      }),
    onSuccess: (data) => {
      setCreateOpen(false);
      setNewUsername('');
      setNewDisplayName('');
      setNewRole('operator');
      // Единственный момент, когда пароль существует в открытом виде.
      setIssued({ username: data.user.username, password: data.oneTimePassword });
      invalidate();
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformUsersCreateFailed'))),
  });

  const updateMutation = useMutation({
    mutationFn: (vars: { id: string; role?: Role; disabled?: boolean }) =>
      updateUser(vars.id, { role: vars.role, disabled: vars.disabled }),
    onSuccess: () => {
      toast.success(t('platformUsersUpdated'));
      invalidate();
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformUsersUpdateFailed'))),
  });

  const resetMutation = useMutation({
    mutationFn: (user: PanelUser) => resetUserPassword(user.id),
    onSuccess: (data, user) => {
      setIssued({ username: user.username, password: data.oneTimePassword });
      invalidate();
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformUsersResetFailed'))),
  });

  const deleteMutation = useMutation({
    mutationFn: (user: PanelUser) => deleteUser(user.id),
    onSuccess: () => {
      toast.success(t('platformUsersDeleted'));
      setConfirmDelete(null);
      invalidate();
    },
    onError: (err) => {
      toast.error(mutationErrorText(err, t('platformUsersDeleteFailed')));
      setConfirmDelete(null);
    },
  });

  async function copyIssued() {
    if (!issued) return;
    // Пароль показывается ОДИН раз: молча «скопированный» и потерянный —
    // худший исход дефекта §6.20б, поэтому галочка ставится только на успехе,
    // а на отказе значение приезжает тостом для ручного выделения.
    if (!(await copyWithToast(issued.password))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const users = usersQuery.data?.users ?? [];
  const auditEntries = accountAuditEntries(
    auditQuery.data?.entries ?? [],
    loginStatusQuery.data?.attempts ?? [],
    eventFilter,
  );
  const ownerCount = users.filter((u) => u.role === 'owner').length;

  return (
    /* Шапка — по образцу соседей из раздела «Настройки» (`platform-settings.tsx`,
       `security.tsx`, `backups.tsx`): `h2 text-lg font-semibold` без иконки, а не
       `text-2xl font-bold` с иконкой и на всю ширину 1280px, как стояло раньше —
       единственная такая страница в панели. Колонку и её ширину (`max-w-5xl`,
       как у `backups.tsx` — на странице две широкие таблицы) с 2026-09-06 даёт
       `settings-layout.tsx`, страница рисует только контент. */
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">{t('platformUsersTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('platformUsersSubtitle')}</p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <UserPlus className="size-4" />
          {t('platformUsersAdd')}
        </Button>
      </div>

      {/* Жирным выделены НАЗВАНИЯ РОЛЕЙ — их даёт `roleLabel` из
          `@/lib/permissions`, общий словарь ролей панели и сервера, поэтому
          сюда они приходят оттуда, а не из строки-подсказки. */}
      <HelpNote>
        {t('platformUsersHelpLead')} <strong>{roleLabel('operator')}</strong>{' '}
        {t('platformUsersHelpOperator')} <strong>{roleLabel('admin')}</strong>{' '}
        {t('platformUsersHelpAdmin')}
      </HelpNote>

      <Card>
        <CardHeader>
          <CardTitle>{t('platformUsersTableTitle')}</CardTitle>
          <CardDescription>{t('platformUsersTableHint')}</CardDescription>
        </CardHeader>
        <CardContent>
          {usersQuery.isLoading ? (
            <Skeleton className="h-40 w-full" />
          ) : (
            <>
              {/* Пять колонок (имя, роль, статус, последний вход, действия)
                  не влезали в 375px — живой прогон 07.09.2026 поймал
                  горизонтальный скролл внутри вертикально скроллящейся
                  страницы. Ниже md — те же аккаунты карточками, таблица
                  остаётся прежней для md и выше. */}
              <div className="hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('platformUsersColName')}</TableHead>
                      <TableHead>{t('platformUsersColRole')}</TableHead>
                      <TableHead>{t('platformUsersColStatus')}</TableHead>
                      <TableHead>{t('platformUsersColLastLogin')}</TableHead>
                      <TableHead className="text-right">{t('platformUsersColActions')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {users.map((user) => {
                      const isMe = me?.id === user.id;
                      const lastOwner = user.role === 'owner' && ownerCount <= 1;
                      return (
                        <TableRow key={user.id}>
                          <TableCell>
                            <div className="font-medium">{userLabel(user)}</div>
                            <div className="font-mono text-xs text-muted-foreground">
                              {user.username}
                              {isMe && t('platformUsersItsYou')}
                            </div>
                          </TableCell>
                          <TableCell>
                            <Select
                              value={user.role}
                              disabled={lastOwner || updateMutation.isPending}
                              onValueChange={(value) =>
                                updateMutation.mutate({ id: user.id, role: value as Role })
                              }
                            >
                              <SelectTrigger className="w-44">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {ROLES.map((role) => (
                                  <SelectItem key={role} value={role}>
                                    {roleLabel(role)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <p className="mt-1 max-w-56 text-xs text-muted-foreground">
                              {roleDescription(user.role)}
                            </p>
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <Switch
                                checked={!user.disabled}
                                disabled={isMe || lastOwner || updateMutation.isPending}
                                onCheckedChange={(checked) =>
                                  updateMutation.mutate({ id: user.id, disabled: !checked })
                                }
                                aria-label={
                                  user.disabled
                                    ? t('platformUsersEnableAria')
                                    : t('platformUsersDisableAria')
                                }
                              />
                              <Badge variant={user.disabled ? 'destructive' : 'secondary'}>
                                {user.disabled
                                  ? t('platformUsersDisabled')
                                  : t('platformUsersActive')}
                              </Badge>
                              {user.totpEnabled && (
                                <Badge variant="outline">{t('platformUsers2fa')}</Badge>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {lastLoginLabel(user.lastLoginAt)}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex justify-end gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={resetMutation.isPending}
                                onClick={() => resetMutation.mutate(user)}
                              >
                                {t('platformUsersResetPassword')}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={isMe || lastOwner}
                                onClick={() => setConfirmDelete(user)}
                                aria-label={ru.platformUsersDeleteAria(user.username)}
                              >
                                <Trash2 className="size-4" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>

              <div className="space-y-2 md:hidden">
                {users.map((user) => {
                  const isMe = me?.id === user.id;
                  const lastOwner = user.role === 'owner' && ownerCount <= 1;
                  return (
                    <Card key={user.id} className="space-y-3 p-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-medium">{userLabel(user)}</p>
                          <p className="truncate font-mono text-micro text-muted-foreground">
                            {user.username}
                            {isMe && t('platformUsersItsYou')}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Switch
                            checked={!user.disabled}
                            disabled={isMe || lastOwner || updateMutation.isPending}
                            onCheckedChange={(checked) =>
                              updateMutation.mutate({ id: user.id, disabled: !checked })
                            }
                            aria-label={
                              user.disabled
                                ? t('platformUsersEnableAria')
                                : t('platformUsersDisableAria')
                            }
                          />
                          <Badge variant={user.disabled ? 'destructive' : 'secondary'}>
                            {user.disabled ? t('platformUsersDisabled') : t('platformUsersActive')}
                          </Badge>
                          {user.totpEnabled && (
                            <Badge variant="outline">{t('platformUsers2fa')}</Badge>
                          )}
                        </div>
                      </div>

                      <div>
                        <Select
                          value={user.role}
                          disabled={lastOwner || updateMutation.isPending}
                          onValueChange={(value) =>
                            updateMutation.mutate({ id: user.id, role: value as Role })
                          }
                        >
                          <SelectTrigger className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {ROLES.map((role) => (
                              <SelectItem key={role} value={role}>
                                {roleLabel(role)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {roleDescription(user.role)}
                        </p>
                      </div>

                      <p className="text-xs text-muted-foreground">
                        {t('platformUsersColLastLogin')}: {lastLoginLabel(user.lastLoginAt)}
                      </p>

                      <div className="flex gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          className="flex-1"
                          disabled={resetMutation.isPending}
                          onClick={() => resetMutation.mutate(user)}
                        >
                          {t('platformUsersResetPassword')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={isMe || lastOwner}
                          onClick={() => setConfirmDelete(user)}
                          aria-label={ru.platformUsersDeleteAria(user.username)}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                    </Card>
                  );
                })}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ScrollText className="size-5" />
            {t('platformUsersAuditTitle')}
          </CardTitle>
          <CardDescription>{t('platformUsersAuditHint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {loginStatusQuery.data?.lock.locked && (
            <p className="rounded-md border border-status-warning/40 bg-status-warning/10 px-3 py-2 text-sm">
              {ru.platformSecurityLoginLocked(
                loginStatusQuery.data.lock.retryAfterSec,
                loginStatusQuery.data.lock.recentFailures,
              )}
            </p>
          )}
          {(loginStatusQuery.data?.failuresSinceLastSuccess ?? 0) > 0 && (
            <p className="text-sm text-status-warning">
              {ru.platformSecurityFailuresSince(loginStatusQuery.data!.failuresSinceLastSuccess)}
            </p>
          )}
          <Select
            value={eventFilter || 'all'}
            onValueChange={(v) => setEventFilter(v === 'all' ? '' : v)}
          >
            <SelectTrigger className="w-72">
              <SelectValue placeholder={t('platformUsersAuditAllEvents')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('platformUsersAuditAllEvents')}</SelectItem>
              {(auditQuery.data?.events ?? []).map((event) => (
                <SelectItem key={event} value={event}>
                  {auditEventLabel(event)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {auditQuery.isLoading || loginStatusQuery.isLoading ? (
            <Skeleton className="h-64 w-full" />
          ) : auditEntries.length === 0 ? (
            /* Канонический вид пустого состояния панели — тот же блок, что в
               `project-deploys.tsx` и `EmptyRow` на `backups.tsx`. */
            <div className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
              <ScrollText className="h-10 w-10 opacity-20" />
              <div>
                <p className="font-medium">{t('platformUsersAuditEmpty')}</p>
                <p className="mt-1 text-xs">
                  {eventFilter
                    ? t('platformUsersAuditEmptyFiltered')
                    : t('platformUsersAuditEmptyHint')}
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* Пять колонок (когда, кто, событие, IP, детали) не влезали в
                  375px — тот же горизонтальный скролл внутри вертикально
                  скроллящейся страницы, живой прогон 07.09.2026. Ниже md —
                  те же записи карточками, таблица остаётся прежней для md и
                  выше. */}
              <div className="hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('platformUsersAuditColWhen')}</TableHead>
                      <TableHead>{t('platformUsersAuditColWho')}</TableHead>
                      <TableHead>{t('platformUsersAuditColEvent')}</TableHead>
                      <TableHead>{t('platformUsersAuditColIp')}</TableHead>
                      <TableHead>{t('platformUsersAuditColDetails')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {auditEntries.map((entry: AuditEntry) => (
                      <TableRow key={entry.id}>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {entry.ts}
                        </TableCell>
                        {/* ROADMAP §3.41: `cli@<host>` печаталось сырьём рядом с
                            именами аккаунтов, и строка читалась как вход в панель —
                            хотя смысл противоположный: никто не входил, зато у
                            кого-то был шелл на хосте. Разбор — `auditActor`. */}
                        <TableCell className="text-xs">
                          <AuditActorCell username={entry.username} />
                        </TableCell>
                        <TableCell>
                          <span
                            className={
                              // `--destructive-text`, а не `--status-error`: тревожные
                              // события журнала — это разрушающие ДЕЙСТВИЯ (снос
                              // проекта, базы, аккаунта) и раскрытие секретов, а не
                              // «что-то сломалось».
                              isAlarmingEvent(entry.event)
                                ? 'font-medium text-destructive-text'
                                : undefined
                            }
                          >
                            {auditEventLabel(entry.event)}
                          </span>
                        </TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          {entry.ip ?? '—'}
                        </TableCell>
                        <TableCell className="max-w-64 truncate font-mono text-xs text-muted-foreground">
                          {entry.details ? JSON.stringify(entry.details) : '—'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="space-y-2 md:hidden">
                {auditEntries.map((entry: AuditEntry) => (
                  <Card key={entry.id} className="space-y-1.5 p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="whitespace-nowrap text-muted-foreground">{entry.ts}</span>
                      <AuditActorCell username={entry.username} />
                    </div>
                    <p
                      className={
                        isAlarmingEvent(entry.event)
                          ? 'font-medium text-destructive-text'
                          : undefined
                      }
                    >
                      {auditEventLabel(entry.event)}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-micro text-muted-foreground">
                      <span>{entry.ip ?? '—'}</span>
                      {entry.details && (
                        <span className="break-all">{JSON.stringify(entry.details)}</span>
                      )}
                    </div>
                  </Card>
                ))}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Создание аккаунта */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('platformUsersNewTitle')}</DialogTitle>
            <DialogDescription>{t('platformUsersNewHint')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder={t('platformUsersLoginPlaceholder')}
              aria-label={t('platformUsersLoginAria')}
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              autoFocus
            />
            <Input
              placeholder={t('platformUsersDisplayNamePlaceholder')}
              aria-label={t('platformUsersDisplayNameAria')}
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
            />
            <Select value={newRole} onValueChange={(v) => setNewRole(v as Role)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROLES.map((role) => (
                  <SelectItem key={role} value={role}>
                    {roleLabel(role)} — {ROLE_DESCRIPTIONS[role]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              {t('commonCancel')}
            </Button>
            <Button
              disabled={!newUsername || createMutation.isPending}
              onClick={() => createMutation.mutate()}
            >
              {createMutation.isPending && <Loader2 className="animate-spin" />}
              {t('platformUsersCreate')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Одноразовый пароль — показывается ровно один раз */}
      <Dialog open={issued !== null} onOpenChange={(open) => !open && setIssued(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{ru.platformUsersIssuedTitle(issued?.username)}</DialogTitle>
            <DialogDescription>{t('platformUsersIssuedHint')}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <code className="flex-1 select-all rounded bg-muted px-3 py-2 font-mono text-sm">
              {issued?.password}
            </code>
            <Button
              variant="outline"
              size="sm"
              aria-label={t('platformUsersCopyIssuedAria')}
              onClick={() => void copyIssued()}
            >
              {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            </Button>
          </div>
          <DialogFooter>
            <Button onClick={() => setIssued(null)}>{t('platformUsersIssuedDone')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Удаление */}
      <Dialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="size-5 text-destructive-text" />
              {ru.platformUsersDeleteTitle(confirmDelete?.username)}
            </DialogTitle>
            <DialogDescription>{t('platformUsersDeleteHint')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(null)}>
              {t('commonCancel')}
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => confirmDelete && deleteMutation.mutate(confirmDelete)}
            >
              {deleteMutation.isPending && <Loader2 className="animate-spin" />}
              {t('commonDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
