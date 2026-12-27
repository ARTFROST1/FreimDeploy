import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Loader2,
  ShieldCheck,
  ShieldAlert,
  Smartphone,
  Monitor,
  Copy,
  Check,
  Trash2,
  AlertTriangle,
  KeyRound,
  Lock,
} from 'lucide-react';
import { toast } from 'sonner';
import { Navigate } from 'react-router';

import {
  getTotpStatus,
  beginTotpSetup,
  enableTotp,
  disableTotp,
  listSessions,
  revokeSession,
  getMtlsStatus,
  getLoginAttempts,
  type LoginAttempt,
  setMtlsEnabled,
  applyMtls,
  type SessionSummary,
} from '@/api/auth';
import {
  Button,
  Input,
  OtpInput,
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
} from '@fd/uikit';
import { HelpNote } from '@/components/help-note';
import { IpWhitelistSection } from '@/components/settings-ip-whitelist-section';
import { useCurrentUser } from '@/hooks/use-current-user';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { can } from '@/lib/permissions';
import { mutationErrorText } from '@/lib/mutation-error';
import { qrMatrix, qrPath, qrViewBox } from '@/lib/qr-code';
import { mtlsTrialView } from '@/lib/mtls-trial';
import { ru, t } from '@/i18n';

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  // SQLite writes `YYYY-MM-DD HH:MM:SS` in UTC with no marker; Date would read
  // that as local time and shift it. Normalise before formatting.
  const normalized = iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
}

function shortUa(ua: string | null): string {
  if (!ua) return t('platformSecurityUnknownDevice');
  if (/iPhone|iPad/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh/i.test(ua)) return 'macOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return ua.slice(0, 40);
}

function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        // Галочка «Скопировано» — только на успехе: рисовать её на неудачном
        // копировании значило бы повторить дефект §6.20б другим элементом.
        if (!(await copyWithToast(value))) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {label ?? (copied ? t('platformSecurityCopied') : t('platformSecurityCopy'))}
    </Button>
  );
}

/**
 * QR-код ссылки `otpauth://` (F-28).
 *
 * Сервер отдавал URI, а панель показывала его текстом и ссылкой. Ссылка
 * работает ровно в одном случае — когда аутентификатор стоит на ТОМ ЖЕ
 * устройстве, где открыта панель. Обычный сценарий (панель на ноутбуке,
 * приложение на телефоне) оставлял ручной ввод 32-символьного base32-ключа, а
 * цена опечатки в нём — «код не подошёл» без объяснения причины.
 *
 * Рисуется ИНЛАЙНОВЫМ svg: внешний генератор означал бы отправку секрета
 * второго фактора на чужой сервер, а CSP панели — `script-src 'self'`.
 * Арифметика (Рид—Соломон, маскирование) живёт в чистом `@/lib/qr-code` и
 * покрыта тестами — здесь только разметка.
 *
 * Цвета ПРИБИТЫ (чёрное по белому), а не взяты из токенов темы, и это
 * единственное место панели, где так правильно: у QR есть полярность —
 * тёмные модули на светлом фоне, — и в тёмной теме токены дали бы обратную.
 * Часть сканеров инверсию читает, часть нет, а «у половины людей не
 * сканируется» — худший вид дефекта: он выглядит как проблема их телефона.
 * Подложка `bg-white` с отступом заодно даёт тихую зону физически, а не
 * только в `viewBox`.
 */
function TotpQr({ uri }: { uri: string }) {
  const matrix = qrMatrix(uri);
  return (
    <svg
      viewBox={qrViewBox(matrix)}
      className="size-44 shrink-0 rounded-md bg-white p-2"
      role="img"
      aria-label={t('platformSecurityQrAria')}
    >
      <path d={qrPath(matrix)} fill="#000" shapeRendering="crispEdges" />
    </svg>
  );
}

