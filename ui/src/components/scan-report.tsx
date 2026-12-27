import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ShieldAlert,
  ShieldCheck,
  Check,
  X,
  ChevronDown,
  Loader2,
  Server as ServerIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import type { ServerScan, ServerProfile } from '@fd/shared';

import { updateServerProfile } from '@/api/servers';
import { Badge } from '@fd/uikit';
import { ru, t } from '@/i18n';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

function Tool({ name, value }: { name: string; value: string | null }) {
  return (
    <span
      // `--status-success` вместо своей вилки `emerald-700 dark:emerald-400`:
      // токен несёт ровно эту пару значений (emerald-700 в светлой теме,
      // emerald-500 в тёмной), и ручная вилка была её копией, которая
      // разъедется на первой правке шкалы.
      className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs ${
        value ? 'bg-status-success/10 text-status-success' : 'bg-muted text-muted-foreground'
      }`}
    >
      {value ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
      {name}
    </span>
  );
}

/**
 * Renders a read-only server scan and lets the owner pick the ownership
 * profile. `owner` is disabled when the scan flagged the box as unsafe to own
 * (foreign web server / control panel) — see doc/V2-PLAN.md §13.
 * Guest mode retired 2026-08-13: the guest option is offered no more and only
 * shows on a server that is already guest.
 */
export function ScanReport({
  serverId,
  scan,
  currentProfile,
}: {
  serverId: string;
  scan: ServerScan;
  currentProfile: ServerProfile;
}) {
  const queryClient = useQueryClient();
  const [showUsers, setShowUsers] = useState(false);
  const { recommendation: rec } = scan;

  const setProfile = useMutation({
    mutationFn: (profile: ServerProfile) => updateServerProfile(serverId, profile),
    onSuccess: (s) => {
      queryClient.invalidateQueries({ queryKey: ['servers'] });
      toast.success(ru.componentsScanProfileToast(s.profile === 'owner' ? 'owner' : 'guest'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('componentsScanActionFailed'))),
  });

  const busyWeb = scan.webServer.owns80 || scan.webServer.owns443;

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
      {/* Recommendation banner */}
      <div
        className={`flex items-start gap-2 rounded-md px-3 py-2 text-xs ${
          rec.ownerBlocked
            ? 'bg-status-warning/10 text-status-warning'
            : 'bg-status-success/10 text-status-success'
        }`}
      >
        {rec.ownerBlocked ? (
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        ) : (
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
        )}
        <div className="space-y-1">
          <p className="font-medium">
            {rec.ownerBlocked ? t('componentsScanOwnerBlocked') : t('componentsScanOwnerOk')}
          </p>
          <ul className="list-disc space-y-0.5 pl-4">
            {rec.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      </div>

      {/* Profile selector */}
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('componentsScanProfileLabel')}</span>
        <div className="inline-flex overflow-hidden rounded-md border border-border">
          {/* guest выведен из эксплуатации 2026-08-13: новый выбор скрыт; кнопка
              остаётся только у сервера, который УЖЕ guest (не ломаем его вид). */}
          {(currentProfile === 'guest' ? (['owner', 'guest'] as const) : (['owner'] as const)).map(
            (p) => {
              const active = currentProfile === p; // reflects the server's REAL profile
              // Never disable the profile the server is ALREADY on — an
              // active+disabled button is contradictory (AUDIT T3.13). Only the
              // non-active owner option is blocked when the scan says so.
              const disabled = p === 'owner' && rec.ownerBlocked && !active;
              return (
                <button
                  key={p}
                  type="button"
                  disabled={disabled || setProfile.isPending}
                  title={disabled ? t('componentsScanProfileBlockedTitle') : undefined}
                  onClick={() => setProfile.mutate(p)}
                  className={`px-3 py-1 text-xs transition-colors ${
                    active
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-background hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40'
                  }`}
                >
                  {p}
                </button>
              );
            },
          )}
        </div>
        {setProfile.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
      </div>

      {/* Facts */}
      <div className="divide-y divide-border/60">
        {scan.os.pretty && <Row label={t('componentsScanOsLabel')}>{scan.os.pretty}</Row>}
        <Row label={t('componentsScanWebServerLabel')}>
          {scan.webServer.kind === 'none' ? (
            <span className="text-muted-foreground">{t('componentsScanWebServerNone')}</span>
          ) : (
            <span className={busyWeb ? 'text-status-warning' : ''}>
              {scan.webServer.kind}
              {busyWeb ? t('componentsScanWebServerBusy') : ''}
            </span>
          )}
        </Row>
        {scan.controlPanel.kind !== 'none' && (
          <Row label={t('componentsScanControlPanelLabel')}>
            <Badge variant="outline" className="border-0 bg-status-warning/15 text-status-warning">
              {scan.controlPanel.kind}
            </Badge>
          </Row>
        )}
        <Row label={t('componentsScanFirewallLabel')}>
          {/*
            Три состояния, а не два (PLT-F27). «не обнаружен» — утверждение, и
            раньше оно доставалось в том числе серверу, на котором мы просто не
            смогли посмотреть: обе прямые пробы требуют root, а панель ходит
            обычным пользователем. Теперь «не удалось проверить» говорится
            отдельно и своими словами.
          */}
          {scan.firewall.kind === 'none' ? (
            <span className="text-muted-foreground">{t('componentsScanFirewallNone')}</span>
          ) : scan.firewall.kind === 'unknown' ? (
            <span className="text-muted-foreground">{t('componentsScanFirewallUnknown')}</span>
          ) : (
            `${scan.firewall.kind}${scan.firewall.active ? t('componentsScanFirewallActive') : ''}`
          )}
        </Row>
        <Row label={t('componentsScanToolsLabel')}>
          <div className="flex flex-wrap justify-end gap-1">
            <Tool name="node" value={scan.tooling.node} />
            <Tool name="git" value={scan.tooling.git} />
            <Tool name="rsync" value={scan.tooling.rsync} />
            <Tool name="pnpm" value={scan.tooling.pnpm} />
          </div>
        </Row>
        {scan.users.length > 0 && (
          <div className="py-1.5 text-sm">
            <button
              type="button"
              onClick={() => setShowUsers((v) => !v)}
              className="flex w-full items-center justify-between gap-4 text-left"
            >
              <span className="text-muted-foreground">{t('componentsScanForeignUsers')}</span>
              <span className="inline-flex items-center gap-1">
                {scan.users.length}
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${showUsers ? 'rotate-180' : ''}`}
                />
              </span>
            </button>
            {showUsers && (
              <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto rounded-md bg-background/60 p-2 font-mono text-xs">
                {scan.users.map((u) => (
                  <li key={u.name} className="flex items-center gap-1.5">
                    <ServerIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                    {u.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <p className="text-micro leading-relaxed text-muted-foreground">{t('componentsScanNote')}</p>
    </div>
  );
}
