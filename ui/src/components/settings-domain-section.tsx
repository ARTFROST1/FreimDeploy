import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Globe,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Copy,
  ExternalLink,
  Loader2,
} from 'lucide-react';
import { toast } from 'sonner';
import { copyWithToast } from '@/components/copy-to-clipboard';
import { summarizeDomainMove } from '@/lib/domain-move';
import { mutationErrorText } from '@/lib/mutation-error';
import { fetchSettings, updateSettings, fetchDnsRecords, verifyDns } from '@/api/settings';
import type { DnsRecordsResponse, DnsVerifyResponse } from '@/api/settings';
import { platformAddresses } from '@fd/shared';
import { CardSkeleton } from './settings-card-skeleton';
import {
  Button,
  Input,
  Label,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Separator,
  Skeleton,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

// ---------------------------------------------------------------------------
// Domain section
// ---------------------------------------------------------------------------

const IP_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Что получится из базового домена. Правило общее с сервером (@fd/shared), так
 * что подсказка не может разойтись с тем, какие адреса реально поднимет Caddy.
 */
function DerivedAddresses({ domain }: { domain: string }) {
  const derived = platformAddresses(domain);
  if (!derived) return null;
  return (
    <div className="space-y-1 rounded-md border border-border bg-muted/40 p-2.5 text-xs">
      <p className="text-muted-foreground">{t('platformSettingsDerivedTitle')}</p>
      <p>
        {t('platformSettingsDerivedPanel')} <code className="font-mono">{derived.panel}</code>{' '}
        {t('platformSettingsDerivedPortal')} <code className="font-mono">{derived.portal}</code>{' '}
        {t('platformSettingsDerivedSites')} <code className="font-mono">{derived.site}</code>
      </p>
      <p className="text-muted-foreground">
        {t('platformSettingsDnsNeedBefore')} <code className="font-mono">@</code>{' '}
        {t('platformSettingsDnsNeedMid')} <code className="font-mono">*</code>{' '}
        {t('platformSettingsDnsNeedAfter')}
      </p>
      <p className="text-muted-foreground">{t('platformSettingsDnsFleetHint')}</p>
    </div>
  );
}

export function DomainSection() {
  const queryClient = useQueryClient();
  const { data: settings, isLoading } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });

  const domain = settings?.platform_domain || '';
  const isIp = IP_PATTERN.test(domain);

  const [editing, setEditing] = useState(false);
  const [newDomain, setNewDomain] = useState('');

  const { data: dnsData, isLoading: dnsLoading } = useQuery({
    queryKey: ['dns-records'],
    queryFn: fetchDnsRecords,
    enabled: !!domain && !isIp,
  });

  const updateDomainMutation = useMutation({
    mutationFn: (platform_domain: string) => updateSettings({ platform_domain }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      queryClient.invalidateQueries({ queryKey: ['dns-records'] });
      queryClient.invalidateQueries({ queryKey: ['admin-domain-suggestion'] });

      // Смена домена переселяет панель, портал и адрес каждого сайта, и часть
      // последствий живёт вне базы панели. «Домен обновлён» одинаково звучало
      // и когда всё получилось, и когда удалённому серверу конфиг не доехал —
      // теперь отчёт разбирается в lib/domain-move.ts.
      const summary = data.domainMove ? summarizeDomainMove(data.domainMove) : null;
      if (!summary) toast.success(t('platformSettingsDomainUpdated'));
      else if (summary.tone === 'success') toast.success(summary.title);
      else toast.warning(summary.title, { description: summary.warnings.join(' ') });

      setEditing(false);
      setNewDomain('');
    },
    // Отказ по конфликту адресов (409 PLATFORM_DOMAIN_CONFLICT) несёт список
    // того, что именно мешает, — показать его вместо «не удалось».
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsDomainUpdateFailed'))),
  });

  const [verifyResult, setVerifyResult] = useState<DnsVerifyResponse | null>(null);

  const verifyMutation = useMutation({
    mutationFn: () => verifyDns(domain),
    onSuccess: (data) => setVerifyResult(data),
    /**
     * Два кода этого роута отвечают по-английски (`NOT_CONFIGURED`,
     * `INVALID_DOMAIN`) — их переводим здесь; всё остальное (недоступный
     * резолвер, 403 без права) доезжает текстом сервера.
     */
    onError: (err: Error & { code?: string }) =>
      toast.error(
        err.code === 'INVALID_DOMAIN'
          ? t('platformSettingsDnsNothingToCheck')
          : err.code === 'NOT_CONFIGURED'
            ? t('platformSettingsDomainNotSet')
            : mutationErrorText(err, t('platformSettingsDnsCheckFailed')),
      ),
  });

  const handleSaveDomain = () => {
    const val = newDomain.trim();
    if (!val) return;
    setVerifyResult(null);
    updateDomainMutation.mutate(val);
  };

  if (isLoading) return <CardSkeleton />;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Globe className="size-4" />
          {t('platformSettingsPlatformDomainTitle')}
        </CardTitle>
        <CardDescription>{t('platformSettingsPlatformDomainHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {/* Current domain display */}
        {isIp && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              {t('platformSettingsUsingIp')}{' '}
              <code className="font-mono font-medium text-foreground">{domain}</code>
            </span>
          </div>
        )}

        {!isIp && domain && !editing && (
          <div className="flex items-center gap-3">
            <code className="flex-1 rounded-md border border-input bg-muted/50 px-3 py-2 text-sm font-mono">
              {domain}
            </code>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setEditing(true);
                setNewDomain(domain);
              }}
            >
              {t('platformSettingsEdit')}
            </Button>
          </div>
        )}

        {/* Domain edit / add form */}
        {(editing || isIp) && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="domain-input">
                {isIp ? t('platformSettingsAddDomain') : t('platformSettingsPlatformDomainTitle')}
              </Label>
              <div className="flex gap-2">
                {/* Апексный плейсхолдер: поддомен здесь уводит сайты проектов
                    на третий уровень (QA F-08). */}
                <Input
                  id="domain-input"
                  type="text"
                  placeholder={t('platformSettingsDomainPlaceholder')}
                  value={newDomain}
                  onChange={(e) => setNewDomain(e.target.value)}
                  autoFocus
                />
                <Button
                  size="sm"
                  disabled={!newDomain.trim() || updateDomainMutation.isPending}
                  onClick={handleSaveDomain}
                >
                  {updateDomainMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                  {isIp ? t('platformSettingsAddDomain') : t('platformSettingsUpdate')}
                </Button>
                {!isIp && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setEditing(false);
                      setNewDomain('');
                    }}
                  >
                    {t('commonCancel')}
                  </Button>
                )}
              </div>
              {/* Те же три адреса, что показывает мастер настройки: смена
                  базового домена переселяет и панель, и портал, и все сайты. */}
              <DerivedAddresses domain={newDomain} />
            </div>
          </div>
        )}

        {/* DNS records */}
        {!isIp && domain && (
          <DnsRecordsCard
            dnsData={dnsData ?? null}
            dnsLoading={dnsLoading}
            verifyResult={verifyResult}
            verifyMutation={verifyMutation}
          />
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// DNS records card
// ---------------------------------------------------------------------------

function DnsRecordsCard({
  dnsData,
  dnsLoading,
  verifyResult,
  verifyMutation,
}: {
  dnsData: DnsRecordsResponse | null;
  dnsLoading: boolean;
  verifyResult: DnsVerifyResponse | null;
  verifyMutation: ReturnType<typeof useMutation<DnsVerifyResponse, Error, void>>;
}) {
  // ROADMAP §6.20б: DNS-записи копируют РОВНО тогда, когда домена ещё нет, —
  // то есть с большой вероятностью по plain HTTP, где `navigator.clipboard`
  // не существует вовсе. Раньше кнопка бросала TypeError, а тост «Скопировано»
  // рисовался следующей строкой безусловно.
  const copyValue = (value: string) => void copyWithToast(value);

  if (dnsLoading) {
    // Скелетон формы будущей таблицы, а не строка «Загрузка DNS-записей…»:
    // такой же приём на всех остальных экранах панели, и он не сдвигает вёрстку
    // при появлении данных.
    return (
      <div className="space-y-4">
        <Separator />
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  if (!dnsData) return null;

  if (dnsData.isDirect) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <ExternalLink className="h-4 w-4 shrink-0" />
        <span>{t('platformSettingsDnsNotNeeded')}</span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Separator />
      <div>
        <h4 className="text-sm font-medium mb-3">{t('platformSettingsDnsRecords')}</h4>
        {/* Раньше здесь стоял только `overflow-x-auto` с комментарием
            «прокрутка обязательна» — живой прогон волны perf-mobile
            (2026-09-07, 375px) показал, что это неправда: пять колонок
            всё равно обрезались рамкой, и владелец получал горизонтальный
            скролл ВНУТРИ вертикально скроллящейся страницы — тот самый
            паттерн, который перестройка убирает везде. Ниже `md` — те же
            записи карточками `Card`, таблица остаётся как была для `md` и
            выше (там пяти колонкам хватает места без скролла). */}
        <div className="hidden overflow-x-auto rounded-md border md:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                  {t('platformSettingsDnsColType')}
                </th>
                <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                  {t('platformSettingsDnsColName')}
                </th>
                <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                  {t('platformSettingsDnsColValue')}
                </th>
                <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                  {t('platformSettingsDnsColDescription')}
                </th>
                <th className="px-3 py-2 w-10" />
              </tr>
            </thead>
            <tbody>
              {dnsData.records.map((rec, i) => (
                <tr key={i} className="border-b last:border-0">
                  <td className="px-3 py-2 font-mono text-xs">{rec.type}</td>
                  <td className="px-3 py-2 font-mono text-xs">{rec.name}</td>
                  <td className="px-3 py-2 font-mono text-xs break-all">{rec.value}</td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">{rec.description}</td>
                  <td className="px-3 py-2">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={ru.platformSettingsDnsCopyAria(rec.type, rec.name)}
                      onClick={() => copyValue(rec.value)}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-2 md:hidden">
          {dnsData.records.map((rec, i) => (
            <Card key={i} className="flex items-start justify-between gap-2 p-3">
              <div className="min-w-0">
                <p className="font-mono text-xs font-medium">
                  {rec.type} <span className="text-muted-foreground">{rec.name}</span>
                </p>
                <p className="mt-1 break-all font-mono text-xs">{rec.value}</p>
                <p className="mt-1 text-xs text-muted-foreground">{rec.description}</p>
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0"
                aria-label={ru.platformSettingsDnsCopyAria(rec.type, rec.name)}
                onClick={() => copyValue(rec.value)}
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </Card>
          ))}
        </div>
      </div>

      {/* DNS verification */}
      <div className="flex items-center gap-3">
        <Button
          variant="outline"
          size="sm"
          disabled={verifyMutation.isPending}
          onClick={() => verifyMutation.mutate()}
        >
          {verifyMutation.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="h-4 w-4" />
          )}
          {t('platformSettingsDnsVerify')}
        </Button>

        {verifyResult && (
          <div className="flex items-center gap-2 text-sm">
            {verifyResult.verified ? (
              <>
                <CheckCircle2 className="h-4 w-4 text-status-success" />
                <span className="text-status-success">{t('platformSettingsDnsOk')}</span>
              </>
            ) : (
              <>
                <AlertCircle className="h-4 w-4 text-status-error" />
                <span className="text-status-error">
                  {t('platformSettingsDnsBad')}
                  {verifyResult.actualIp
                    ? ru.platformSettingsDnsBadDetail(verifyResult.actualIp, verifyResult.serverIp)
                    : ''}
                </span>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
