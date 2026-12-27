import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Save, ShieldCheck, Layers, AlertTriangle, AlertCircle, PenLine, Info } from 'lucide-react';
import type { EnvVariable } from '@fd/shared';

import { fetchEnvVars, updateEnvVars, revealEnvVar } from '@/api/projects';
import { EnvVarEditor, type EnvVar } from '@/components/env-var-editor';
import {
  isBuildExposed,
  ownRows as ownRowsOf,
  duplicateEnvKeys,
  snapshotEnvRows,
  shouldResyncEnvRows,
  ENV_MASK,
} from '@/lib/env-scope';
import { serializeDotenv, downloadDotenvFile } from '@/lib/dotenv';
import { mutationErrorText } from '@/lib/mutation-error';
import {
  Button,
  Badge,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
  Skeleton,
  Separator,
  Alert,
  AlertTitle,
  AlertDescription,
} from '@fd/uikit';
import { cn } from '@/lib/utils';
import { ru, t } from '@/i18n';

const KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

export interface EnvEditorCardProps {
  projectId: string;
  /** Scopes to one service's own set (D-P3-2). Omit for the project's shared set. */
  serviceId?: string;
  title?: string;
  description?: string;
  hint?: string;
  /**
   * Explanatory line rendered under the card header, above the editor.
   * Belongs to the project's shared scope only (`project-env.tsx` passes
   * it for the "Общие" tab and the single-service plain editor) — a
   * service's own editor (`ServiceEnvSet`) never sets this, so it never
   * hardcodes project-scope copy that would be wrong there.
   */
  note?: string;
  /**
   * Second recommendation line shown alongside the existing `hint`, under
   * the editor. Same shared-scope-only sourcing as `note`.
   */
  secondaryHint?: string;
  /** Keys present in the project's shared set, passed through to
   * `EnvVarEditor` so it can badge rows that shadow (override) an
   * inherited variable. */
  sharedKeys?: Set<string>;
  /**
   * key -> names of services that override that shared key with their own
   * value, passed through to `EnvVarEditor` for the "переопределена в: …"
   * caption. Only meaningful for the project's shared rows.
   */
  overriddenIn?: Map<string, string[]>;
  /**
   * A request from `SharedEnvSummary`'s "Переопределить для этого сервиса"
   * button: ensure `key` exists as an own row (adding it empty, with
   * `isSecret` copied from the shared row, if absent) and focus its value
   * input. Bump `nonce` to re-fire even for a key that's already overridden
   * (focus-only, no new row).
   */
  overrideRequest?: { key: string; isSecret: boolean; nonce: number };
}

/**
 * Env-var editor card — the project's shared set when `serviceId` is
 * omitted (today's behavior, `project-env.tsx`), or one service's OWN set
 * when given (`service-detail.tsx`'s Env tab).
 *
 * `GET /:id/env?serviceId=` returns shared ∪ own with own winning on a key
 * collision (server's `resolveEnvRows`) — NOT the service's own rows alone.
 * Loading that response straight into this editor and PUTting it back would
 * fork every inherited shared key into a permanent per-service copy on the
 * very first save. So when scoped, this keeps only the rows whose
 * `serviceId` matches the service (`ownRows` in `@/lib/env-scope`) — i.e.
 * rows the service actually owns (new keys, or overrides), not the
 * inherited shared ones.
 */
