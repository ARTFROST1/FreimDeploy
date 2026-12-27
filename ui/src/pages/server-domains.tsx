import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, Globe } from 'lucide-react';
import { toast } from 'sonner';
import { suggestServerZone } from '@fd/shared';

import {
  applyServerCaddy,
  checkServerDomain,
  updateServerPlatformDomain,
  type ServerDomainCheck,
  type ServerDetails,
} from '@/api/servers';
import { fetchSettings } from '@/api/settings';
import { summarizeCaddyApply } from '@/lib/caddy-apply';
import { mutationErrorText } from '@/lib/mutation-error';
import { useServerContext, ServerLoadError } from '@/components/server-layout';
import { ZoneRecord, DomainCheckNote } from '@/components/server-helpers';
import {
  Button,
  Input,
  Label,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  Skeleton,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

export default function ServerDomainsPage() {
  const { id, server, isLoading, isError, error } = useServerContext();

  if (isError) return <ServerLoadError error={error} />;
  if (isLoading || !server) return <Skeleton className="h-48 w-full" />;
  // `key={id}` — та же причина, что в server-overview.tsx: без него тело на
  // миг ловит `server=undefined` при смене :id, а замыкания уже идущей
  // мутации могут обратиться к предыдущему серверу. Обязательный проп
  // `server: ServerDetails` убирает саму возможность такого состояния.
  return <ServerDomainsBody key={id} id={id} server={server} />;
}

function ServerDomainsBody({ id, server }: { id: string; server: ServerDetails }) {
  const queryClient = useQueryClient();
  // Общий домен платформы нужен, чтобы предложить серверу его зону —
  // дословно из ServerCard (servers.tsx).
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: fetchSettings });

  /**
   * Домен платформы сервера (PLT-F22). Сервер после записи сам перерендеривает
   * конфиг Caddy, поэтому здесь достаточно обновить список: адреса всех
   * проектов этого сервера уже поменялись.
   */
  const [domainDraft, setDomainDraft] = useState(server.platformDomain ?? '');
  // Пусто — сразу предлагаем зону по схеме парка: свой поддомен общего
  // домена. Панельный сервер не трогаем: он и так живёт на самом домене.
  // Эффект, а не инициализатор `useState`: при прямом переходе/обновлении
  // страницы на вкладке «Домены» кэш `['settings']` ещё холодный, и
  // инициализатор успевает отработать раньше ответа. Досеваем РОВНО ОДИН РАЗ
  // (`seeded`) — без этой защёлки эффект перезапускался бы при каждом
  // возврате `domainDraft` к `''`, и Backspace до пустой строки тут же
  // возвращал бы удалённую подсказку: владелец не мог бы ни оставить поле
  // пустым, ни начать вводить домен заново. Ручную очистку эффект не
  // перебивает.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current) return;
    if (!settings?.platform_domain) return;
    if (!server.platformDomain && !server.isLocal && domainDraft === '') {
      setDomainDraft(suggestServerZone(server.name, settings.platform_domain) ?? '');
    }
    seeded.current = true;
  }, [server.platformDomain, server.isLocal, server.name, domainDraft, settings?.platform_domain]);
  const [domainCheck, setDomainCheck] = useState<ServerDomainCheck | null>(null);
  const checkDomainMutation = useMutation({
    mutationFn: () => checkServerDomain(id),
    onSuccess: (r) => setDomainCheck(r),
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersDomainCheckFailed'))),
  });
  const domainMutation = useMutation({
    mutationFn: () => updateServerPlatformDomain(id, domainDraft.trim()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['servers'] });
      queryClient.invalidateQueries({ queryKey: ['server', id] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast.success(ru.platformServersDomainSaved(server.name));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersDomainFailed'))),
  });

  /**
   * ROADMAP §8.0: догнать сервер, которому apply не доехал, не меняя ради
   * этого что-нибудь другое. До этой кнопки единственными способами были
   * «пересохранить домен платформы» и «задеплоить сюда любой проект» — при
   * том что отчёт о переезде домена прямо называет отставший сервер и не даёт
   * по нему ничего нажать.
   */
  const caddyMutation = useMutation({
    mutationFn: () => applyServerCaddy(id),
    onSuccess: (result) => {
      const summary = summarizeCaddyApply(server.name, result);
      if (summary.tone === 'warning') toast.warning(summary.text);
      else toast.success(summary.text);
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersCaddyFailed'))),
  });

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformServerDomainsTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <Label htmlFor={`domain-${id}`}>{t('platformServersDomainField')}</Label>
          <Input
            id={`domain-${id}`}
            value={domainDraft}
            placeholder={t('platformServersDomainPlaceholder')}
            onChange={(e) => setDomainDraft(e.target.value)}
            autoComplete="off"
          />
          {!server.platformDomain && !server.isLocal && (
            <p className="text-xs text-muted-foreground">{t('platformServersDomainFleetHint')}</p>
          )}
          <ZoneRecord zone={domainDraft} ip={server.publicIp} />
          {server.platformDomain && (
            <div className="space-y-1.5">
              <Button
                variant="outline"
                size="sm"
                onClick={() => checkDomainMutation.mutate()}
                disabled={checkDomainMutation.isPending}
              >
                {checkDomainMutation.isPending && (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                )}
                {t('platformServersDomainCheck')}
              </Button>
              {domainCheck && <DomainCheckNote check={domainCheck} />}
            </div>
          )}
          <div className="flex justify-end pt-2">
            <Button onClick={() => domainMutation.mutate()} disabled={domainMutation.isPending}>
              {domainMutation.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {t('commonSave')}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformServerDomainsCaddyTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-muted-foreground">{t('platformServerDomainsCaddyHint')}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => caddyMutation.mutate()}
            disabled={caddyMutation.isPending}
            title={t('platformServersCaddyApplyHint')}
          >
            {caddyMutation.isPending ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Globe className="mr-1.5 h-3.5 w-3.5" />
            )}
            {t('platformServersCaddyApply')}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
