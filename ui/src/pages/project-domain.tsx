import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Globe,
  ExternalLink,
  Trash2,
  Loader2,
  RefreshCw,
  Copy,
  AlertCircle,
  AlertTriangle,
  Lock,
  CornerDownRight,
  Check,
  Circle,
  ChevronDown,
  X,
  Minus,
  Plus,
} from 'lucide-react';
import {
  dnsRecordsFor,
  isApexDomain,
  registrableDomain,
  DEFAULT_REDIRECT_STATUS,
  REDIRECT_STATUS_OPTIONS,
  isPermanentRedirect,
  type DnsRecord,
} from '@fd/shared';
import {
  fetchProject,
  setProjectDomain,
  removeProjectDomain,
  fetchProjectAddresses,
  setDomainRedirect,
  verifyProjectDns,
  fetchProjectCertificates,
  type CustomDomain,
  type DomainCheck,
  type DomainReadiness,
} from '@/api/projects';
import type { CertificateInfo } from '@fd/shared';
import { certificateStatus } from '@/lib/certificate-status';
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Button,
  Input,
  Label,
  Badge,
  Alert,
  AlertDescription,
  Skeleton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@fd/uikit';
import { confirmAction } from '@/components/confirm-dialog';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { domainStatus, type DomainStatusSummary } from '@/lib/domain-status';
import { planDomainAttach } from '@/lib/domain-attach';
import { serviceAddressRows } from '@/lib/service-addresses';
import { mutationErrorText } from '@/lib/mutation-error';
import { cn } from '@/lib/utils';
import { ru, t } from '@/i18n';

function isValidDomain(value: string): boolean {
  return /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(
    value,
  );
}

function copyValue(value: string) {
  void copyWithToast(value);
}

/** «Отдаёт сайт» как значение выпадающего списка — null туда не положить. */
const SERVES = '__serves__';

function DomainLink({ domain }: { domain: string }) {
  return (
    <a
      href={`https://${domain}`}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 font-mono text-sm font-medium text-link hover:underline"
    >
      {domain}
      <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
    </a>
  );
}

/** Значение с кнопкой копирования — то, что переносят к регистратору руками. */
function CopyValue({ value, className }: { value: string; className?: string }) {
  return (
    <button
      type="button"
      onClick={() => copyValue(value)}
      title={t('projectsDomainCopy')}
      className={`group inline-flex max-w-full items-center gap-1.5 rounded px-1 py-0.5 font-mono text-xs hover:bg-muted ${className ?? ''}`}
    >
      <span className="truncate">{value}</span>
      <Copy className="h-3 w-3 shrink-0 text-muted-foreground group-hover:text-foreground" />
    </button>
  );
}

/**
 * Точные записи для регистратора (QA F-38).
 *
 * Раньше здесь были поле и кнопка «добавить» — какая запись нужна, на какой
 * адрес и что делать с `www`, владелец должен был догадаться сам. Записи
 * считаются тем же правилом, что и на сервере (`dnsRecordsFor` в @fd/shared),
 * так что показанное и применённое разъехаться не могут.
 */
