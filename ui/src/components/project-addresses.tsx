import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Clock,
  CornerDownRight,
  ExternalLink,
  Globe,
  ShieldCheck,
} from 'lucide-react';

import { fetchProject, fetchProjectAddresses } from '@/api/projects';
import { cn } from '@/lib/utils';
import { ru, t } from '@/i18n';

/**
 * Where the site actually lives, as links you can press.
 *
 * The panel used to keep every address behind the Домен tab, so the one thing
 * you want right after a deploy — open the site — took two clicks and a page
 * load. These are the same addresses `/addresses` reports, so they can never
 * drift from what Caddy was told to serve.
 */

interface AddressesOptions {
  projectId: string;
}

function useProjectAddresses({ projectId }: AddressesOptions) {
  const addresses = useQuery({
    queryKey: ['project-addresses', projectId],
    queryFn: () => fetchProjectAddresses(projectId),
    enabled: !!projectId,
    // The endpoint resolves DNS for the platform address; re-running that on
    // every tab switch is pure latency for an answer that rarely changes.
    staleTime: 30_000,
  });

  // Already in cache — ProjectLayout fetches it — so this costs no request and
  // gives us the per-domain SSL state the addresses endpoint does not carry.
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => fetchProject(projectId),
    enabled: !!projectId,
  });

  const sslByDomain = new Map<string, string>();
  for (const d of project.data?.domains ?? []) {
    if (d.sslStatus) sslByDomain.set(d.domain, d.sslStatus);
  }

  // The domain that actually serves the site right now: the first custom
  // domain that isn't a redirect, else the platform address, else none yet.
  const serving = addresses.data?.custom.find((c) => !c.redirectTo)?.domain;
  const primary = serving ?? addresses.data?.platform ?? null;

  return { data: addresses.data, isLoading: addresses.isLoading, sslByDomain, primary };
}

function SslHint({ status }: { status: string | undefined }) {
  if (status === 'active')
    return (
      <span
        className="inline-flex items-center gap-0.5 text-status-success"
        title={t('componentsAddressSslActive')}
      >
        <ShieldCheck className="h-3 w-3" />
      </span>
    );
  if (status === 'provisioning' || status === 'pending')
    return (
      <span
        className="inline-flex items-center gap-0.5 text-status-warning"
        title={t('componentsAddressSslPending')}
      >
        <Clock className="h-3 w-3" />
      </span>
    );
  if (status === 'error')
    return (
      <span
        className="inline-flex items-center gap-0.5 text-status-error"
        title={t('componentsAddressSslError')}
      >
        <AlertCircle className="h-3 w-3" />
      </span>
    );
  return null;
}

function AddressPill({
  domain,
  label,
  ssl,
  warning,
  redirectTo,
}: {
  domain: string;
  label?: string;
  ssl?: string;
  warning?: string;
  redirectTo?: string | null;
}) {
  return (
    <a
      href={`https://${domain}`}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        'group inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-secondary/40 px-2 py-1 text-xs transition-colors',
        'hover:border-primary/50 hover:bg-secondary',
      )}
      title={warning ?? ru.componentsAddressOpen(`https://${domain}`)}
    >
      <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate font-medium text-link group-hover:underline">{domain}</span>
      <SslHint status={ssl} />
      {redirectTo && (
        <span className="inline-flex items-center gap-0.5 text-micro text-muted-foreground">
          <CornerDownRight className="h-3 w-3" />
          {redirectTo}
        </span>
      )}
      {label && <span className="text-micro text-muted-foreground">{label}</span>}
      {warning && <span className="text-micro text-status-warning">{warning}</span>}
      <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground" />
    </a>
  );
}

