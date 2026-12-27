import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Service } from '@fd/shared';

import { fetchEnvVars } from '@/api/projects';
import { EnvEditorCard, SharedEnvSummary } from '@/components/env-editor-card';
import { EnvPreviewDialog } from '@/components/env-preview-dialog';
import { Button } from '@fd/uikit';
import { overriddenKeys } from '@/lib/env-scope';
import { ru, t } from '@/i18n';

export interface ServiceEnvSetProps {
  projectId: string;
  service: Service;
}

/**
 * A service's env set: the project's shared ("Унаследовано из проекта")
 * summary — with a per-row "Переопределить для этого сервиса" action — above
 * the service's own editor. Used by both the service detail page's Env tab
 * (`ServiceEnvTab` in `pages/service-detail.tsx`) and the project env
 * page's per-service view (`pages/project-env.tsx`), which used to carry
 * two near-identical copies of this; unifying them here keeps the two
 * surfaces from drifting apart.
 *
 * The override button and the editor's "add + focus" plumbing communicate
 * through `overrideRequest`, a `{key, isSecret, nonce}` object bumped on
 * every click — including a repeat click on an already-overridden key,
 * where it's focus-only (see `EnvEditorCard`'s `overrideRequest` prop for
 * why the row-add and the focus are two separate effect-timed steps).
 */
export function ServiceEnvSet({ projectId, service }: ServiceEnvSetProps) {
  const sharedQuery = useQuery({
    queryKey: ['project', projectId, 'env'],
    queryFn: () => fetchEnvVars(projectId),
    enabled: !!projectId,
  });

  const mergedQuery = useQuery({
    queryKey: ['project', projectId, 'env', service.id],
    queryFn: () => fetchEnvVars(projectId, service.id),
    enabled: !!projectId,
  });

  const shared = sharedQuery.data ?? [];
  const merged = mergedQuery.data ?? [];
  const sharedKeys = new Set(shared.map((v) => v.key));

  const [overrideRequest, setOverrideRequest] = useState<
    { key: string; isSecret: boolean; nonce: number } | undefined
  >(undefined);

  const [previewOpen, setPreviewOpen] = useState(false);

  return (
    <div className="space-y-6">
      <SharedEnvSummary
        vars={shared}
        overriddenKeys={overriddenKeys(shared, merged, service.id)}
        isLoading={sharedQuery.isLoading}
        onOverride={(row) =>
          setOverrideRequest((prev) => ({ ...row, nonce: (prev?.nonce ?? 0) + 1 }))
        }
      />
      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={() => setPreviewOpen(true)}>
          {t('componentsEnvPreviewButton')}
        </Button>
      </div>
      <EnvEditorCard
        projectId={projectId}
        serviceId={service.id}
        title={t('componentsServiceEnvTitle')}
        description={ru.componentsServiceEnvDescription(service.name)}
        sharedKeys={sharedKeys}
        overrideRequest={overrideRequest}
      />
      <EnvPreviewDialog
        projectId={projectId}
        service={service}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
      />
    </div>
  );
}