function DnsRecordsTable({ records }: { records: DnsRecord[] }) {
  if (records.length === 0) return null;
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full text-left text-xs">
        <thead className="bg-muted/50 text-muted-foreground">
          <tr>
            <th className="px-2.5 py-1.5 font-medium">{t('projectsDomainRecordType')}</th>
            <th className="px-2.5 py-1.5 font-medium">{t('projectsDomainRecordName')}</th>
            <th className="px-2.5 py-1.5 font-medium">{t('projectsDomainRecordValue')}</th>
          </tr>
        </thead>
        <tbody>
          {records.map((record) => (
            <tr key={record.host} className="border-t border-border align-top">
              <td className="px-2.5 py-1.5 font-mono">{record.type}</td>
              <td className="px-2.5 py-1.5">
                <CopyValue value={record.name} />
              </td>
              <td className="px-2.5 py-1.5">
                <CopyValue value={record.value} />
                <p className="px-1 pt-0.5 text-micro leading-tight text-muted-foreground">
                  {record.purpose}
                  {record.optional && t('projectsDomainRecordOptional')}
                </p>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const CHECK_ICONS = {
  // Все четыре — СОСТОЯНИЕ проверки, поэтому шкала `--status-*` целиком:
  // «сертификат не выпустился» это не разрушающее действие. До волны 4 успех
  // брал палитру (`emerald-500`), а отказ — `--destructive`, то есть в тёмной
  // теме крестик рисовался бордовой заливкой #7f1d1d поверх тёмной карточки.
  ok: <Check className="h-3.5 w-3.5 text-status-success" />,
  pending: <Circle className="h-3.5 w-3.5 animate-pulse text-status-warning" />,
  failed: <X className="h-3.5 w-3.5 text-status-error" />,
  skipped: <Minus className="h-3.5 w-3.5 text-muted-foreground" />,
} as const;

function CheckRow({ label, check }: { label: string; check: DomainCheck }) {
  return (
    <li className="flex items-start gap-2">
      <span className="pt-0.5">{CHECK_ICONS[check.state]}</span>
      <span className="text-xs">
        <span className="font-medium text-foreground">{label}</span>
        <span className="text-muted-foreground"> — {check.detail}</span>
      </span>
    </li>
  );
}

/**
 * Три состояния вместо одного (QA F-39). «DNS подтверждён» читалось как
 * «готово», хотя сертификата в этот момент могло ещё не быть — и владелец
 * попадал на неработающий сайт сразу после зелёного ответа проверки.
 *
 * F-45: панель уехала внутрь раскрывающегося блока. В свёрнутой строке от неё
 * остаётся один бейдж (`domainStatus`), а сами три состояния — здесь, целиком.
 */
function ReadinessPanel({ readiness }: { readiness: DomainReadiness }) {
  return (
    <div className="space-y-1.5 rounded-md border border-border bg-muted/30 px-3 py-2">
      <ul className="space-y-1">
        <CheckRow label={t('projectsDomainCheckDns')} check={readiness.dns} />
        <CheckRow label={t('projectsDomainCheckCertificate')} check={readiness.certificate} />
        <CheckRow label={t('projectsDomainCheckHttps')} check={readiness.https} />
      </ul>
      {!readiness.ready && (
        <p className="text-micro text-muted-foreground">{t('projectsDomainReadyNote')}</p>
      )}
    </div>
  );
}

const STATUS_BADGE_VARIANT = {
  ok: 'secondary',
  attention: 'destructive',
  unknown: 'outline',
} as const;

function DomainStatusBadge({ status }: { status: DomainStatusSummary }) {
  return (
    <Badge variant={STATUS_BADGE_VARIANT[status.tone]} className="text-micro font-medium">
      {status.label}
    </Badge>
  );
}

/**
 * «Сертификат» блок (task П5, ROADMAP §3.3): живой TLS-хендшейк с самим
 * доменом, независимо от `readiness.certificate` внутри разворачивающейся
 * панели ниже — та требует ручного нажатия «Проверить» и часть более
 * широкой трёхшаговой проверки готовности (F-39); эта живёт своей жизнью
 * (кэш час на панели) и видна сразу, без разворачивания строки.
 */
const CERT_BADGE_VARIANT = {
  ok: 'secondary',
  warning: 'outline',
  error: 'destructive',
} as const;

function CertificateBadge({ cert }: { cert: CertificateInfo | undefined }) {
  if (!cert) return null;
  const status = certificateStatus(cert);
  return (
    <Badge
      variant={CERT_BADGE_VARIANT[status.tone]}
      className={cn(
        'gap-1 text-micro font-medium',
        status.tone === 'warning' && 'border-status-warning text-status-warning',
      )}
    >
      <Lock className="h-2.5 w-2.5" />
      {status.label}
    </Badge>
  );
}

/**
 * Постоянный редирект кэшируется браузером, и вернуть посетителей потом нечем
 * (QA F-43). Предупреждение стоит рядом с выбором, а не в справке: увидеть его
 * надо ровно в тот момент, когда выбирают.
 */
function PermanentRedirectWarning() {
  return (
    <p className="flex items-start gap-1.5 pl-1 text-micro leading-tight text-status-warning">
      <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
      <span>{t('projectsDomainPermanentWarning')}</span>
    </p>
  );
}

/**
 * Serve or redirect, for one domain. Only addresses the project already answers
 * on are offered as targets — an arbitrary one would turn the panel into an open
 * redirector, and a typo would quietly send a live site somewhere nobody owns.
 */
function RedirectControl({
  row,
  targets,
  disabled,
  onChange,
}: {
  row: CustomDomain;
  targets: string[];
  disabled: boolean;
  onChange: (next: { domain: string; redirectTo: string | null; redirectStatus: number }) => void;
}) {
  if (targets.length === 0) return null;

  return (
    <div className="space-y-1.5">
      <p className="pl-1 text-micro font-medium uppercase tracking-wide text-muted-foreground">
        {t('projectsDomainRoleTitle')}
      </p>
      <div className="flex flex-wrap items-center gap-2 pl-1">
        <Select
          value={row.redirectTo ?? SERVES}
          disabled={disabled}
          onValueChange={(value) =>
            onChange({
              domain: row.domain,
              redirectTo: value === SERVES ? null : value,
              redirectStatus: row.redirectStatus,
            })
          }
        >
          <SelectTrigger className="h-8 w-[280px] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={SERVES}>{t('projectsDomainServes')}</SelectItem>
            {targets.map((target) => (
              <SelectItem key={target} value={target}>
                {ru.projectsDomainRedirectTo(target)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {row.redirectTo && (
          <Select
            value={String(row.redirectStatus)}
            disabled={disabled}
            onValueChange={(value) =>
              onChange({
                domain: row.domain,
                redirectTo: row.redirectTo,
                redirectStatus: Number(value),
              })
            }
          >
            <SelectTrigger className="h-8 w-[220px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {REDIRECT_STATUS_OPTIONS.map((status) => (
                <SelectItem key={status.value} value={String(status.value)}>
                  {status.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      {row.redirectTo && isPermanentRedirect(row.redirectStatus) && <PermanentRedirectWarning />}
    </div>
  );
}

/**
 * `www` — одна тема, а не две (QA F-44).
 *
 * Строка `www` в таблице записей и кнопка «добавить www» — разные вещи: первая
 * говорит, какую запись завести у регистратора под адрес, который сервер и так
 * разворачивает сам; вторая привязывает `www` самостоятельным доменом со своими
 * настройками. Поданные как две плоские детали одного экрана, они читались как
 * одно и то же, и владелец видел `www` дважды, не понимая, сделал он уже
 * что-нибудь или нет.
 *
 * Разведены не разнесением по экрану, а наоборот — сведением в один блок, где
 * сказано, что происходит само и что добавляет кнопка. Блок стоит сразу под
 * таблицей записей, то есть ровно там, где `www` впервые попадается на глаза.
 */
function WwwBlock({
  apex,
  attached,
  pending,
  onAttach,
}: {
  apex: string;
  attached: boolean;
  pending: boolean;
  onAttach: () => void;
}) {
  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/30 px-3 py-2.5">
      <p className="font-mono text-xs font-medium">www.{apex}</p>
      {attached ? (
        <p className="text-micro leading-relaxed text-muted-foreground">
          {ru.projectsDomainWwwAttached(apex)}
        </p>
      ) : (
        <>
          {/* `www` внутри <code> — имя DNS-записи, значение: остаётся здесь. */}
          <p className="text-micro leading-relaxed text-muted-foreground">
            {ru.projectsDomainWwwAutoPrefix(apex)} <code className="font-mono">www</code>
            {t('projectsDomainWwwAutoSuffix')}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5"
              disabled={pending}
              onClick={onAttach}
            >
              {pending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Plus className="h-3.5 w-3.5" />
              )}
              {t('projectsDomainWwwAttachButton')}
            </Button>
            <span className="text-micro text-muted-foreground">
              {ru.projectsDomainWwwAttachHint(apex)}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Одна строка списка (QA F-45).
 *
 * Свёрнутая — имя, состояние, два действия; ровно то, что у Vercel. Всё
 * остальное (три состояния проверки, редирект, записи для регистратора, `www`,
 * отвязка) живёт внутри и разворачивается по требованию. Разворачивается само,
 * когда с доменом что-то не так: прятать причину за лишним кликом ровно тогда,
 * когда она нужна, — это та же перегородка, только новая.
 */
function DomainRow({
  row,
  primary,
  serverIp,
  targets,
  readiness,
  sslStatus,
  cert,
  wwwAttached,
  verifying,
  redirectPending,
  wwwPending,
  removing,
  open,
  onToggle,
  onVerify,
  onRedirect,
  onAttachWww,
  onRemove,
}: {
  row: CustomDomain;
  primary: boolean;
  serverIp: string;
  targets: string[];
  readiness: DomainReadiness | undefined;
  sslStatus: string | undefined;
  cert: CertificateInfo | undefined;
  wwwAttached: boolean;
  verifying: boolean;
  redirectPending: boolean;
  wwwPending: boolean;
  removing: boolean;
  open: boolean;
  onToggle: () => void;
  onVerify: () => void;
  onRedirect: (next: { domain: string; redirectTo: string | null; redirectStatus: number }) => void;
  onAttachWww: () => void;
  onRemove: () => void;
}) {
  const status = domainStatus({ readiness, sslStatus });
  const records = serverIp ? dnsRecordsFor(row.domain, serverIp) : [];

  return (
    <li className="px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <DomainLink domain={row.domain} />
          <DomainStatusBadge status={status} />
          <CertificateBadge cert={cert} />
          {primary && (
            <Badge variant="secondary" className="text-micro">
              {t('projectsDomainPrimaryBadge')}
            </Badge>
          )}
          {row.redirectTo && (
            <Badge variant="outline" className="gap-1 text-micro">
              <CornerDownRight className="h-3 w-3" />
              {row.redirectStatus} → {row.redirectTo}
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={onVerify}
            disabled={verifying}
          >
            {verifying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {t('projectsDomainVerify')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5"
            onClick={onToggle}
            aria-expanded={open}
          >
            {t('projectsDomainSetup')}
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')} />
          </Button>
        </div>
      </div>

      {open && (
        <div className="space-y-3 pt-3">
          {readiness ? (
            <ReadinessPanel readiness={readiness} />
          ) : (
            <p className="text-micro text-muted-foreground">{t('projectsDomainNotMeasured')}</p>
          )}

          <RedirectControl
            row={row}
            targets={targets}
            disabled={redirectPending}
            onChange={onRedirect}
          />

          <div className="space-y-2">
            <p className="pl-1 text-micro font-medium uppercase tracking-wide text-muted-foreground">
              {t('projectsDomainRegistrarRecords')}
            </p>
            <DnsRecordsTable records={records} />
            {isApexDomain(row.domain) && (
              <WwwBlock
                apex={row.domain}
                attached={wwwAttached}
                pending={wwwPending}
                onAttach={onAttachWww}
              />
            )}
          </div>

          <div className="pt-0.5">
            <Button
              variant="ghost"
              size="sm"
              className="gap-1.5 text-destructive-text hover:text-destructive-text"
              onClick={onRemove}
              disabled={removing}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t('projectsDomainDetach')}
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * Диалог добавления (QA F-45), по образцу Vercel «Add Domains».
 *
 * Поле внизу списка держало добавление и настройку в одной плоскости с уже
 * привязанными доменами: экран рос вниз, и что на нём делать первым, было
 * непонятно. Модальное окно отделяет «завожу новый» от «смотрю на имеющиеся» —
 * и заодно даёт место сказать про редирект в тот момент, когда домен заводят,
 * а не после.
 */
function AddDomainDialog({
  open,
  onOpenChange,
  serverIp,
  targets,
  attachedNames,
  pending,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  serverIp: string;
  targets: string[];
  attachedNames: Set<string>;
  pending: boolean;
  onSubmit: (input: { domain: string; redirectTo: string | null; redirectStatus: number }) => void;
}) {
  const [domain, setDomain] = useState('');
  const [mode, setMode] = useState<'serve' | 'redirect'>('serve');
  const [redirectTo, setRedirectTo] = useState<string>(targets[0] ?? '');
  const [redirectStatus, setRedirectStatus] = useState<number>(DEFAULT_REDIRECT_STATUS);

  // Закрытое окно возвращается к исходному виду, а не к недопечатанному
  // прошлому разу — и умолчание кода редиректа встаёт заново (F-43).
  const defaultTarget = targets[0] ?? '';
  useEffect(() => {
    if (open) return;
    setDomain('');
    setMode('serve');
    setRedirectTo(defaultTarget);
    setRedirectStatus(DEFAULT_REDIRECT_STATUS);
  }, [open, defaultTarget]);

  const typed = domain.trim().toLowerCase();
  const valid = isValidDomain(typed);
  const already = attachedNames.has(typed);
  const records = valid && serverIp ? dnsRecordsFor(typed, serverIp) : [];

  function submit() {
    if (!valid) {
      toast.error(t('projectsDomainInvalidFormat'));
      return;
    }
    onSubmit({
      domain: typed,
      redirectTo: mode === 'redirect' ? redirectTo : null,
      redirectStatus,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('projectsDomainAddTitle')}</DialogTitle>
          <DialogDescription>{t('projectsDomainAddDescription')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          <div className="space-y-1.5">
            <Label htmlFor="new-domain">{t('projectsDomainFieldDomain')}</Label>
            <Input
              id="new-domain"
              value={domain}
              autoFocus
              placeholder="example.com"
              onChange={(e) => setDomain(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && valid && !already && !pending) submit();
              }}
            />
            {typed && !valid && (
              <p className="text-micro text-destructive-text">{t('projectsDomainTypo')}</p>
            )}
            {already && (
              <p className="text-micro text-destructive-text">
                {t('projectsDomainAlreadyAttached')}
              </p>
            )}
          </div>

          {targets.length > 0 && (
            <fieldset className="space-y-2">
              <legend className="pb-1 text-xs font-medium text-muted-foreground">
                {t('projectsDomainModeLegend')}
              </legend>

              <label className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="domain-mode"
                  className="mt-0.5 h-4 w-4 border-input accent-primary"
                  checked={mode === 'serve'}
                  onChange={() => setMode('serve')}
                />
                <span>
                  {t('projectsDomainModeServe')}
                  <span className="block text-micro text-muted-foreground">
                    {t('projectsDomainModeServeHint')}
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="domain-mode"
                  className="mt-0.5 h-4 w-4 border-input accent-primary"
                  checked={mode === 'redirect'}
                  onChange={() => setMode('redirect')}
                />
                <span>
                  {t('projectsDomainModeRedirect')}
                  <span className="block text-micro text-muted-foreground">
                    {t('projectsDomainModeRedirectHint')}
                  </span>
                </span>
              </label>

              {mode === 'redirect' && (
                <div className="space-y-2 pl-6 pt-1">
                  <Select value={redirectTo} onValueChange={setRedirectTo}>
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder={t('projectsDomainRedirectTargetPlaceholder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {targets.map((target) => (
                        <SelectItem key={target} value={target}>
                          {target}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    value={String(redirectStatus)}
                    onValueChange={(value) => setRedirectStatus(Number(value))}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {REDIRECT_STATUS_OPTIONS.map((status) => (
                        <SelectItem key={status.value} value={String(status.value)}>
                          {status.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {isPermanentRedirect(redirectStatus) && <PermanentRedirectWarning />}
                </div>
              )}
            </fieldset>
          )}

          {/* Записи показываются, пока человек ещё печатает: к регистратору идти
              с ними, а не гадать, что понадобится. */}
          {records.length > 0 && !already && (
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">
                {ru.projectsDomainRegistrarFor(registrableDomain(typed))}
              </p>
              <DnsRecordsTable records={records} />
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            {t('commonCancel')}
          </Button>
          <Button onClick={submit} disabled={!valid || already || pending}>
            {pending && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('projectsDomainAddTitle')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function ProjectDomainPage() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();

  const [addOpen, setAddOpen] = useState(false);
  const [readiness, setReadiness] = useState<Record<string, DomainReadiness>>({});
  /** Решение владельца по конкретной строке; без него действует автораскрытие. */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const { data: project, isLoading: projectLoading } = useQuery({
    queryKey: ['project', id],
    queryFn: () => fetchProject(id!),
    enabled: !!id,
  });

  const { data: addresses, isLoading: addressesLoading } = useQuery({
    queryKey: ['project-addresses', id],
    queryFn: () => fetchProjectAddresses(id!),
    enabled: !!id,
  });

  // Task П5: живой TLS-бейдж на каждый привязанный домен. Своя ручка, не
  // блокирует рендер списка доменов — приходит вторым проходом и просто
  // подставляется в уже отрисованные строки.
  const { data: certificates } = useQuery({
    queryKey: ['certificates', id],
    queryFn: () => fetchProjectCertificates(id!),
    enabled: !!id,
  });
  const certByDomain = new Map((certificates?.certificates ?? []).map((c) => [c.domain, c]));

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['project', id] });
    queryClient.invalidateQueries({ queryKey: ['project-addresses', id] });
  };

  /**
   * Привязка и настройка одним действием: диалог спрашивает про редирект в тот
   * же момент, что и про имя. Сколько это запросов — решает
   * `planDomainAttach` (ui/src/lib/domain-attach.ts, ROADMAP §3.4): домен,
   * который отдаёт сайт, привязывается как раньше, а redirect-only домен
   * заводится одним `PATCH` — без секунды обслуживания на имени, которое
   * обслуживать не собирались, и без записи в `projects.domain`.
   */
  const addMutation = useMutation({
    mutationFn: async (input: {
      domain: string;
      redirectTo: string | null;
      redirectStatus: number;
    }) => {
      const plan = planDomainAttach(input);
      if (plan.attach) await setProjectDomain(id!, input.domain);
      if (plan.redirect) {
        await setDomainRedirect(id!, { domain: input.domain, ...plan.redirect });
      }
    },
    onSuccess: () => {
      refresh();
      setAddOpen(false);
      toast.success(t('projectsDomainAdded'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsDomainAddFailed'))),
  });

  /**
   * `www` самостоятельным доменом (QA F-40, F-44).
   *
   * Не то же самое, что строка `www` в таблице записей: та — DNS под маршрут,
   * который сервер разворачивает сам. Эта кнопка заводит `www` отдельным
   * доменом со своими настройками; автоматический разворот для него после этого
   * не действует, потому что явный маршрут терминальный и рендерится первым.
   * Редирект на апекс ставится сразу — иначе привязка молча поменяла бы
   * поведение адреса, который до неё работал.
   */
  const addWwwMutation = useMutation({
    mutationFn: async (apex: string) => {
      await setProjectDomain(id!, `www.${apex}`);
      await setDomainRedirect(id!, {
        domain: `www.${apex}`,
        redirectTo: apex,
        redirectStatus: DEFAULT_REDIRECT_STATUS,
      });
    },
    onSuccess: (_data, apex) => {
      refresh();
      toast.success(ru.projectsDomainWwwAttachedToast(apex));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsDomainWwwFailed'))),
  });

  const removeMutation = useMutation({
    mutationFn: (domain: string) => removeProjectDomain(id!, domain),
    onSuccess: () => {
      refresh();
      toast.success(t('projectsDomainRemoved'));
    },
    /**
     * Инвариант 12, и здесь заглушка была не просто бедной, а обратной по
     * смыслу: главный отказ этого роута — `CADDY_ERROR` «Домен отвязан, но
     * конфиг не применился — он пока продолжает отвечать». Панель на это
     * говорила «Не удалось отвязать домен», то есть ровно противоположное
     * тому, что произошло: строка из базы ушла, а адрес живой.
     */
    onError: (err) => toast.error(mutationErrorText(err, t('projectsDomainRemoveFailed'))),
  });

  /**
   * QA F-5 / ROADMAP §3.24c: спрашиваем императивно. Состояние `pendingRemoval`
   * держало не решение, а АРГУМЕНТ (какой из доменов отвязывают) — и его
   * приходилось гасить в `onSuccess` мутации, то есть решение пользователя и
   * жизненный цикл запроса были связаны одной переменной. Теперь имя домена
   * живёт в замыкании обработчика.
   *
   * Заодно ушёл набор текста: диалог стоял с умолчанием `requireTyping`, то
   * есть требовал напечатать «Отвязать». AUDIT T3.6 называет ровно этот случай
   * обратимым («unlinking a re-addable domain») — домен добавляется обратно
   * той же кнопкой, и адрес платформы продолжает работать всё это время.
   */
  const askRemove = async (domain: string) => {
    const confirmed = await confirmAction({
      title: t('projectsDomainRemoveTitle'),
      description: ru.projectsDomainRemoveDescription(domain),
      confirmText: t('projectsDomainRemoveConfirm'),
    });
    if (!confirmed) return;
    removeMutation.mutate(domain);
  };

  const redirectMutation = useMutation({
    mutationFn: (body: { domain: string; redirectTo: string | null; redirectStatus: number }) =>
      setDomainRedirect(id!, body),
    onSuccess: (_data, body) => {
      refresh();
      toast.success(
        body.redirectTo ? t('projectsDomainRedirectSaved') : t('projectsDomainRedirectCleared'),
      );
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsDomainRedirectFailed'))),
  });

  // Checks the domain it was given, not the primary one: with several domains
  // per project every button used to report on the same name. The result is
  // kept per domain and rendered as three separate states (F-39) rather than
  // collapsed into one toast that says "готово".
  const verifyMutation = useMutation({
    mutationFn: (domain: string) => verifyProjectDns(id!, domain),
    onSuccess: (data, domain) => {
      refresh();
      setReadiness((prev) => ({ ...prev, [domain]: data.readiness }));
      toast[data.readiness.ready ? 'success' : 'info'](
        data.readiness.ready
          ? ru.projectsDomainVerifyReady(domain)
          : ru.projectsDomainVerifyNotReady(domain),
      );
    },
    onError: (err) => toast.error(mutationErrorText(err, t('projectsDomainVerifyFailed'))),
  });

  if (projectLoading || addressesLoading) {
    return (
      <div className="max-w-2xl space-y-4">
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }
  if (!project || !addresses) return null;

  const attachedNames = new Set(addresses.custom.map((row) => row.domain));
  // Адреса остальных сервисов (§9.3) — правило в ui/src/lib/service-addresses.ts.
  const serviceRows = serviceAddressRows(addresses);

  return (
    <div className="max-w-2xl space-y-6">
      {/* ── Platform address: derived, permanent, not editable ────────── */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Lock className="h-5 w-5" />
            <CardTitle>{t('projectsDomainPlatformTitle')}</CardTitle>
          </div>
          <CardDescription>{t('projectsDomainPlatformDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {addresses.platform ? (
            <>
              <div className="flex items-center justify-between gap-3">
                <DomainLink domain={addresses.platform} />
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={ru.projectsDomainCopyAddress(addresses.platform)}
                  onClick={() => copyValue(addresses.platform!)}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </div>

              {addresses.platformReachable === false && (
                <Alert variant="warning">
                  <AlertCircle className="h-4 w-4" />
                  <AlertDescription className="space-y-1">
                    <p>{t('projectsDomainWildcardMissing')}</p>
                    {/* `*` и IP сервера — значения записи, а не подписи. */}
                    <p className="text-xs">
                      {t('projectsDomainWildcardHintPrefix')} <code className="font-mono">*</code> →{' '}
                      <code className="font-mono">{addresses.serverIp}</code>
                      {t('projectsDomainWildcardHintSuffix')}
                    </p>
                  </AlertDescription>
                </Alert>
              )}

              {/* ROADMAP §9.3: у каждого остального web/static-сервиса свой
                  адрес под тем же доменом платформы. Раньше такой сервис не
                  отвечал нигде, пока владелец не купит ему домен. */}
              {serviceRows.length > 0 && (
                <div className="space-y-2 border-t border-border pt-3">
                  <p className="text-xs text-muted-foreground">
                    {t('projectsDomainServiceAddresses')}
                  </p>
                  <ul className="space-y-2">
                    {serviceRows.map((row) => (
                      <li key={row.service} className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-micro text-muted-foreground">
                            {row.service}
                          </span>
                          <DomainLink domain={row.address} />
                          {!row.derived && (
                            <span className="shrink-0 text-micro text-muted-foreground">
                              {t('projectsDomainServiceOwnDomain')}
                            </span>
                          )}
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={ru.projectsDomainCopyAddress(row.address)}
                          onClick={() => copyValue(row.address)}
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t('projectsDomainPlatformMissing')}</p>
          )}
        </CardContent>
      </Card>

      {/* ── Custom domains: added and removed by hand ─────────────────── */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Globe className="h-5 w-5" />
              <CardTitle>{t('projectsDomainCustomTitle')}</CardTitle>
            </div>
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <Plus className="h-4 w-4" />
              {t('projectsDomainAddTitle')}
            </Button>
          </div>
          <CardDescription>{t('projectsDomainCustomDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {addresses.custom.length > 0 ? (
            <ul className="divide-y divide-border rounded-md border border-border">
              {addresses.custom.map((row, index) => {
                const status = domainStatus({
                  readiness: readiness[row.domain],
                  sslStatus: project.domains?.find((d) => d.domain === row.domain)?.sslStatus,
                });
                return (
                  <DomainRow
                    key={row.domain}
                    row={row}
                    primary={index === 0 && !row.redirectTo}
                    serverIp={addresses.serverIp}
                    targets={addresses.all.filter((a) => a !== row.domain)}
                    readiness={readiness[row.domain]}
                    sslStatus={project.domains?.find((d) => d.domain === row.domain)?.sslStatus}
                    cert={certByDomain.get(row.domain)}
                    wwwAttached={attachedNames.has(`www.${row.domain}`)}
                    verifying={verifyMutation.isPending && verifyMutation.variables === row.domain}
                    redirectPending={redirectMutation.isPending}
                    wwwPending={addWwwMutation.isPending && addWwwMutation.variables === row.domain}
                    removing={removeMutation.isPending}
                    open={expanded[row.domain] ?? status.expand}
                    onToggle={() =>
                      setExpanded((prev) => ({
                        ...prev,
                        [row.domain]: !(prev[row.domain] ?? status.expand),
                      }))
                    }
                    onVerify={() => verifyMutation.mutate(row.domain)}
                    onRedirect={(next) => redirectMutation.mutate(next)}
                    onAttachWww={() => addWwwMutation.mutate(row.domain)}
                    onRemove={() => void askRemove(row.domain)}
                  />
                );
              })}
            </ul>
          ) : (
            /* Канонический вид пустого состояния панели — тот же блок, что в
               `project-deploys.tsx` и `EmptyRow` на `backups.tsx`. Пунктирная
               рамка была единственной на всю панель. */
            <div className="flex flex-col items-center gap-3 py-10 text-center text-muted-foreground">
              <Globe className="h-10 w-10 opacity-20" />
              <div>
                <p className="font-medium">{t('projectsDomainCustomEmpty')}</p>
                <p className="mt-1 text-xs">{t('projectsDomainCustomEmptyHint')}</p>
              </div>
            </div>
          )}

          <p className="text-xs text-muted-foreground">{t('projectsDomainPlatformSpaceNote')}</p>
        </CardContent>
      </Card>

      <AddDomainDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        serverIp={addresses.serverIp}
        targets={addresses.all}
        attachedNames={attachedNames}
        pending={addMutation.isPending}
        onSubmit={(input) => addMutation.mutate(input)}
      />
    </div>
  );
}