/** Every address the project answers on. */
export function ProjectAddressLinks({
  projectId,
  className,
}: AddressesOptions & { className?: string }) {
  const { data, isLoading, sslByDomain } = useProjectAddresses({ projectId });

  if (isLoading)
    return <div className={cn('h-6 w-48 animate-pulse rounded bg-muted', className)} />;

  const platform = data?.platform ?? null;
  const custom = data?.custom ?? [];

  // Every other web/static service's own address (D-P3-4) — skip the primary
  // (already shown as `platform`/`custom` above) and anything with no domain
  // set yet, so a fresh multi-service project doesn't sprout empty pills.
  const shown = new Set<string>([...(platform ? [platform] : []), ...custom.map((c) => c.domain)]);
  const extraServices = (data?.services ?? [])
    .filter((s) => !!s.address && !shown.has(s.address))
    // Сузить тип после фильтра: `address` тут уже точно строка (ROADMAP §9.3
    // добавил рядом `platformAddress`, из-за чего прежний type-predicate
    // перестал описывать элемент целиком).
    .map((s) => ({ name: s.name, address: s.address as string }));

  if (!platform && custom.length === 0 && extraServices.length === 0) {
    return (
      <div className={cn('text-xs text-muted-foreground', className)}>
        {t('componentsAddressNone')}{' '}
        <Link to={`/projects/${projectId}/domain`} className="text-primary hover:underline">
          {t('componentsAddressSetupDomainLink')}
        </Link>
      </div>
    );
  }

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <div className="flex flex-wrap items-center gap-2">
        {platform && (
          <AddressPill
            domain={platform}
            label={t('componentsAddressPlatformLabel')}
            ssl={sslByDomain.get(platform)}
            {...(data?.platformReachable === false
              ? { warning: t('componentsAddressDnsMismatch') }
              : {})}
          />
        )}
        {custom.map((c) => (
          <AddressPill
            key={c.domain}
            domain={c.domain}
            ssl={sslByDomain.get(c.domain)}
            redirectTo={c.redirectTo}
          />
        ))}
      </div>
      {extraServices.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {extraServices.map((s) => (
            <AddressPill
              key={s.name}
              domain={s.address}
              label={s.name}
              ssl={sslByDomain.get(s.address)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The domain that actually serves the site right now: the first custom
 * domain that isn't a redirect, else the platform address it always answers
 * on, else null (no address configured yet). Shared by `ProjectPrimaryAddress`
 * (header) and the «Продакшн» card (project-overview.tsx) so both agree on
 * what counts as "the" address without either re-deriving it.
 */
export function useProjectPrimaryDomain(projectId: string) {
  const { primary, isLoading } = useProjectAddresses({ projectId });
  return { primary, isLoading };
}

/**
 * One link, for the project header: the custom domain that actually serves the
 * site, or the platform address it always answers on.
 */
export function ProjectPrimaryAddress({
  projectId,
  className,
}: AddressesOptions & { className?: string }) {
  const { data, isLoading, sslByDomain, primary } = useProjectAddresses({ projectId });

  if (isLoading)
    return <div className={cn('h-5 w-40 animate-pulse rounded bg-muted', className)} />;

  const extra = (data?.all?.length ?? 0) - 1;

  if (!primary) {
    return (
      <Link
        to={`/projects/${projectId}/domain`}
        className={cn('text-xs text-primary hover:underline', className)}
      >
        {t('componentsAddressSetupDomain')}
      </Link>
    );
  }

  return (
    <div className={cn('flex items-center gap-2', className)}>
      <a
        href={`https://${primary}`}
        target="_blank"
        rel="noopener noreferrer"
        className="group inline-flex items-center gap-1.5 text-sm"
      >
        <Globe className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium text-link group-hover:underline">{primary}</span>
        <SslHint status={sslByDomain.get(primary)} />
        <ExternalLink className="h-3 w-3 text-muted-foreground" />
      </a>
      {extra > 0 && (
        <Link
          to={`/projects/${projectId}/domain`}
          className="text-xs text-muted-foreground hover:text-foreground hover:underline"
        >
          +{extra}
        </Link>
      )}
    </div>
  );
}