export function EnvEditorCard({
  projectId,
  serviceId,
  title = t('componentsEnvTitle'),
  description,
  hint = t('componentsEnvHintDefault'),
  note,
  secondaryHint,
  sharedKeys,
  overriddenIn,
  overrideRequest,
}: EnvEditorCardProps) {
  const queryClient = useQueryClient();

  const sharedQuery = useQuery({
    queryKey: ['project', projectId, 'env'],
    queryFn: () => fetchEnvVars(projectId),
    enabled: !!projectId,
  });

  const scopedQuery = useQuery({
    queryKey: ['project', projectId, 'env', serviceId ?? null],
    queryFn: () => fetchEnvVars(projectId, serviceId),
    enabled: !!projectId && !!serviceId,
  });

  const isLoading = serviceId
    ? sharedQuery.isLoading || scopedQuery.isLoading
    : sharedQuery.isLoading;
  const loadError = serviceId ? (sharedQuery.error ?? scopedQuery.error) : sharedQuery.error;
  const dataReady = serviceId
    ? sharedQuery.data !== undefined && scopedQuery.data !== undefined
    : sharedQuery.data !== undefined;

  const ownRows = useMemo((): EnvVariable[] => {
    if (!serviceId) return sharedQuery.data ?? [];
    return ownRowsOf(scopedQuery.data ?? [], serviceId);
  }, [serviceId, sharedQuery.data, scopedQuery.data]);

  const [vars, setVars] = useState<EnvVar[]>([]);
  const [synced, setSynced] = useState(false);

  // `ownRows` is a fresh array reference on every settle of the underlying
  // queries — including a background refetch triggered by an unrelated save
  // elsewhere invalidating the whole ['project', id, 'env'] prefix. Resetting
  // `vars` from `ownRows` on every such reference change would silently wipe
  // any pending unsaved edit (e.g. a row `overrideRequest` just added but
  // the user hasn't saved yet). So this only re-syncs when `snapshotEnvRows`
  // actually differs from the last one synced — content AND scope
  // (projectId+serviceId), not just row content: this component instance is
  // reused across a scope switch (e.g. the project-env page's tab switcher
  // never remounts `EnvEditorCard`/`ServiceEnvSet` — no `key` prop keys them
  // by service), so two different scopes with identical (e.g. both empty)
  // row content must still count as "changed", or a pending edit from scope
  // A would survive the switch and get saved under scope B's identity.
  const lastServerSnapshot = useRef<string | null>(null);

  useEffect(() => {
    if (!dataReady) return;
    const snapshot = snapshotEnvRows(projectId, serviceId, ownRows);
    if (!shouldResyncEnvRows(lastServerSnapshot.current, snapshot)) return;
    lastServerSnapshot.current = snapshot;
    setVars(
      ownRows.map((v) => ({
        key: v.key,
        value: v.value ?? '',
        isSecret: v.isSecret,
        buildExposed: v.buildExposed ?? false,
        // §9.7: происхождение строки только ЧИТАЕТСЯ — бейдж «записала
        // платформа» и отсечка предупреждения об импорте. Обратно не
        // отправляется: сервер его выводит (`envOrigin`), а не хранит.
        ...(v.origin ? { origin: v.origin } : {}),
      })),
    );
    setSynced(true);
    // A resync means the server-side row set actually changed (or the scope
    // switched) — any previously decrypted value may no longer belong to
    // what's on screen, so drop the cache rather than risk showing a stale
    // reveal under a different row.
    setRevealedValues(new Map());
  }, [dataReady, ownRows, projectId, serviceId]);

  // Reveal cache for secret rows loaded from the server — kept separate from
  // `vars` so peeking at an old secret never touches `v.value`/`isSecret`
  // (which would spuriously trip `hasChanges` and, worse, could persist the
  // var as non-secret on the next save). See `EnvVarEditor`'s `revealedValues`
  // doc for the read/hide contract.
  const [revealedValues, setRevealedValues] = useState<Map<string, string>>(new Map());
  const [revealingKeys, setRevealingKeys] = useState<Set<string>>(new Set());

  const handleReveal = useCallback(
    async (key: string) => {
      setRevealingKeys((prev) => new Set(prev).add(key));
      try {
        const { value } = await revealEnvVar(projectId, key, serviceId);
        setRevealedValues((prev) => new Map(prev).set(key, value));
      } catch {
        toast.error(t('componentsEnvRevealFailed'));
      } finally {
        setRevealingKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [projectId, serviceId],
  );

  const handleHideRevealed = useCallback((key: string) => {
    setRevealedValues((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }, []);

  // Export needs every row's REAL value — a still-masked secret's isn't in
  // `vars` yet, so any not already in `revealedValues` gets fetched first
  // (and cached there too, same as an individual eye-click would). Any
  // single reveal failing aborts the whole export rather than writing a
  // literal "••••••••" into the downloaded file for that key.
  const [exporting, setExporting] = useState(false);

  const handleExport = useCallback(async () => {
    setExporting(true);
    try {
      const resolved = new Map(revealedValues);
      const toFetch = vars.filter(
        (v) => v.isSecret && v.value === ENV_MASK && !resolved.has(v.key),
      );

      if (toFetch.length > 0) {
        const results = await Promise.all(
          toFetch.map((v) =>
            revealEnvVar(projectId, v.key, serviceId)
              .then((r) => ({ key: v.key, value: r.value }))
              .catch(() => null),
          ),
        );
        if (results.some((r) => r === null)) {
          toast.error(t('componentsEnvExportRevealFailed'));
          return;
        }
        for (const r of results) resolved.set(r!.key, r!.value);
        setRevealedValues(resolved);
      }

      const rows = vars.map((v) => ({
        key: v.key,
        value: v.isSecret && v.value === ENV_MASK ? (resolved.get(v.key) ?? '') : v.value,
      }));
      downloadDotenvFile('.env', serializeDotenv(rows));
    } finally {
      setExporting(false);
    }
  }, [vars, revealedValues, projectId, serviceId]);

  // Applies `overrideRequest`: ensure the key exists as an own row (adding
  // it empty if absent — never pre-filled with a mask or decrypted secret),
  // then bump `focusNonce` so `EnvVarEditor` moves focus into it. Both the
  // (possible) row add and the nonce bump happen in the same effect so they
  // land in the same render/commit — the child's focus effect must see the
  // row's ref already registered when it runs.
  const [focusNonce, setFocusNonce] = useState(0);

  useEffect(() => {
    if (!overrideRequest) return;
    setVars((prev) => {
      if (prev.some((v) => v.key === overrideRequest.key)) return prev;
      return [...prev, { key: overrideRequest.key, value: '', isSecret: overrideRequest.isSecret }];
    });
    setFocusNonce((n) => n + 1);
  }, [overrideRequest?.nonce]);

  const hasChanges = useMemo(() => {
    if (!synced || !dataReady) return false;
    if (vars.length !== ownRows.length) return true;
    return vars.some((v, i) => {
      const orig = ownRows[i];
      if (!orig) return true;
      return (
        v.key !== orig.key ||
        v.value !== (orig.value ?? '') ||
        v.isSecret !== orig.isSecret ||
        (v.buildExposed ?? false) !== (orig.buildExposed ?? false)
      );
    });
  }, [vars, ownRows, synced, dataReady]);

  const saveMutation = useMutation({
    mutationFn: (
      payload: Array<{ key: string; value: string; isSecret: boolean; buildExposed?: boolean }>,
    ) => updateEnvVars(projectId, payload, serviceId),
    onSuccess: () => {
      toast.success(t('componentsEnvSaved'));
      // ['project', projectId] — NOT the narrower ['project', projectId,
      // 'env'] this used to be (env-redeploy Task 4 fix round 1, F1).
      // TanStack's invalidateQueries matches query keys that START WITH the
      // filter key; ['project', projectId, 'env'] can't prefix-match the
      // 2-element ['project', projectId] key the project page itself reads
      // (project-layout.tsx, project-env.tsx), so the project query — and
      // therefore its `envStale` flag — stayed cached for up to 30s after a
      // save. The broader key here still prefix-matches every env query too
      // (shared + all per-service scopes), so nothing lost there.
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
    // Инвариант 12: сервер отказывает предметно — недопустимый ключ, размер
    // набора, конфликт с платформенной переменной. «Ошибка сохранения»
    // отправляла владельца перебирать строки вслепую.
    onError: (err) => toast.error(mutationErrorText(err, t('componentsEnvSaveFailed'))),
  });

  const duplicateKeys = useMemo(() => duplicateEnvKeys(vars), [vars]);

  const handleSave = useCallback(() => {
    const emptyKey = vars.find((v) => !v.key.trim());
    if (emptyKey !== undefined) {
      toast.error(t('componentsEnvKeyEmpty'));
      return;
    }

    const badKey = vars.find((v) => !KEY_RE.test(v.key));
    if (badKey) {
      toast.error(ru.componentsEnvKeyInvalid(badKey.key));
      return;
    }

    if (duplicateKeys.size > 0) {
      toast.error(ru.componentsEnvDuplicateKeyToast([...duplicateKeys][0] ?? ''));
      return;
    }

    saveMutation.mutate(
      vars.map((v) => ({
        key: v.key,
        value: v.value,
        isSecret: v.isSecret,
        buildExposed: v.buildExposed ?? false,
      })),
    );
  }, [vars, duplicateKeys, saveMutation]);

  if (isLoading) {
    return <Skeleton className="h-[420px] w-full rounded-xl" />;
  }

  if (loadError) {
    return (
      <Alert variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>{t('componentsLoadErrorTitle')}</AlertTitle>
        <AlertDescription>{loadError.message}</AlertDescription>
      </Alert>
    );
  }

  return (
    <Card className="relative overflow-hidden">
      {/* Токен вместо сырого emerald-500: в светлой теме `--status-success` —
          emerald-700, то есть акцентная нить и щит перестают выцветать на
          белой карточке. */}
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-status-success/60 to-transparent" />

      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-status-success" />
              {title}
            </CardTitle>
            <CardDescription>
              {description ??
                (vars.length === 0 ? t('componentsEnvNoVars') : ru.componentsEnvCount(vars.length))}
            </CardDescription>
            {note && <p className="text-xs text-muted-foreground">{note}</p>}
          </div>

          {hasChanges && (
            <Badge
              variant="outline"
              className="gap-1.5 border-status-warning/30 bg-status-warning/10 px-3 py-1 text-xs font-medium text-status-warning"
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              {t('componentsEnvUnsaved')}
            </Badge>
          )}
        </div>
      </CardHeader>

      <Separator />

      <CardContent className="pt-6">
        <EnvVarEditor
          vars={vars}
          onChange={setVars}
          sharedKeys={sharedKeys}
          overriddenIn={overriddenIn}
          focusRequest={
            overrideRequest ? { key: overrideRequest.key, nonce: focusNonce } : undefined
          }
          revealedValues={revealedValues}
          revealingKeys={revealingKeys}
          onReveal={handleReveal}
          onHideRevealed={handleHideRevealed}
          duplicateKeys={duplicateKeys}
          onExportClick={handleExport}
          exporting={exporting}
        />
        <p className="mt-4 flex items-center gap-1.5 text-xs text-muted-foreground">
          <AlertTriangle className="h-3.5 w-3.5 text-status-warning" />
          {hint}
        </p>
        {secondaryHint && (
          <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Info className="h-3.5 w-3.5 text-muted-foreground" />
            {secondaryHint}
          </p>
        )}
      </CardContent>

      <Separator />

      <CardFooter className="flex justify-end py-4">
        <Button
          onClick={handleSave}
          disabled={saveMutation.isPending || !hasChanges || duplicateKeys.size > 0}
          className="gap-2"
        >
          {saveMutation.isPending ? (
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
          ) : (
            <Save className="h-4 w-4" />
          )}
          {t('componentsEnvSaveButton')}
        </Button>
      </CardFooter>
    </Card>
  );
}

export interface SharedEnvSummaryProps {
  vars: EnvVariable[];
  /** Keys among `vars` a service's own set currently shadows. */
  overriddenKeys: Set<string>;
  isLoading?: boolean;
  /**
   * Called when "Переопределить для этого сервиса" is clicked for a row.
   * The button renders only when this is given — the project-level
   * "Общие" page (no specific service to override into) omits it.
   */
  onOverride?: (row: { key: string; isSecret: boolean }) => void;
}

/**
 * Read-only "Унаследовано из проекта" summary for a service's Env tab — the
 * project-level shared set (fetched WITHOUT `serviceId`), with a badge on
 * keys the service's own set overrides, and (when `onOverride` is given) a
 * per-row button to override a key for this service in one click.
 */
export function SharedEnvSummary({
  vars,
  overriddenKeys,
  isLoading,
  onOverride,
}: SharedEnvSummaryProps) {
  if (isLoading) {
    return <Skeleton className="h-32 w-full rounded-xl" />;
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <Layers className="h-4 w-4" />
          {t('componentsSharedEnvTitle')}
        </CardTitle>
        <CardDescription>{t('componentsSharedEnvDescription')}</CardDescription>
      </CardHeader>
      <CardContent>
        {vars.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('componentsSharedEnvEmpty')}</p>
        ) : (
          <ul className="space-y-1.5">
            {vars.map((v) => {
              const overridden = overriddenKeys.has(v.key);
              return (
                <li key={v.id} className="flex flex-wrap items-center gap-2 font-mono text-xs">
                  <span className={cn('font-medium text-foreground', overridden && 'opacity-60')}>
                    {v.key}
                  </span>
                  <span className={cn('text-muted-foreground', overridden && 'opacity-60')}>
                    = {v.isSecret ? ENV_MASK : (v.value ?? '')}
                  </span>
                  {overridden && (
                    <Badge
                      variant="outline"
                      className="border-status-warning/40 px-1.5 py-0 text-micro font-normal text-status-warning"
                    >
                      {t('componentsEnvOverriddenBadge')}
                    </Badge>
                  )}
                  {isBuildExposed(v.key) && (
                    <Badge
                      variant="outline"
                      // Тот же токен, что у той же метки в `env-var-editor.tsx`
                      // и `env-preview-dialog.tsx`: sky-500 давал 2.77:1 на
                      // белой карточке светлой темы.
                      className="border-link/40 px-1.5 py-0 text-micro font-normal text-link"
                    >
                      {t('componentsEnvBuildExposedBadge')}
                    </Badge>
                  )}
                  {onOverride && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="gap-1.5 px-2 font-sans text-micro"
                      onClick={() => onOverride({ key: v.key, isSecret: v.isSecret })}
                    >
                      <PenLine className="h-3 w-3" />
                      {t('componentsEnvOverrideAction')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
