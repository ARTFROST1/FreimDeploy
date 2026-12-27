import { CheckCircle2, CircleDashed, Loader2, MinusCircle, XCircle } from 'lucide-react';
import type { DeployStep, StepStatus } from '@fd/shared';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';

export interface StepInfo {
  /** Loosened from `DeployStep`: the per-service grouped variant below emits
   * a couple of step names (e.g. `env`) that aren't in the project-level
   * `DeployStep` union — any string still renders fine via STEP_LABELS'
   * fallback. */
  step: DeployStep | string;
  status: StepStatus;
  message?: string;
}

interface DeployProgressProps {
  steps: StepInfo[];
}

/**
 * Карта «имя шага → подпись». КЛЮЧИ — данные (имена шагов пайплайна, по ним
 * же собирается полоса в `ui/src/lib/deploy-steps.ts`), ЗНАЧЕНИЯ — подписи, и
 * живут они в словаре (`ui/src/i18n/components.ts`, там же причина, почему
 * термины CI остались английскими).
 *
 * Карта ШИРЕ, чем полоса: `env`, `sync` и `migrate` в ней есть, хотя
 * project-level полоса их не всегда содержит (`ui/src/lib/deploy-steps.ts`) —
 * подпись нужна и посервисным данным, и условному шагу, который появляется в
 * полосе только когда деплой его реально выполнил.
 */
const STEP_LABELS: Record<string, string> = {
  fetch: t('componentsStepFetch'),
  checkout: t('componentsStepCheckout'),
  install: t('componentsStepInstall'),
  build: t('componentsStepBuild'),
  sync: t('componentsStepSync'),
  env: t('componentsStepEnv'),
  migrate: t('componentsStepMigrate'),
  restart: t('componentsStepRestart'),
  healthcheck: t('componentsStepHealthcheck'),
};

function stepLabel(step: string): string {
  return STEP_LABELS[step] ?? step;
}

// Тем-корректные токены статусов (`--color-status-*`, packages/ui/src/styles/tokens.css)
// вместо зашитой тёмной палитры (I5, финальное ревью поставки 3): степпер
// висит `sticky top-0` на весь деплой, в светлой теме сырые `-400/-500`
// тона были нечитаемы на `bg-card`.
const statusIcon: Record<StepStatus, React.ReactNode> = {
  pending: <CircleDashed className="size-5 text-muted-foreground" />,
  running: <Loader2 className="size-5 animate-spin text-status-building" />,
  success: <CheckCircle2 className="size-5 text-status-success" />,
  failed: <XCircle className="size-5 text-status-error" />,
  skipped: <MinusCircle className="size-5 text-muted-foreground/70" />,
};

const connectorColor: Record<StepStatus, string> = {
  pending: 'bg-border',
  running: 'bg-status-building/50',
  success: 'bg-status-success/60',
  failed: 'bg-status-error/60',
  skipped: 'bg-border',
};

const ringColor: Record<StepStatus, string> = {
  pending: 'border-border',
  running:
    'border-status-building shadow-[0_0_12px_color-mix(in_srgb,var(--status-building)_35%,transparent)]',
  success: 'border-status-success/60',
  failed: 'border-status-error/60',
  skipped: 'border-border',
};

export function DeployProgress({ steps }: DeployProgressProps) {
  return (
    <div className="flex items-start gap-0 overflow-x-auto py-4">
      {steps.map((s, i) => (
        <div key={s.step} className="flex items-start">
          {/* Step node */}
          <div className="flex flex-col items-center gap-1.5">
            <div
              className={cn(
                'flex size-10 items-center justify-center rounded-full border-2 bg-background transition-all',
                ringColor[s.status],
                s.status === 'running' && 'animate-pulse',
              )}
            >
              {statusIcon[s.status]}
            </div>
            <span
              className={cn(
                'text-micro font-medium tracking-wide',
                s.status === 'running' && 'text-status-building',
                s.status === 'success' && 'text-status-success',
                s.status === 'failed' && 'text-status-error',
                s.status === 'pending' && 'text-muted-foreground',
                s.status === 'skipped' && 'text-muted-foreground/70',
              )}
            >
              {stepLabel(s.step)}
            </span>
            {s.message && (
              <span className="max-w-[72px] truncate text-center text-micro text-muted-foreground">
                {s.message}
              </span>
            )}
          </div>

          {/* Connector */}
          {i < steps.length - 1 && (
            <div className="mt-[18px] flex items-center px-1">
              <div
                className={cn(
                  'h-[2px] w-8 rounded-full transition-colors md:w-12',
                  connectorColor[
                    s.status === 'success'
                      ? 'success'
                      : steps[i + 1]?.status === 'running'
                        ? 'running'
                        : 'pending'
                  ],
                )}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * Per-service step data (D-P3-4, Task 7). Used to be rendered visually as a
 * compact dot-row (`ServiceStepGroups`) under the project-level strip above
 * — Task 1 of поставка 2 removed that component: the per-service log cards
 * (`ServiceLogCard`, spec §3.3) already carry the same information (status
 * badge + progress), so the dot row was pure duplication. The type — and the
 * data it describes, built by `buildServiceStepGroups` in
 * `deploy-console.tsx` — stays: `isGroupDone` still needs it to know when
 * each service's card can auto-collapse.
 */
export interface ServiceStepGroup {
  service: string;
  steps: StepInfo[];
}