/** Second-factor enrolment. */
export function TotpSection() {
  const queryClient = useQueryClient();
  const { data: status, isLoading } = useQuery({
    queryKey: ['totp-status'],
    queryFn: getTotpStatus,
  });

  const [setupData, setSetupData] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');

  const begin = useMutation({
    mutationFn: beginTotpSetup,
    onSuccess: setSetupData,
    onError: (err) => toast.error(mutationErrorText(err, t('platformSecurityTotpBeginFailed'))),
  });

  const confirm = useMutation({
    mutationFn: () => enableTotp(code),
    onSuccess: (data) => {
      setRecoveryCodes(data.recoveryCodes);
      setSetupData(null);
      setCode('');
      void queryClient.invalidateQueries({ queryKey: ['totp-status'] });
      toast.success(t('platformSecurityTotpEnabled'));
    },
    // Инвариант 12: сервер отвечает по-русски и точнее панели — `TOTP_INVALID`
    // объясняет про время на телефоне, а `CONFLICT` («уже включена, сначала
    // отключите») панель вообще не умела показать и врала про неподошедший код.
    onError: (err) => {
      toast.error(mutationErrorText(err, t('platformSecurityTotpCodeRejected')));
      setCode('');
    },
  });

  const turnOff = useMutation({
    mutationFn: () => disableTotp(disablePassword),
    onSuccess: () => {
      setDisableOpen(false);
      setDisablePassword('');
      void queryClient.invalidateQueries({ queryKey: ['totp-status'] });
      toast.success(t('platformSecurityTotpDisabled'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSecurityWrongPassword'))),
  });

  if (isLoading) return <Skeleton className="h-40 w-full" />;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Smartphone className="size-4" />
              {t('platformSecurityTotpTitle')}
            </CardTitle>
            <CardDescription>{t('platformSecurityTotpHint')}</CardDescription>
          </div>
          {status?.enabled ? (
            <Badge className="bg-status-success/12 text-status-success">
              {t('platformSecurityTotpOn')}
            </Badge>
          ) : (
            <Badge variant="outline" className="text-status-warning">
              {t('platformSecurityTotpOff')}
            </Badge>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {!status?.enabled && !setupData && (
          <>
            <HelpNote>{t('platformSecurityTotpWhy')}</HelpNote>
            <Button onClick={() => begin.mutate()} disabled={begin.isPending}>
              {begin.isPending && <Loader2 className="animate-spin" />}
              {t('platformSecurityTotpSetup')}
            </Button>
          </>
        )}

        {setupData && (
          <div className="space-y-4">
            <ol className="space-y-3 text-sm">
              <li>
                <span className="font-medium">1.</span> {t('platformSecurityTotpStep1')}
                <div className="mt-3 flex flex-wrap items-start gap-4">
                  <TotpQr uri={setupData.uri} />
                  <div className="min-w-56 flex-1 space-y-2">
                    {/*
                      Ручной ввод остаётся первым классом, а не «на всякий
                      случай»: у аутентификатора на том же ноутбуке (1Password,
                      Bitwarden) камеры нет вовсе.
                    */}
                    <p className="text-xs text-muted-foreground">
                      {t('platformSecurityTotpNoCamera')}
                    </p>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 break-all rounded bg-muted px-2 py-1.5 font-mono text-xs">
                        {setupData.secret}
                      </code>
                      <CopyButton value={setupData.secret} />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t('platformSecurityTotpSameDevice')}{' '}
                      <a href={setupData.uri} className="underline">
                        {t('platformSecurityTotpAddAuto')}
                      </a>
                    </p>
                  </div>
                </div>
              </li>
              <li>
                <span className="font-medium">2.</span> {t('platformSecurityTotpStep2')}
                <div className="mt-3 flex flex-col items-start gap-3">
                  <OtpInput
                    value={code}
                    onChange={setCode}
                    onComplete={() => confirm.mutate()}
                    aria-label={t('platformSecurityTotpCodeAria')}
                  />
                  <Button
                    onClick={() => confirm.mutate()}
                    disabled={code.length !== 6 || confirm.isPending}
                  >
                    {confirm.isPending && <Loader2 className="animate-spin" />}
                    {t('platformSecurityTotpTurnOn')}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setSetupData(null);
                      setCode('');
                    }}
                  >
                    {t('commonCancel')}
                  </Button>
                </div>
              </li>
            </ol>
            <HelpNote>{t('platformSecurityTotpNoLockout')}</HelpNote>
          </div>
        )}

        {status?.enabled && (
          <div className="flex items-center justify-between gap-4">
            <p className="text-sm text-muted-foreground">
              {t('platformSecurityRecoveryLeft')}{' '}
              <span className="font-medium text-foreground">{status.recoveryCodesRemaining}</span>
              {status.recoveryCodesRemaining <= 2 && (
                <span className="ml-2 text-status-warning">{t('platformSecurityRecoveryLow')}</span>
              )}
            </p>
            <Button variant="outline" onClick={() => setDisableOpen(true)}>
              {t('platformSecurityTotpTurnOff')}
            </Button>
          </div>
        )}
      </CardContent>

      {/* Recovery codes are shown exactly once — only their hashes are stored. */}
      <Dialog open={recoveryCodes !== null} onOpenChange={() => setRecoveryCodes(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className="size-4" />
              {t('platformSecurityRecoveryTitle')}
            </DialogTitle>
            <DialogDescription>{t('platformSecurityRecoveryHint')}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-2">
            {recoveryCodes?.map((rc) => (
              <code key={rc} className="rounded bg-muted px-2 py-1.5 text-center font-mono text-sm">
                {rc}
              </code>
            ))}
          </div>
          <DialogFooter>
            {recoveryCodes && (
              <CopyButton value={recoveryCodes.join('\n')} label={t('platformSecurityCopyAll')} />
            )}
            <Button onClick={() => setRecoveryCodes(null)}>
              {t('platformSecurityRecoverySaved')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disableOpen} onOpenChange={setDisableOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('platformSecurityTotpOffTitle')}</DialogTitle>
            <DialogDescription>{t('platformSecurityTotpOffHint')}</DialogDescription>
          </DialogHeader>
          <Input
            type="password"
            placeholder={t('platformSecurityCurrentPassword')}
            value={disablePassword}
            onChange={(e) => setDisablePassword(e.target.value)}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDisableOpen(false)}>
              {t('commonCancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => turnOff.mutate()}
              disabled={!disablePassword || turnOff.isPending}
            >
              {turnOff.isPending && <Loader2 className="animate-spin" />}
              {t('platformSecurityTotpTurnOff')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

/** Active sessions — the operator's only way to notice and kill a foreign login. */
export function SessionsSection() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['sessions'], queryFn: listSessions });

  const kill = useMutation({
    mutationFn: revokeSession,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      toast.success(t('platformSecuritySessionRevoked'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSecuritySessionRevokeFailed'))),
  });

  if (isLoading) return <Skeleton className="h-32 w-full" />;

  const sessions: SessionSummary[] = data?.sessions ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Monitor className="size-4" />
          {t('platformSecuritySessionsTitle')}
        </CardTitle>
        <CardDescription>{t('platformSecuritySessionsHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {sessions.map((s) => (
          <div
            key={s.id}
            className="flex items-center justify-between gap-4 rounded-md border border-border/60 px-3 py-2"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2 text-sm">
                <span className="font-medium">{shortUa(s.userAgent)}</span>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                  {s.ip ?? '—'}
                </code>
                {s.current && (
                  // Тот же информационный бейдж, что у `profile: guest`
                  // (`servers.tsx`, `project-overview.tsx`) и «перед деплоем»
                  // (`backups.tsx`): одна идиома «просто сведение» на всю
                  // панель. Палитра здесь — сознательная, а не забытая:
                  // нейтрально-информационного токена в `tokens.css` нет, а
                  // `--link` занят ссылками и `--status-*` — состояниями
                  // («это устройство» не успех и не ошибка). Одиночный
                  // `text-blue-500`, стоявший тут раньше, вдобавок давал 3.68:1
                  // на белой карточке. Заведут `--status-info` — сюда и в три
                  // соседних места.
                  <Badge
                    variant="outline"
                    className="border-0 bg-sky-500/15 font-normal text-sky-700 dark:text-sky-400"
                  >
                    {t('platformSecurityThisDevice')}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {ru.platformSecuritySessionTimes(fmtTime(s.createdAt), fmtTime(s.lastSeenAt))}
              </p>
            </div>
            {!s.current && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => kill.mutate(s.id)}
                disabled={kill.isPending}
              >
                <Trash2 className="size-3.5" />
                {t('platformSecuritySessionEnd')}
              </Button>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/** Login audit trail. */
function AttemptsSection() {
  const { data, isLoading } = useQuery({
    queryKey: ['login-attempts'],
    queryFn: () => getLoginAttempts(30),
  });

  if (isLoading) return <Skeleton className="h-32 w-full" />;

  const attempts: LoginAttempt[] = data?.attempts ?? [];
  const failures = data?.failuresSinceLastSuccess ?? 0;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="size-4" />
              {t('platformSecurityAttemptsTitle')}
            </CardTitle>
            <CardDescription>{t('platformSecurityAttemptsHint')}</CardDescription>
          </div>
          {failures > 0 && (
            <Badge variant="outline" className="text-status-warning">
              {ru.platformSecurityFailuresSince(failures)}
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {data?.lock.locked && (
          <div className="mb-3 flex items-center gap-2 rounded-md border border-status-warning/40 bg-status-warning/10 px-3 py-2 text-sm">
            <AlertTriangle className="size-4 text-status-warning" />
            {ru.platformSecurityLoginLocked(data.lock.retryAfterSec, data.lock.recentFailures)}
          </div>
        )}
        {attempts.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('platformSecurityAttemptsEmpty')}</p>
        ) : (
          <div className="space-y-1">
            {attempts.map((a) => (
              <div
                key={a.id}
                className="flex items-center justify-between gap-3 border-b border-border/40 py-1.5 text-sm last:border-0"
              >
                <div className="flex items-center gap-2">
                  {a.ok ? (
                    <ShieldCheck className="size-3.5 shrink-0 text-status-success" />
                  ) : (
                    <ShieldAlert className="size-3.5 shrink-0 text-status-error" />
                  )}
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                    {a.ip ?? t('platformSecurityIpUnknown')}
                  </code>
                  {!a.ok && a.stage !== 'password' && (
                    <span className="text-xs text-muted-foreground">
                      {a.stage === 'totp'
                        ? t('platformSecurityStageTotp')
                        : a.stage === 'recovery'
                          ? t('platformSecurityStageRecovery')
                          : a.stage === 'captcha'
                            ? t('platformSecurityStageCaptcha')
                            : a.stage === 'locked'
                              ? t('platformSecurityStageLocked')
                              : a.stage}
                    </span>
                  )}
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {fmtTime(a.createdAt)}
                </span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The client-certificate gate.
 *
 * Two things this section exists to prevent, both learned the hard way:
 *
 *  - Switching the gate on before a certificate is installed. That fails the TLS
 *    handshake, so the browser shows a bare connection error with no page to
 *    explain it and no in-product way back — only SSH. Hence the toggle stays
 *    disabled until the server reports a usable certificate, and the copy insists
 *    on verifying in a second browser first.
 *  - Assuming `fd-mtls revoke` took effect. It changes a file that Caddy reads
 *    only at config-load time, and Caddy skips reloads whose config is unchanged,
 *    so the revoked device keeps working until something forces a re-read. That is
 *    what «Применить сейчас» does.
 */
function MtlsSection() {
  const queryClient = useQueryClient();
  const { data: status, isLoading } = useQuery({
    queryKey: ['mtls-status'],
    queryFn: getMtlsStatus,
  });

  const [offOpen, setOffOpen] = useState(false);
  const [offPassword, setOffPassword] = useState('');

  /**
   * Секундный тик, пока идёт испытательное окно (F-10). Обратный отсчёт,
   * который стоит на месте, — это неверная информация в момент, когда цена
   * ошибки максимальна: человек видит «осталось 9 минут» уже после отката.
   * Считаем от дедлайна, а не от присланного остатка (см. `mtlsTrialView`).
   */
  const [now, setNow] = useState(() => Date.now());
  const trialUntil = status?.trial?.until ?? null;
  useEffect(() => {
    if (trialUntil === null) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [trialUntil]);
  const trial = mtlsTrialView(status, now);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['mtls-status'] });

  const turnOn = useMutation({
    mutationFn: () => setMtlsEnabled(true),
    onSuccess: (data) => {
      refresh();
      toast.success(data.trial ? t('platformSecurityMtlsTrialOn') : t('platformSecurityMtlsOn'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSecurityMtlsOnFailed'))),
  });

  const turnOff = useMutation({
    mutationFn: () => setMtlsEnabled(false, offPassword),
    onSuccess: () => {
      setOffOpen(false);
      setOffPassword('');
      refresh();
      toast.success(t('platformSecurityMtlsOff'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSecurityMtlsOffFailed'))),
  });

  const reapply = useMutation({
    mutationFn: applyMtls,
    onSuccess: () => {
      refresh();
      toast.success(t('platformSecurityMtlsReapplied'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSecurityMtlsReapplyFailed'))),
  });

  if (isLoading || !status) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{t('platformSecurityMtlsTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-24 w-full" />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4" />
          {t('platformSecurityMtlsTitle')}
          {status.active ? (
            <Badge variant="default">{t('platformSecurityMtlsBadgeOn')}</Badge>
          ) : (
            <Badge variant="secondary">{t('platformSecurityMtlsBadgeOff')}</Badge>
          )}
        </CardTitle>
        <CardDescription>{t('platformSecurityMtlsHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {/*
          F-10: испытательное включение. Баннер стоит ПЕРВЫМ в карточке
          намеренно — пока окно идёт, всё остальное на этой странице
          неважно, а времени у человека ровно столько, сколько на счётчике.
        */}
        {trial.state !== 'none' && (
          <div
            className={
              trial.state === 'pending'
                ? 'space-y-2 rounded-md border border-status-warning/40 bg-status-warning/10 p-3'
                : 'space-y-2 rounded-md border border-border bg-muted/50 p-3'
            }
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {trial.title}
                  {trial.remainingLabel && (
                    <span className="ml-2 font-mono text-xs text-muted-foreground">
                      {ru.platformSecurityTrialLeft(trial.remainingLabel)}
                    </span>
                  )}
                </p>
                <p className="text-muted-foreground">{trial.description}</p>
              </div>
            </div>
            {trial.state === 'pending' && (
              <div className="space-y-2">
                <Button onClick={() => turnOn.mutate()} disabled={turnOn.isPending}>
                  {turnOn.isPending && <Loader2 className="size-4 animate-spin" />}
                  {t('platformSecurityMtlsConfirm')}
                </Button>
                {/*
                  Путь назад — прямо здесь. Читать его будут ровно тогда, когда
                  доки открыть неоткуда: тот же довод, что у блока «Как устроен
                  доступ к этой панели» ниже на странице.
                */}
                <p className="text-xs text-muted-foreground">
                  {t('platformSecurityTunnelBefore')}{' '}
                  <code className="rounded bg-background px-1.5 py-0.5 font-mono">
                    ssh -L 9000:127.0.0.1:9000 root@сервер
                  </code>
                  {t('platformSecurityTunnelOpen')}{' '}
                  <code className="rounded bg-background px-1.5 py-0.5 font-mono">
                    http://127.0.0.1:9000
                  </code>{' '}
                  {t('platformSecurityTunnelAfter')}
                </p>
              </div>
            )}
          </div>
        )}

        {/* Intent and reality can diverge if the certificate files disappear. */}
        {status.enabled && !status.active && trial.state === 'none' && (
          <div className="flex items-start gap-2 rounded-md border border-status-warning/40 bg-status-warning/10 p-3">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning" />
            <div>
              <p className="font-medium">{t('platformSecurityMtlsIntentOnly')}</p>
              <p className="text-muted-foreground">{status.blockers.join(' ')}</p>
            </div>
          </div>
        )}

        <div>
          <p className="mb-2 font-medium">{t('platformSecurityIssuedDevices')}</p>
          {status.clients.length === 0 ? (
            <p className="text-muted-foreground">{t('platformSecurityNoDevices')}</p>
          ) : (
            <div className="divide-y rounded-md border">
              {status.clients.map((cl) => (
                <div key={cl.name} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="font-mono text-xs">{cl.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {cl.expired
                      ? t('platformSecurityCertExpired')
                      : cl.expiresInDays === null
                        ? (cl.notAfter ?? '—')
                        : ru.platformSecurityCertDaysLeft(cl.expiresInDays)}
                  </span>
                  {cl.expired ? (
                    <Badge variant="destructive">{t('platformSecurityCertExpired')}</Badge>
                  ) : cl.expiringSoon ? (
                    <Badge variant="outline">{t('platformSecurityCertExpiringSoon')}</Badge>
                  ) : (
                    <Badge variant="secondary">{t('platformSecurityCertActive')}</Badge>
                  )}
                </div>
              ))}
            </div>
          )}
          {status.revoked.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              {ru.platformSecurityRevokedList(status.revoked.join(', '))}
            </p>
          )}
        </div>

        <div className="space-y-2 rounded-md bg-muted/50 p-3">
          <p className="font-medium">{t('platformSecurityHowToAdd')}</p>
          <ol className="list-inside list-decimal space-y-2 text-muted-foreground">
            {/*
              F-27: нулевой шаг. Без центра сертификации `issue` отказывает —
              инструкция, начинавшаяся со второго шага, отправляла человека за
              ошибкой. Блокер с той же командой панель показывает и так, но
              блокер — это ответ НА ошибку, а инструкция читается ДО неё.
            */}
            <li>
              {t('platformSecurityStepCaBefore')}{' '}
              <code className="rounded bg-background px-1.5 py-0.5 font-mono text-xs">
                sudo fd-mtls init
              </code>
              {t('platformSecurityStepCaAfter')}
            </li>
            <li>
              {t('platformSecurityStepIssueBefore')}{' '}
              <code className="rounded bg-background px-1.5 py-0.5 font-mono text-xs">
                sudo fd-mtls issue macbook
              </code>{' '}
              {t('platformSecurityStepIssuePrints')} <code className="font-mono text-xs">.p12</code>{' '}
              {t('platformSecurityStepIssuePassword')}{' '}
              <span className="text-foreground">{t('platformSecurityOnce')}</span>
              {t('platformSecurityStepIssueTail')}
            </li>
            <li>
              {t('platformSecurityStepFetch')}{' '}
              <code className="rounded bg-background px-1.5 py-0.5 font-mono text-xs">
                scp root@сервер:/etc/frostdeploy/mtls/clients/macbook.p12 ~/Downloads/
              </code>
            </li>
            <li>
              <span className="text-foreground">macOS</span> {t('platformSecurityStepMacos')}{' '}
              <span className="text-foreground">iOS</span> {t('platformSecurityStepIos')}
              {/* C-3: шаг проверки был только в CLI, а кнопка «включить проверку» —
                  здесь. Без него владелец включает mTLS, не убедившись, что
                  сертификат вообще импортировался, и запирает себя снаружи. */}
              <p className="mt-1 text-foreground">{t('platformSecurityStepMacosVerify')}</p>
            </li>
            <li>
              {t('platformSecurityStepApplyBefore')}{' '}
              <span className="text-foreground">{t('platformSecurityStepApplyCheck')}</span>
              {t('platformSecurityStepApplyTail')}
            </li>
          </ol>
          <p className="text-xs text-muted-foreground">
            {t('platformSecurityNoShareBefore')} <code className="font-mono">.p12</code>{' '}
            {t('platformSecurityNoShareAfter')}{' '}
            <code className="rounded bg-background px-1.5 py-0.5 font-mono text-xs">
              sudo fd-mtls revoke iphone
            </code>
            .
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {status.active ? (
            <Button variant="outline" onClick={() => setOffOpen(true)}>
              {t('platformSecurityMtlsDisableButton')}
            </Button>
          ) : (
            <Button
              onClick={() => turnOn.mutate()}
              disabled={!status.canEnable || turnOn.isPending}
              title={status.canEnable ? undefined : status.blockers.join(' ')}
            >
              {turnOn.isPending && <Loader2 className="size-4 animate-spin" />}
              {t('platformSecurityMtlsEnableButton')}
            </Button>
          )}
          <Button variant="outline" onClick={() => reapply.mutate()} disabled={reapply.isPending}>
            {reapply.isPending && <Loader2 className="size-4 animate-spin" />}
            {t('platformSecurityMtlsApplyNow')}
          </Button>
        </div>

        {!status.canEnable && (
          <p className="text-xs text-muted-foreground">{status.blockers.join(' ')}</p>
        )}

        <HelpNote>
          {t('platformSecurityRevokeNoteBefore')}{' '}
          <code className="font-mono">sudo fd-mtls revoke</code>{' '}
          {t('platformSecurityRevokeNoteAfter')}
        </HelpNote>

        <Dialog open={offOpen} onOpenChange={setOffOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('platformSecurityMtlsOffTitle')}</DialogTitle>
              <DialogDescription>{t('platformSecurityMtlsOffHint')}</DialogDescription>
            </DialogHeader>
            <Input
              type="password"
              autoComplete="current-password"
              placeholder={t('platformSecurityAdminPassword')}
              value={offPassword}
              onChange={(e) => setOffPassword(e.target.value)}
            />
            <DialogFooter>
              <Button variant="ghost" onClick={() => setOffOpen(false)}>
                {t('commonCancel')}
              </Button>
              <Button
                variant="destructive"
                onClick={() => turnOff.mutate()}
                disabled={!offPassword || turnOff.isPending}
              >
                {turnOff.isPending && <Loader2 className="size-4 animate-spin" />}
                {t('platformSecurityMtlsOffButton')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

/**
 * Access guide. Source of truth is docs/SECURITY-HARDENING-PLAN.md Часть III —
 * kept in the interface too, because the one moment you need it is the moment
 * you cannot open the docs.
 */
function AccessGuideSection() {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Lock className="size-4" />
          {t('platformSecurityGuideTitle')}
        </CardTitle>
        <CardDescription>{t('platformSecurityGuideHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div>
          <p className="mb-2 font-medium">{t('platformSecurityGuideThree')}</p>
          <ol className="list-inside list-decimal space-y-1.5 text-muted-foreground">
            <li>
              <span className="text-foreground">{t('platformSecurityGuideCertLead')}</span>{' '}
              {t('platformSecurityGuideCertText')}
            </li>
            <li>
              <span className="text-foreground">{t('platformSecurityGuidePasswordLead')}</span>{' '}
              {t('platformSecurityGuidePasswordText')}
            </li>
            <li>
              <span className="text-foreground">{t('platformSecurityGuideCodeLead')}</span>{' '}
              {t('platformSecurityGuideCodeText')}
            </li>
          </ol>
        </div>

        <div>
          <p className="mb-2 font-medium">{t('platformSecurityGuideNewDevice')}</p>
          <p className="text-muted-foreground">
            {t('platformSecurityGuideIssueBefore')}{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
              sudo fd-mtls issue macbook
            </code>{' '}
            {t('platformSecurityGuideIssueMid')}{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">.p12</code>{' '}
            {t('platformSecurityGuideIssueTail')}
          </p>
          <ul className="mt-2 list-inside list-disc space-y-1 text-muted-foreground">
            <li>
              <span className="text-foreground">macOS:</span> {t('platformSecurityGuideMacos')}
            </li>
            <li>
              <span className="text-foreground">iOS:</span> {t('platformSecurityGuideIos')}
            </li>
          </ul>
          <p className="mt-2 text-muted-foreground">
            {t('platformSecurityGuideNoShare')}
            <code className="font-mono text-xs">sudo fd-mtls revoke phone</code>).
          </p>
        </div>

        <div>
          <p className="mb-2 font-medium">{t('platformSecurityTroubleTitle')}</p>
          <div className="space-y-1.5 text-muted-foreground">
            <p>
              <span className="text-foreground">{t('platformSecurityTroubleBlankLead')}</span>{' '}
              {t('platformSecurityTroubleBlankText')}
            </p>
            <p>
              <span className="text-foreground">{t('platformSecurityTroubleCodeLead')}</span>{' '}
              {t('platformSecurityTroubleCodeText')}
            </p>
            <p>
              <span className="text-foreground">{t('platformSecurityTroublePhoneLead')}</span>{' '}
              {t('platformSecurityTroublePhoneText')}
            </p>
            <p>
              <span className="text-foreground">{t('platformSecurityTroubleAllLead')}</span>{' '}
              {t('platformSecurityTroubleAllText')}{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                sudo frostdeploy reset-password
              </code>{' '}
              {t('platformSecurityTroubleAllMid')}{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                sudo fd-mtls issue
              </code>{' '}
              {t('platformSecurityTroubleAllTail')}
            </p>
          </div>
        </div>

        <HelpNote>{t('platformSecurityPortNote')}</HelpNote>
      </CardContent>
    </Card>
  );
}

export default function SecurityPage() {
  const { user, isLoading } = useCurrentUser();
  const platformWide = can(user, 'manage_settings');
  if (isLoading) return null;
  if (!platformWide) return <Navigate to="/account" replace />;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">{t('platformSecurityTitle')}</h2>
        <p className="text-sm text-muted-foreground">{t('platformSecuritySubtitlePlatform')}</p>
      </div>

      {platformWide && (
        <>
          <IpWhitelistSection />
          <MtlsSection />
          {!can(user, 'manage_users') && <AttemptsSection />}
          <AccessGuideSection />
        </>
      )}
    </div>
  );
}
