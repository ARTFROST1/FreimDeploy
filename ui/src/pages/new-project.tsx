import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Loader2,
  Rocket,
  Globe,
  Server,
  Zap,
  Box,
  Disc,
  FileText,
  HelpCircle,
} from 'lucide-react';
import {
  Button,
  Input,
  Label,
  Card,
  CardContent,
  Badge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@fd/uikit';
import { EnvVarEditor, type EnvVar } from '@/components/env-var-editor';
import { SearchCombobox } from '@/components/search-combobox';
import { ru, t } from '@/i18n';
import { branchComboboxOptions, repoComboboxOptions } from '@/lib/combobox';
import { computeEffectiveServiceNames } from '@/lib/service-names';
import { cn } from '@/lib/utils';
import { createProject, detectFramework, detectServices, fetchBranches } from '@/api/projects';
import { fetchGithubAppRepos, fetchGithubAppStatus } from '@/api/github-app';
import { createService } from '@/api/services';
import { hasDatabaseUrl, startFirstDeploy } from '@/lib/first-deploy';
import { HelpNote } from '@/components/help-note';
import { fetchServers } from '@/api/servers';
import { FRAMEWORK_ICONS } from '@/lib/constants';
import {
  FRAMEWORKS,
  type Framework,
  type DetectedService,
  type DetectResult,
  type ServiceRole,
  type ServiceRuntime,
} from '@fd/shared';
import {
  detectionBadges,
  prefillRootDir,
  shouldShowNothingDetectedHint,
  type DetectionBadges,
} from '@/lib/detect-provenance';
import {
  frameworkApplies,
  hasProcess,
  isStaticFramework,
  projectTypeBadge,
  projectTypeHint,
  projectTypeLabel,
  projectTypePayload,
  projectTypeRolePatch,
  projectTypeRuntimePatch,
  PROJECT_RUNTIME_OPTIONS,
  resolveProjectType,
  seedProjectType,
  servesWeb,
  workerToggleApplies,
} from '@/lib/project-type';
import {
  domainApplies,
  isProjectDomainReady,
  projectDomainPayload,
  projectDomainProblem,
} from '@/lib/new-project-domain';
import { detectErrorHint } from '@/lib/detect-error-hint';
import { mutationErrorText } from '@/lib/mutation-error';
import { duplicateEnvKeys } from '@/lib/env-scope';
import { serializeDotenv, downloadDotenvFile } from '@/lib/dotenv';

/* ---------- types ---------- */

interface FormData {
  repoUrl: string;
  branch: string;
  name: string;
  buildCmd: string;
  startCmd: string;
  port: number;
  framework: string | null;
  /**
   * What the project IS (QA F-13) — `DetectResult.runtime`/`role`, which read
   * `frostdeploy.json`; null until detection answers (or on a server too old
   * to send them), where `resolveProjectType` degrades to the old
   * framework-derived guess. `framework` alone cannot express a worker or a
   * python app, and pretending otherwise is what announced a background
   * worker as «Static site» and offered it a domain.
   */
  runtime: ServiceRuntime | null;
  role: ServiceRole | null;
  serverId: string;
  rootDir: string;
  deployTarget: string;
  /**
   * Свой домен, ROADMAP §3.1. Пусто = только адрес платформы (его выдаёт имя
   * проекта, и он работает всегда). Воркеру и проекту на guest-сервере поле не
   * показывается вовсе — см. `ui/src/lib/new-project-domain.ts`.
   */
  domain: string;
  envVars: EnvVar[];
  managedDatabase: boolean;
}

const FRAMEWORK_KEYS = Object.keys(FRAMEWORKS) as Framework[];

const INITIAL_FORM: FormData = {
  repoUrl: '',
  // No hardcoded default: a wrong guess ('main' when the repo's default is
  // 'master') used to 500 on the first deploy. The branch is now resolved
  // from GitHub (or left for the user to type) before anything is submitted.
  branch: '',
  name: '',
  buildCmd: '',
  startCmd: '',
  port: 3000,
  framework: null,
  runtime: null,
  role: null,
  serverId: '',
  rootDir: '',
  deployTarget: '',
  domain: '',
  envVars: [],
  managedDatabase: false,
};

/**
 * Step order. When the repo scan (D-P3-5) comes back with 2+ services, an
 * extra "Обнаружены сервисы" step is inserted right after Config — everyone
 * else's step numbers/labels shift accordingly. A single-/zero-service repo
 * keeps today's 4-step flow unchanged.
 */
type StepKind = 'repo' | 'config' | 'services' | 'env' | 'review';

const STEP_LABELS: Record<StepKind, string> = {
  repo: t('wizardStepRepo'),
  config: t('wizardStepConfig'),
  services: t('wizardStepServices'),
  env: t('wizardStepEnv'),
  review: t('wizardStepReview'),
};

function buildStepKinds(multiService: boolean): StepKind[] {
  return multiService
    ? ['repo', 'config', 'services', 'env', 'review']
    : ['repo', 'config', 'env', 'review'];
}

/* ---------- icon map ---------- */

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  Globe,
  Rocket,
  Server,
  Zap,
  Box,
  Disc,
  FileText,
  HelpCircle,
};

function FrameworkIcon({ framework }: { framework: string }) {
  const iconName = FRAMEWORK_ICONS[framework] ?? FRAMEWORK_ICONS['unknown'] ?? 'HelpCircle';
  const Icon = ICON_MAP[iconName] ?? HelpCircle;
  return <Icon className="h-4 w-4" />;
}

/* ---------- server selector ---------- */

function ServerSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { data: servers } = useQuery({ queryKey: ['servers'], queryFn: fetchServers });

  // Preselect: the only server, or the local one
  useEffect(() => {
    if (!value && servers?.length) {
      const preferred = servers.length === 1 ? servers[0] : servers.find((s) => s.isLocal);
      if (preferred) onChange(preferred.id);
    }
  }, [servers, value, onChange]);

  if (!servers || servers.length <= 1) return null;

  return (
    <div className="space-y-2">
      <Label htmlFor="server">{t('wizardServerLabel')}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id="server">
          <SelectValue placeholder={t('wizardServerPlaceholder')} />
        </SelectTrigger>
        <SelectContent>
          {servers.map((s) => (
            <SelectItem key={s.id} value={s.id}>
              {s.name} — {s.host}
              {s.status !== 'online' ? ` (${s.status})` : ''}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{t('wizardServerHint')}</p>
    </div>
  );
}

/**
 * GUEST servers only: where to publish the built site. The foreign web server
 * (e.g. FASTPANEL nginx) already serves this folder; we just rsync files in.
 * Hidden entirely for owner servers, which manage Caddy themselves.
 * Guest mode retired 2026-08-13 — kept for pre-existing guest servers only.
 */
function GuestDocrootField({
  serverId,
  value,
  onChange,
}: {
  serverId: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const { data: servers } = useQuery({ queryKey: ['servers'], queryFn: fetchServers });
  const server = servers?.find((s) => s.id === serverId);
  if (!server || server.profile !== 'guest') return null;

  return (
    // Нейтральный блок на токенах вместо прибитого `sky-500`: голубой в
    // системе ничего не значит (синий отдан ссылкам, см. tokens.css), а рамка
    // с заливкой из палитры Tailwind не переживает смену темы.
    <div className="space-y-2 rounded-lg border border-border bg-secondary/30 p-3">
      <Label htmlFor="deployTarget">{t('wizardGuestDocrootLabel')}</Label>
      <Input
        id="deployTarget"
        value={value}
        onChange={(e) => onChange(e.target.value.trim())}
        placeholder="/var/www/site.ru/data/www"
        className="font-mono"
      />
      {/* Фраза разорвана словом «гость» — оно выделено жирным, потому что
          профиль сервера и есть причина, по которой этот блок вообще виден. */}
      <p className="text-xs text-muted-foreground">
        {t('wizardGuestDocrootLead')} <strong>{t('wizardGuestWord')}</strong>
        {ru.wizardGuestDocrootHint(server.detectedPanel ?? t('wizardGuestUnknownPanel'))}
      </p>
    </div>
  );
}

/* ---------- helpers ---------- */

/**
 * Thrown by the multi-service create mutation once the project itself
 * exists but something after it (a `createService` call or the final
 * `triggerDeploy`) failed. Carries the project id so the error handler can
 * route to the project page instead of the plain "creation failed" toast —
 * the work already done must not look lost.
 */
class PartialFailureError extends Error {
  constructor(
    public readonly projectId: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : t('wizardPartialFailureFallback'));
  }
}

function extractRepoName(url: string): string {
  try {
    const match = url.match(/github\.com\/[^/]+\/([^/.]+)/);
    return match ? (match[1] ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '') : '';
  } catch {
    return '';
  }
}

/* ---------- Step Indicator ---------- */

function StepIndicator({ current, kinds }: { current: number; kinds: StepKind[] }) {
  return (
    <div className="flex items-center justify-center gap-0">
      {kinds.map((kind, i) => (
        <div key={kind} className="flex items-center">
          <div className="flex flex-col items-center gap-2">
            <div
              className={cn(
                'flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold transition-all duration-300',
                // `text-background`, а не `text-white`: в тёмной теме
                // `--status-success` это emerald-500, и белая галочка на нём
                // даёт ~2.3:1. Токен фона отдаёт белый в светлой теме и чёрный
                // в тёмной — читается в обеих. То же и в мастере установки.
                i + 1 < current && 'bg-status-success text-background',
                i + 1 === current && 'bg-primary text-primary-foreground ring-4 ring-primary/25',
                i + 1 > current && 'bg-secondary text-muted-foreground',
              )}
            >
              {i + 1 < current ? <Check className="h-5 w-5" /> : i + 1}
            </div>
            <span
              className={cn(
                'text-xs font-medium transition-colors duration-300',
                i + 1 === current ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {STEP_LABELS[kind]}
            </span>
          </div>

          {i < kinds.length - 1 && (
            <div
              className={cn(
                // Соединитель сжимается первым: у мультисервисного репозитория
                // шагов пять, и на узком экране полоса иначе уезжает за край.
                'mx-2 mb-6 h-0.5 w-6 shrink rounded-full transition-colors duration-300 sm:w-12 md:w-20',
                i + 1 < current ? 'bg-status-success' : 'bg-secondary',
              )}
            />
          )}
        </div>
      ))}
    </div>
  );
}

/* ---------- Step 1: Repo ---------- */

/** Small "из frostdeploy.json" chip — the repo's own config file drove this value. */
function FileProvenanceBadge() {
  return (
    <Badge variant="outline" className="border-primary/40 text-primary">
      из frostdeploy.json
    </Badge>
  );
}

function StepRepo({
  form,
  setForm,
  detecting,
  detected,
  detectError,
  detectErrorCode,
  branchesLoading,
  branches,
  branchesDefault,
  branchesError,
  repoOptions,
  reposLoading,
  reposNote,
  badges,
  showNothingDetectedHint,
}: {
  form: FormData;
  setForm: React.Dispatch<React.SetStateAction<FormData>>;
  detecting: boolean;
  detected: DetectResult | null;
  detectError: string | null;
  // The classified failure reason from the server (server/src/services/
  // detector-service.ts's classifyDetectError), attached to the thrown Error
  // by the api client (ui/src/api/client.ts). Undefined for a network error
  // or an older server that hasn't classified the failure — the hint below
  // falls back to a generic, token-agnostic message in that case.
  detectErrorCode: string | undefined;
  branchesLoading: boolean;
  branches: string[] | null;
  /** Ветка по умолчанию репозитория — только для приписки в списке. */
  branchesDefault: string | null;
  branchesError: string | null;
  /** Репозитории установленного GitHub App — подсказка, а не ограничение. */
  repoOptions: ReturnType<typeof repoComboboxOptions>;
  reposLoading: boolean;
  /** Почему списка репозиториев нет (App не установлен / GitHub не ответил). */
  reposNote: string | undefined;
  badges: DetectionBadges;
  showNothingDetectedHint: boolean;
}) {
  const onFrameworkChange = (fw: string) => {
    const config = FRAMEWORKS[fw as Framework];
    setForm((p) => ({
      ...p,
      framework: fw,
      // Every FRAMEWORKS entry is a web framework — an explicit pick therefore
      // re-decides the type too, and must not leave a stale python/worker
      // runtime behind from a detect round the owner has just overruled.
      runtime: isStaticFramework(fw) ? 'static' : 'node',
      role: 'web',
      buildCmd: config.buildCmd,
      startCmd: config.startCmd ?? '',
    }));
  };

  const type = resolveProjectType(form);
  const typeBadge = projectTypeBadge(detected, form);
  // Only claim a type when something actually decided one — «Node-приложение»
  // for a repo we could not read at all would be the same overconfidence
  // F-13 was about, just pointing the other way.
  const typeKnown = form.runtime !== null || form.framework !== null;
  const showFrameworkPicker = !detecting && (detected !== null || form.framework || detectError);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t('wizardRepoTitle')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('wizardRepoSubtitle')}</p>
      </div>

      {/* Имена `frostdeploy.json` и термины `Статика`/`Node` разрывают фразы
          не ради вёрстки: первое — файл на диске клиента (в словарь ему
          нельзя), вторые выделены жирным как названия двух режимов. */}
      <HelpNote title={t('wizardHelpTitle')}>
        <ol>
          <li>
            {t('wizardHelpConfigLead')} <code>frostdeploy.json</code> {t('wizardHelpConfigTail')}
          </li>
          <li>
            <strong>{t('wizardHelpStaticTerm')}</strong> {t('wizardHelpStaticTail')}{' '}
            <strong>{t('wizardHelpNodeTerm')}</strong> {t('wizardHelpNodeTail')}
          </li>
          <li>
            {t('wizardHelpSecretsLead')} <strong>{t('wizardStepEnv')}</strong>{' '}
            {t('wizardHelpSecretsTail')}
          </li>
          <li>{t('wizardHelpAtomic')}</li>
        </ol>
      </HelpNote>

      {/* ROADMAP §3.26: репозиторий больше не набирается с нуля. Установленный
          GitHub App уже видит доступные репозитории (на живой инсталляции —
          70), и панель их перечисляет; владелец выбирает из списка вместо
          похода на GitHub за URL. Ручной ввод при этом ПЕРВЫЙ КЛАСС, а не
          аварийный выход: репозиторий вне установки App и не-GitHub хостинг
          задаются только так. */}
      <div className="space-y-2">
        <Label htmlFor="repoUrl">{t('wizardRepoLabel')}</Label>
        <SearchCombobox
          id="repoUrl"
          value={form.repoUrl}
          onChange={(repoUrl) => setForm((p) => ({ ...p, repoUrl }))}
          options={repoOptions}
          loading={reposLoading}
          placeholder="https://github.com/user/repo"
          searchPlaceholder={t('wizardRepoSearchPlaceholder')}
          emptyText={t('wizardRepoEmpty')}
          unavailableNote={reposNote}
        />
      </div>

      {/* ROADMAP §3.28: ветка была `<Select>` — список без поиска, в котором
          `feature/…` из полусотни искали глазами. Тот же комбобокс, тот же
          ручной ввод: ветки может ещё не быть в момент создания проекта. */}
      <div className="space-y-2">
        <Label htmlFor="branch">{t('wizardBranchLabel')}</Label>
        <SearchCombobox
          id="branch"
          value={form.branch}
          onChange={(branch) => setForm((p) => ({ ...p, branch }))}
          options={branchComboboxOptions(branches ?? [], branchesDefault ?? undefined)}
          loading={branchesLoading}
          placeholder="main"
          searchPlaceholder={t('wizardBranchSearchPlaceholder')}
          emptyText={t('wizardBranchEmpty')}
          unavailableNote={branchesError ? ru.wizardBranchesUnavailable(branchesError) : undefined}
        />
        {branchesError && !branchesLoading && (
          <p className="text-xs text-muted-foreground">
            {ru.wizardBranchesFallbackHint(branchesError)}
          </p>
        )}
      </div>

      {detecting && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('wizardDetecting')}
        </div>
      )}

      {detectError && !detecting && (
        <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm space-y-1">
          <p className="text-sm font-medium text-status-warning">{t('wizardDetectFailedTitle')}</p>
          <p className="text-xs text-muted-foreground">{detectError}</p>
          {/* Task 4: the hint follows the classified reason instead of a
              fixed "check URL and token" line that blamed credentials even
              for a timeout or a not-found repo. */}
          <p className="text-xs text-muted-foreground">{detectErrorHint(detectErrorCode)}</p>
        </div>
      )}

      {/* frostdeploy.json exists but failed to parse/validate — deploy will
          reject it with this exact error, so surface it before Create rather
          than after (task 3, §3). Detection itself still ran and is shown below. */}
      {detected?.configWarning && !detecting && (
        <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3 text-sm space-y-1">
          {/* Имя файла-контракта остаётся литералом: в словаре ему не место. */}
          <p className="text-sm font-medium text-status-warning">
            frostdeploy.json {t('wizardConfigWarningTitle')}
          </p>
          <p className="text-xs text-muted-foreground">{detected.configWarning}</p>
        </div>
      )}

      {/* Nothing found at all — the framework/build/start shown below is a
          placeholder guess, not a finding (plan §2.2). Say so plainly instead
          of presenting it with the same confidence as a real detection. */}
      {showNothingDetectedHint && !detecting && (
        <div className="rounded-md border border-status-warning/40 bg-status-warning/10 p-3">
          <p className="text-sm text-status-warning">
            {t('wizardNothingDetectedLead')} <code>package.json</code>
            {t('wizardNothingDetectedTail')}
          </p>
        </div>
      )}

      {showFrameworkPicker && (
        <div className="rounded-lg border border-border bg-secondary/30 p-4 space-y-3">
          {/* Тип проекта, а не фреймворк (QA F-13): FRAMEWORKS не умеет
              выразить ни фоновый процесс, ни python — оба падали на заглушку
              «Static Site», и мастер объявлял воркер статическим сайтом. */}
          {/* ROADMAP §8.11а: тип проекта СМЕНЯЕМ руками. Раньше единственным
              переключателем был выбор фреймворка, а он умеет только
              web-node/static — соврал `frostdeploy.json` (или его нет, а
              репозиторий это python-бот без маркеров), и поправить тип до
              создания проекта было нечем: строка сама исправляется только на
              первом деплое, когда `resolveDeployConfig` перечитает файл. */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="runtime">{t('wizardProjectTypeLabel')}</Label>
              {typeBadge === 'file' && <FileProvenanceBadge />}
              {typeBadge === 'auto' && (
                <span className="text-xs text-muted-foreground">{t('wizardDetectedAuto')}</span>
              )}
              {!typeKnown && (
                <span className="text-xs text-status-warning">{t('wizardTypeUnknown')}</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <Select
                value={type.runtime}
                onValueChange={(runtime) =>
                  setForm((p) => ({
                    ...p,
                    ...projectTypeRuntimePatch(p, runtime as ServiceRuntime),
                  }))
                }
              >
                <SelectTrigger id="runtime" className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROJECT_RUNTIME_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {/* У статики процесса нет вовсе, и `createProjectSchema` пару
                  static+worker отвергает — тумблер не показываем, а не
                  показываем выключенным: выключенный обещает, что его можно
                  включить. */}
              {workerToggleApplies(type.runtime) && (
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    id="worker"
                    checked={type.role === 'worker'}
                    onCheckedChange={(checked) =>
                      setForm((p) => ({ ...p, ...projectTypeRolePatch(p, checked) }))
                    }
                  />
                  {t('wizardWorkerToggle')}
                </label>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {projectTypeLabel(type)} — {projectTypeHint(type)}
            </p>
          </div>
          {frameworkApplies(type) && (
            <div className="space-y-2">
              <Label htmlFor="framework">{t('wizardFrameworkLabel')}</Label>
              <Select value={form.framework ?? undefined} onValueChange={onFrameworkChange}>
                <SelectTrigger id="framework">
                  <SelectValue placeholder={t('wizardFrameworkPlaceholder')}>
                    {form.framework && (
                      <span className="flex items-center gap-2">
                        <FrameworkIcon framework={form.framework} />
                        {FRAMEWORKS[form.framework as Framework]?.name ?? form.framework}
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {FRAMEWORK_KEYS.map((fw) => (
                    <SelectItem key={fw} value={fw}>
                      <span className="flex items-center gap-2">
                        <FrameworkIcon framework={fw} />
                        {FRAMEWORKS[fw].name}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {badges.framework === 'file' && <FileProvenanceBadge />}
              {badges.framework === 'auto' && (
                <p className="text-xs text-muted-foreground">{t('wizardDetectedAuto')}</p>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <span className="text-muted-foreground">{t('wizardBuildTerm')}</span>{' '}
              <code className="text-xs bg-secondary px-1.5 py-0.5 rounded">
                {form.buildCmd || '—'}
              </code>
              {badges.buildCmd === 'file' && (
                <span className="ml-2 inline-block align-middle">
                  <FileProvenanceBadge />
                </span>
              )}
            </div>
            {hasProcess(type) && (
              <div>
                <span className="text-muted-foreground">{t('wizardStartTerm')}</span>{' '}
                <code className="text-xs bg-secondary px-1.5 py-0.5 rounded">
                  {form.startCmd || '—'}
                </code>
                {badges.startCmd === 'file' && (
                  <span className="ml-2 inline-block align-middle">
                    <FileProvenanceBadge />
                  </span>
                )}
              </div>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('wizardCommandsEditable')}</p>
        </div>
      )}
    </div>
  );
}

/* ---------- Step 2: Config ---------- */

function StepConfig({
  form,
  setForm,
  isGuest,
  badges,
}: {
  form: FormData;
  setForm: React.Dispatch<React.SetStateAction<FormData>>;
  isGuest: boolean;
  badges: DetectionBadges;
}) {
  // A static site or a guest deploy has no runtime process → no start command
  // (AUDIT T3.4). The type — not the framework — decides that now (QA F-13):
  // a worker and a python app both look 'static' through the framework lens.
  const type = resolveProjectType(form);
  const hasRuntime = hasProcess(type) && !isGuest;
  // A port belongs to something that answers requests. A worker has none —
  // and `serviceEntrySchema` forbids it a domain — so the wizard must not
  // show it a port, an address, or anything else it will never get.
  const hasAddress = hasRuntime && servesWeb(type);
  // ROADMAP §3.1: домен спрашивается сразу, а не отдельным походом на вкладку
  // «Домен» после первого деплоя. Воркеру и guest-серверу поля нет вовсе —
  // см. `ui/src/lib/new-project-domain.ts`.
  const showDomain = domainApplies(type, isGuest);
  const domainProblem = projectDomainProblem(form.domain);
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t('wizardConfigTitle')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('wizardConfigSubtitle')}</p>
      </div>

      {(form.runtime !== null || form.framework !== null) && (
        <div className="space-y-1">
          <Label>{t('wizardProjectTypeLabel')}</Label>
          <div>
            <Badge variant="secondary">{projectTypeLabel(type)}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{projectTypeHint(type)}</p>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="name">{t('wizardProjectNameLabel')}</Label>
        <Input
          id="name"
          value={form.name}
          onChange={(e) => {
            const v = e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '');
            setForm((p) => ({ ...p, name: v }));
          }}
          placeholder="my-project"
        />
        <p className="text-xs text-muted-foreground">{t('wizardProjectNameHint')}</p>
      </div>

      <ServerSelect
        value={form.serverId}
        onChange={(serverId) => setForm((p) => ({ ...p, serverId }))}
      />

      <GuestDocrootField
        serverId={form.serverId}
        value={form.deployTarget}
        onChange={(deployTarget) => setForm((p) => ({ ...p, deployTarget }))}
      />

      {showDomain && (
        <div className="space-y-2">
          <Label htmlFor="domain">{t('wizardDomainLabel')}</Label>
          <Input
            id="domain"
            value={form.domain}
            onChange={(e) => setForm((p) => ({ ...p, domain: e.target.value.trim() }))}
            placeholder="example.com"
            aria-invalid={!!domainProblem}
            aria-describedby={domainProblem ? 'domain-error' : undefined}
          />
          {/* Состояние поля («адрес не подходит»), а не разрушающее действие →
              `text-status-error`. `text-destructive` в тёмной теме — заливка
              #7f1d1d, как текст она нечитаема (см. tokens.css). */}
          {domainProblem ? (
            <p id="domain-error" className="text-xs text-status-error">
              {domainProblem}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t('wizardDomainHint')}</p>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Label htmlFor="buildCmd">{t('wizardBuildCmdLabel')}</Label>
            {badges.buildCmd === 'file' && <FileProvenanceBadge />}
          </div>
          <Input
            id="buildCmd"
            value={form.buildCmd}
            onChange={(e) => setForm((p) => ({ ...p, buildCmd: e.target.value }))}
            placeholder="npm run build"
          />
        </div>
        {hasRuntime && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Label htmlFor="startCmd">{t('wizardStartCmdLabel')}</Label>
              {badges.startCmd === 'file' && <FileProvenanceBadge />}
            </div>
            <Input
              id="startCmd"
              value={form.startCmd}
              onChange={(e) => setForm((p) => ({ ...p, startCmd: e.target.value }))}
              placeholder="npm start"
            />
          </div>
        )}
      </div>

      {hasAddress && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="port">{t('wizardPortLabel')}</Label>
            <Input id="port" value={form.port} disabled className="opacity-60" />
            <p className="text-xs text-muted-foreground">{t('wizardPortHint')}</p>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Label htmlFor="rootDir">{t('wizardRootDirLabel')}</Label>
          {badges.rootDir === 'file' && <FileProvenanceBadge />}
        </div>
        <Input
          id="rootDir"
          value={form.rootDir}
          onChange={(e) => setForm((p) => ({ ...p, rootDir: e.target.value }))}
          // Речь интерфейса — русская; по-английски остаётся только сам термин
          // `Root Directory` в подписи поля (решение владельца: технические
          // термины панели не переводятся).
          placeholder={t('wizardRootDirPlaceholder')}
        />
        {/* Образец пути остаётся литералом: его копируют, а не читают. */}
        <p className="text-xs text-muted-foreground">
          {t('wizardRootDirHintLead')} <code className="text-foreground">apps/frontend</code>
          {t('wizardRootDirHintTail')}
        </p>
      </div>
    </div>
  );
}

/* ---------- Step 3: Env ---------- */

function StepEnv({
  form,
  setForm,
  isGuest,
}: {
  isGuest: boolean;
  form: FormData;
  setForm: React.Dispatch<React.SetStateAction<FormData>>;
}) {
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t('wizardEnvTitle')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('wizardEnvSubtitle')}</p>
      </div>

      {!isGuest && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="managedDatabase">{t('wizardDatabaseLabel')}</Label>
            <Switch
              id="managedDatabase"
              checked={form.managedDatabase && !hasDatabaseUrl(form.envVars)}
              disabled={hasDatabaseUrl(form.envVars)}
              onCheckedChange={(managedDatabase) => setForm((p) => ({ ...p, managedDatabase }))}
              aria-describedby="managedDatabaseHint"
            />
          </div>
          <p id="managedDatabaseHint" className="text-xs text-muted-foreground">
            {t(hasDatabaseUrl(form.envVars) ? 'wizardDatabaseExternalHint' : 'wizardDatabaseHint')}
          </p>
        </div>
      )}

      <EnvVarEditor
        vars={form.envVars}
        onChange={(envVars) => setForm((p) => ({ ...p, envVars }))}
        duplicateKeys={duplicateEnvKeys(form.envVars)}
        // Nothing here is ever masked — the wizard's rows never round-tripped
        // through the server, so unlike `EnvEditorCard` there's no secret to
        // reveal first; export is a synchronous local serialize.
        onExportClick={() => downloadDotenvFile('.env', serializeDotenv(form.envVars))}
      />
    </div>
  );
}

/* ---------- Step: Detected services (D-P3-5) ---------- */

/** One reviewable row for a detected service — the wizard's editable copy of a `DetectedService`. */
export interface ServiceRowState {
  detected: DetectedService;
  /** The first row is always checked — it becomes the project itself. */
  checked: boolean;
  rootDir: string;
  outputDir: string;
  buildCmd: string;
  startCmd: string;
}

function detectedServiceToRow(detected: DetectedService): ServiceRowState {
  return {
    detected,
    checked: true,
    rootDir: detected.rootDir ?? '',
    outputDir: detected.outputDir ?? '',
    buildCmd: detected.buildCmd ?? '',
    startCmd: detected.startCmd ?? '',
  };
}

function StepServices({
  rows,
  setRows,
  effectiveNames,
}: {
  rows: ServiceRowState[];
  setRows: React.Dispatch<React.SetStateAction<ServiceRowState[]>>;
  /** Post-dedup name per row (see `computeEffectiveServiceNames` в
   * `ui/src/lib/service-names.ts`) — what will actually be submitted, shown
   * here so the badge never lies about it. */
  effectiveNames: string[];
}) {
  const update = (index: number, patch: Partial<ServiceRowState>) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t('wizardServicesTitle')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('wizardServicesSubtitle')}</p>
      </div>

      <div className="space-y-3">
        {rows.map((row, i) => {
          const effectiveName = effectiveNames[i] ?? row.detected.name;
          const renamed = effectiveName !== row.detected.name;
          return (
            <Card key={row.detected.name} className={cn(i === 0 && 'border-primary/50')}>
              <CardContent className="p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {/* `min-w-0` + `flex-wrap`: приписка «переименовано из …»
                      длиннее самого имени и на узком экране выталкивала бейджи
                      рантайма и роли за край карточки. */}
                  <label className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
                    <input
                      type="checkbox"
                      checked={row.checked}
                      disabled={i === 0}
                      onChange={(e) => update(i, { checked: e.target.checked })}
                      className="h-4 w-4 shrink-0 rounded border-input accent-primary disabled:opacity-60"
                    />
                    <span className="font-mono">{effectiveName}</span>
                    {i === 0 && (
                      <span className="font-normal text-xs text-muted-foreground">
                        {t('wizardServicesPrimaryNote')}
                      </span>
                    )}
                    {renamed && (
                      <span className="font-normal text-xs text-status-warning">
                        {ru.wizardServiceRenamed(row.detected.name)}
                      </span>
                    )}
                  </label>
                  <div className="flex gap-1.5">
                    <Badge variant="secondary">{row.detected.runtime}</Badge>
                    <Badge variant="secondary">{row.detected.role}</Badge>
                    {row.detected.fromConfig && <FileProvenanceBadge />}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">
                      {t('wizardRootDirLabel')}
                    </Label>
                    <Input
                      value={row.rootDir}
                      onChange={(e) => update(i, { rootDir: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">
                      {t('wizardOutputDirLabel')}
                    </Label>
                    <Input
                      value={row.outputDir}
                      onChange={(e) => update(i, { outputDir: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">
                      {t('wizardBuildCmdLabel')}
                    </Label>
                    <Input
                      value={row.buildCmd}
                      onChange={(e) => update(i, { buildCmd: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">
                      {t('wizardStartCmdLabel')}
                    </Label>
                    <Input
                      value={row.startCmd}
                      onChange={(e) => update(i, { startCmd: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

/* ---------- Step 4: Review ---------- */

function StepReview({
  form,
  isGuest,
  extraServices,
  badges,
  detected,
}: {
  form: FormData;
  isGuest: boolean;
  /** Only for the type's provenance chip — everything else comes from `form`. */
  detected: DetectResult | null;
  /** Additional (non-primary) services the wizard will also create, paired
   * with their post-dedup name — empty outside the multi-service flow. */
  extraServices?: { row: ServiceRowState; name: string }[];
  /** Same per-field provenance badges Step 1/2 use — this is the LAST screen
   * before Create, so it's exactly where the user needs to see "the repo is
   * driving this" (or isn't) most (task 3 review finding: plan §2.2's
   * motivating bug was this screen showing a guess with full confidence). */
  badges: DetectionBadges;
}) {
  // Same type-driven rules as the config step (QA F-13) — the last screen
  // before Create is exactly where «Static site» for a worker was fatal.
  const type = resolveProjectType(form);
  const typeBadge = projectTypeBadge(detected, form);
  const typeKnown = form.runtime !== null || form.framework !== null;
  const hasRuntime = hasProcess(type) && !isGuest;
  const hasAddress = hasRuntime && servesWeb(type);
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t('wizardReviewTitle')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('wizardReviewSubtitle')}</p>
      </div>

      <div className="space-y-4 text-sm">
        <Row label={t('wizardRepoLabel')} value={form.repoUrl} />
        <Row label={t('wizardBranchLabel')} value={form.branch} />
        <Row label={t('wizardProjectNameLabel')} value={form.name} />
        {typeKnown && (
          <div className="flex items-start justify-between gap-3">
            <span className="text-muted-foreground">{t('wizardReviewType')}</span>
            <div className="flex items-center gap-2">
              <Badge variant="secondary">{projectTypeLabel(type)}</Badge>
              {typeBadge === 'file' && <FileProvenanceBadge />}
            </div>
          </div>
        )}
        {/* Фоновому процессу ни порт, ни адрес не выдаются — сказать это прямо
            на последнем экране перед «Создать», а не молча спрятать поля. */}
        {typeKnown && !servesWeb(type) && (
          <p className="text-xs text-muted-foreground">{projectTypeHint(type)}</p>
        )}
        {form.framework && frameworkApplies(type) && (
          <div className="flex items-start justify-between gap-3">
            <span className="text-muted-foreground">{t('wizardFrameworkLabel')}</span>
            <div className="flex items-center gap-2">
              <FrameworkIcon framework={form.framework} />
              <Badge variant="secondary">{form.framework}</Badge>
              {badges.framework === 'file' && <FileProvenanceBadge />}
            </div>
          </div>
        )}
        <div className="flex items-start justify-between gap-3">
          <span className="shrink-0 text-muted-foreground">{t('wizardBuildCmdLabel')}</span>
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 break-all rounded bg-secondary px-1.5 py-0.5 font-mono text-xs">
              {form.buildCmd || '—'}
            </span>
            {badges.buildCmd === 'file' && <FileProvenanceBadge />}
          </span>
        </div>
        {hasRuntime && (
          <div className="flex items-start justify-between gap-3">
            <span className="shrink-0 text-muted-foreground">{t('wizardStartCmdLabel')}</span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 break-all rounded bg-secondary px-1.5 py-0.5 font-mono text-xs">
                {form.startCmd || '—'}
              </span>
              {badges.startCmd === 'file' && <FileProvenanceBadge />}
            </span>
          </div>
        )}
        {isGuest && form.deployTarget && (
          <Row label={t('wizardReviewPublishDir')} value={form.deployTarget} mono />
        )}
        {form.rootDir && (
          <div className="flex items-start justify-between gap-3">
            <span className="shrink-0 text-muted-foreground">{t('wizardRootDirLabel')}</span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 break-all rounded bg-secondary px-1.5 py-0.5 font-mono text-xs">
                {form.rootDir}
              </span>
              {badges.rootDir === 'file' && <FileProvenanceBadge />}
            </span>
          </div>
        )}
        {hasAddress && <Row label={t('wizardPortLabel')} value={String(form.port)} />}
        {!isGuest && form.managedDatabase && !hasDatabaseUrl(form.envVars) && (
          <Row label={t('wizardDatabaseLabel')} value={t('wizardDatabaseReview')} />
        )}
        {/* ROADMAP §3.1: адрес виден на последнем экране перед «Создать» —
            иначе набранный домен исчезает из виду ровно там, где решают. */}
        {domainApplies(type, isGuest) && (
          <Row
            label={t('wizardReviewDomain')}
            value={form.domain || t('wizardDomainPlatformOnly')}
            mono={!!form.domain}
          />
        )}
        <div className="flex items-start justify-between gap-3">
          <span className="text-muted-foreground">{t('wizardEnvTitle')}</span>
          <span className="text-right">
            {form.envVars.length > 0 ? ru.wizardEnvCount(form.envVars.length) : '—'}
          </span>
        </div>
        {form.envVars.length > 0 && (
          <div className="rounded-lg border border-border bg-secondary/30 p-3 space-y-1">
            {form.envVars.map((v, i) => (
              <div key={i} className="flex justify-between gap-3 font-mono text-xs">
                <span className="min-w-0 break-all">{v.key || t('wizardEnvEmptyKey')}</span>
                <span className="min-w-0 break-all text-right text-muted-foreground">
                  {v.isSecret ? '••••••' : v.value}
                </span>
              </div>
            ))}
          </div>
        )}
        {extraServices && extraServices.length > 0 && (
          <div className="flex items-start justify-between gap-3">
            <span className="text-muted-foreground">{t('wizardReviewExtraServices')}</span>
            <div className="flex flex-wrap justify-end gap-1.5">
              {extraServices.map(({ row, name }) => (
                <Badge key={row.detected.name} variant="secondary" className="font-mono">
                  {name}
                </Badge>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    // `gap-3` + `min-w-0` + перенос по символам: строка «Репозиторий» несёт
    // полный URL, и на узком экране он раздвигал карточку мастера за вьюпорт —
    // `justify-between` не сжимает содержимое, он только раскладывает его.
    <div className="flex items-start justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span
        className={cn(
          'min-w-0 break-all text-right',
          mono && 'rounded bg-secondary px-1.5 py-0.5 font-mono text-xs',
        )}
      >
        {value}
      </span>
    </div>
  );
}

/* ---------- Page ---------- */

export default function NewProjectPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [step, setStep] = useState(1);
  const [form, setForm] = useState<FormData>(INITIAL_FORM);

  const { data: servers } = useQuery({ queryKey: ['servers'], queryFn: fetchServers });
  const isGuest = servers?.find((s) => s.id === form.serverId)?.profile === 'guest';

  /* --- репозитории установки GitHub App (ROADMAP §3.26) ---
   * Подсказка, а не ограничение: список спрашивается ТОЛЬКО когда App
   * установлен (иначе роут ответит 502 и вместо подсказки владелец получит
   * ошибку), и его отсутствие ничего не блокирует — поле остаётся ручным.
   * `GET /api/github-app/repos` ходит в GitHub, поэтому длинный `staleTime`:
   * мастер открывают подряд, парк репозиториев за минуту не меняется. */
  const { data: githubAppStatus } = useQuery({
    queryKey: ['github-app-status'],
    queryFn: fetchGithubAppStatus,
    staleTime: 5 * 60_000,
  });
  const appInstalled = githubAppStatus?.installed === true;
  const reposQuery = useQuery({
    queryKey: ['github-app-repos'],
    queryFn: fetchGithubAppRepos,
    enabled: appInstalled,
    staleTime: 5 * 60_000,
  });
  const repoOptions = useMemo(() => repoComboboxOptions(reposQuery.data ?? []), [reposQuery.data]);
  /**
   * Почему списка нет. Пустая выпадашка без объяснения читается как
   * «репозиториев не осталось», а причина всегда одна из двух и обе
   * исправимы — поэтому она названа прямо в выпадашке.
   */
  const reposNote = !appInstalled
    ? t('wizardReposNoteNoApp')
    : reposQuery.error
      ? t('wizardReposNoteFailed')
      : undefined;

  /* --- branches (debounced): default branch + list for the branch picker --- */
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branches, setBranches] = useState<string[] | null>(null);
  /** Ветка по умолчанию репозитория — только приписка «по умолчанию» в списке. */
  const [branchesDefault, setBranchesDefault] = useState<string | null>(null);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const branchesDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const runBranches = useCallback(async (url: string, isStale: () => boolean) => {
    setBranchesLoading(true);
    setBranchesError(null);
    try {
      const result = await fetchBranches(url);
      // A faster-resolving request for a repo pasted afterwards may have
      // already landed by the time this one comes back — discard a
      // response that no longer matches the latest run (AUDIT: paste repo
      // A then quickly repo B, A's slower response used to overwrite B's
      // branch list/selection while the URL field showed B).
      if (isStale()) return;
      setBranches(result.branches);
      setBranchesDefault(result.defaultBranch);
      setForm((p) => ({ ...p, branch: result.defaultBranch }));
    } catch (err) {
      if (isStale()) return;
      // A private repo without a PAT, a network error, or a repo GitHub simply
      // doesn't recognise — none of those should block the wizard. Fall back
      // to a plain text field so the user can still type a branch by hand.
      setBranches(null);
      setBranchesDefault(null);
      setBranchesError(err instanceof Error ? err.message : t('wizardBranchesFetchFailed'));
      setForm((p) => ({ ...p, branch: p.branch || 'main' }));
    } finally {
      if (!isStale()) setBranchesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (branchesDebounceRef.current !== null) clearTimeout(branchesDebounceRef.current);
    if (!form.repoUrl || !form.repoUrl.includes('github.com')) {
      setBranches(null);
      setBranchesDefault(null);
      setBranchesError(null);
      setBranchesLoading(false);
      return;
    }
    setBranchesLoading(true);
    // Per-run staleness token: flipped by this effect's own cleanup, so a
    // response for a repo the user has since navigated away from (or an
    // unmounted page) is ignored instead of applied out of order.
    let stale = false;
    branchesDebounceRef.current = setTimeout(() => {
      runBranches(form.repoUrl, () => stale);
    }, 500);
    return () => {
      stale = true;
      if (branchesDebounceRef.current !== null) clearTimeout(branchesDebounceRef.current);
    };
    // Deliberately NOT depending on form.branch: this effect resolves the
    // branch for a repo, it shouldn't re-fire every time the user (or
    // runBranches itself) changes it.
  }, [form.repoUrl, runBranches]);

  /* --- detect framework (debounced) --- */
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<DetectResult | null>(null);
  const [detectError, setDetectError] = useState<string | null>(null);
  // The classified failure code (DETECT_AUTH / DETECT_TIMEOUT / ...) the
  // server attached to a non-2xx /detect response — read off the thrown
  // Error's `.code` (ui/src/api/client.ts already sets it from
  // `json.error.code`). Drives which hint detectErrorHint shows; kept
  // separate from `detectError` (the message text) so the two can vary
  // independently without re-parsing the message.
  const [detectErrorCode, setDetectErrorCode] = useState<string | undefined>(undefined);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Finding I-4: the (repoUrl, branch, rootDir) that runDetect's OWN
  // `prefillRootDir` call most recently wrote into `form.rootDir` — consulted
  // by the debounce effect below, which now depends on `form.rootDir` too (so
  // that typing a root dir actually re-runs detection scoped to it — see the
  // effect's comment for why that dependency was missing before). Without
  // this, the prefill's own form update would immediately re-trigger the
  // effect and send that same value back to /detect as `root_dir` — which the
  // server treats as user-typed input (`sources.rootDir: 'user'`), flipping
  // the "из frostdeploy.json" chip off right after it appeared, for a rerun
  // that can only ever reproduce the same result. Keyed on repoUrl+branch too
  // so switching to a different repo that happens to leave the same rootDir
  // text in the field is never mistaken for an echo of this prefill.
  const prefillContextRef = useRef<{ repoUrl: string; branch: string; rootDir: string } | null>(
    null,
  );

  // Multi-service repo scan (D-P3-5): run right after the single-service
  // detect above resolves (success or failure — a repo can still carry
  // several service directories even if the root itself has no
  // frostdeploy-recognisable framework). `serviceRows.length >= 2` gates the
  // extra "Обнаружены сервисы" wizard step; 0-1 leaves the flow unchanged.
  const [serviceRows, setServiceRows] = useState<ServiceRowState[]>([]);
  const multiService = serviceRows.length >= 2;
  // B0 fix: a SINGLE detected service used to be discarded entirely (only
  // `serviceRows.length >= 2` was captured), so a standalone python/worker
  // repo fell through to the plain `mutation` below, which only knows
  // `form.framework`/derived `kind` — never `runtime`/`role`. That created
  // e.g. a python worker repo as a `kind:'static'` project, which then
  // deployed down the static branch and failed looking for a build output
  // dir that a worker never produces. Captured here so the plain mutation
  // can special-case a python/worker single service without touching the
  // node/static happy path at all.
  const [singleService, setSingleService] = useState<DetectedService | null>(null);
  // Post-dedup name per `serviceRows` entry (index-aligned) — recomputed
  // whenever the detected rows change, and the single source of truth for
  // both what the "Обнаружены сервисы" step displays and what actually gets
  // submitted to `createService`, so the two can never disagree.
  const effectiveServiceNames = useMemo(
    () => computeEffectiveServiceNames(serviceRows),
    [serviceRows],
  );

  // Provenance chips (task 3): per-field "did this come from the repo's own
  // frostdeploy.json" badges, plus the honest "nothing found" hint — both
  // pure functions of `detected` + current form state, see
  // ui/src/lib/detect-provenance.ts. Suppressing the hint when multi-service
  // rows exist (or the single service came from the file) covers the Task 2
  // carried finding: a repo configured purely via `services[]` still reports
  // `nothingDetected: true` from the single-service /detect endpoint.
  const detectionFieldBadges: DetectionBadges = useMemo(
    () =>
      detectionBadges(detected, {
        framework: form.framework,
        buildCmd: form.buildCmd,
        startCmd: form.startCmd,
        rootDir: form.rootDir,
      }),
    [detected, form.framework, form.buildCmd, form.startCmd, form.rootDir],
  );
  const showNothingDetectedHint = shouldShowNothingDetectedHint(detected, {
    hasMultiServiceRows: multiService,
    singleServiceFromConfig: !!singleService?.fromConfig,
  });

  const runDetect = useCallback(
    async (url: string, branch: string, rootDir: string, isStale: () => boolean) => {
      setDetecting(true);
      setDetectError(null);
      setDetectErrorCode(undefined);
      // The name comes from the URL, not from detection - a repo that cannot be
      // reached should still leave a usable form behind.
      setForm((p) => ({ ...p, name: p.name || extractRepoName(url) }));
      // Kept across both requests below so the type seed (QA F-13) can weigh
      // /detect's answer against the repo scan's — see `seedProjectType`.
      let detectResult: DetectResult | null = null;
      try {
        // Finding I-4: `rootDir` reaches the server now — otherwise the
        // "user rootDir beats file rootDir" precedence detector-service.ts
        // implements was unreachable from the wizard, and typing a Root
        // directory per the honest "nothing found" hint never re-ran
        // detection scoped to it.
        const result = await detectFramework(url, branch || undefined, rootDir);
        // Same out-of-order hazard as the branch fetch: discard a response
        // for a repo/branch combination that's no longer current.
        if (isStale()) return;
        detectResult = result;
        setDetected(result);
        setForm((p) => {
          // Monorepo case: frostdeploy.json declared its own rootDir —
          // prefill it, but never clobber a value the user already typed
          // (task 3, §2). Record the prefill in `prefillContextRef` (see its
          // doc comment) whenever it actually changes the field, so the
          // debounce effect below can recognize its own echo and not refire.
          const nextRootDir = prefillRootDir(result, p.rootDir);
          if (nextRootDir !== p.rootDir) {
            prefillContextRef.current = { repoUrl: url, branch, rootDir: nextRootDir };
          }
          // QA F-13: runtime/role come from the SAME response as everything
          // else here — `/detect` is the only endpoint that reads
          // frostdeploy.json, so this is where a file-declared worker or a
          // python app stops being invisible to the wizard.
          const seeded = seedProjectType(result, null);
          return {
            ...p,
            framework: result.framework,
            runtime: seeded?.runtime ?? null,
            role: seeded?.role ?? null,
            // buildCmd/startCmd are nullable in DetectResult now (frostdeploy.json
            // can declare `build.command: null` — no build step) — the form's own
            // fields stay plain strings, so collapse null to '' here rather than
            // widening FormData's type everywhere it's used.
            buildCmd: result.buildCmd ?? '',
            startCmd: result.startCmd ?? '',
            rootDir: nextRootDir,
          };
        });
      } catch (err) {
        if (isStale()) return;
        // Swallowing this left the spinner vanishing with nothing in its place,
        // so a broken PAT or a private repo looked like "nothing happened".
        setDetected(null);
        // The type came from the response that just failed — drop it too,
        // rather than keep showing a type nothing stands behind.
        setForm((p) => ({ ...p, runtime: null, role: null }));
        setDetectError(err instanceof Error ? err.message : t('wizardDetectFallbackError'));
        // `.code` is attached by the api client only for a classified server
        // response (DETECT_AUTH/DETECT_TIMEOUT/...); a network error or an
        // older server leaves it undefined, which detectErrorHint treats as
        // "unknown" — generic, token-agnostic hint.
        setDetectErrorCode(
          err instanceof Error && 'code' in err
            ? (err as Error & { code?: string }).code
            : undefined,
        );
      } finally {
        if (!isStale()) setDetecting(false);
      }

      // Best-effort — a repo scan failure must never block the wizard, the
      // single-service flow above already covers that case.
      try {
        const { services } = await detectServices(url, branch || undefined);
        if (isStale()) return;
        setServiceRows(services.length >= 2 ? services.map(detectedServiceToRow) : []);
        const single = services.length === 1 ? (services[0] ?? null) : null;
        setSingleService(single);
        // The scan walks subdirectories, so it can name a type /detect (run
        // against the repo root) had no evidence for — but never overrules a
        // type frostdeploy.json or a real framework already decided.
        const seeded = seedProjectType(detectResult, single);
        if (seeded) setForm((p) => ({ ...p, runtime: seeded.runtime, role: seeded.role }));
      } catch {
        if (isStale()) return;
        setServiceRows([]);
        setSingleService(null);
      }
    },
    [],
  );

  useEffect(() => {
    if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    // Wait for the branch to resolve first (successfully or not) — otherwise
    // this fires once with the not-yet-resolved branch and again right after,
    // double-hitting the detect endpoint on every repo change.
    if (!form.repoUrl || !form.repoUrl.includes('github.com') || branchesLoading || !form.branch) {
      setDetected(null);
      setDetectError(null);
      setDetectErrorCode(undefined);
      setServiceRows([]);
      setSingleService(null);
      prefillContextRef.current = null;
      return;
    }

    // Finding I-4: `form.rootDir` is now a dependency (below) so that typing
    // a Root directory actually re-runs detection scoped to it — without
    // this, the server's "user rootDir beats file rootDir" precedence and
    // the "nothing found, try setting Root directory" hint were both dead
    // ends. But `runDetect`'s own `prefillRootDir` call can ALSO change
    // `form.rootDir` (the monorepo-prefill case), which would otherwise
    // immediately re-trigger this very effect and send that value back to
    // /detect as user-typed input — flipping the "из frostdeploy.json" chip
    // off right after showing it, for a rerun that can only reproduce the
    // same result (idempotent, but a visible flicker for zero gain). Guard:
    // if this run's (repoUrl, branch, rootDir) exactly matches what the last
    // runDetect call itself just prefilled, this is that echo — consume it
    // (clear the ref) and skip, rather than re-firing. A genuine edit changes
    // rootDir away from the recorded value (or the repo/branch changes),
    // which never matches, so it always fires normally — no ping-pong: each
    // prefill is consumed exactly once, and consuming it can't itself
    // produce another state change that would re-trigger the effect.
    const prefill = prefillContextRef.current;
    if (
      prefill &&
      prefill.repoUrl === form.repoUrl &&
      prefill.branch === form.branch &&
      prefill.rootDir === form.rootDir
    ) {
      prefillContextRef.current = null;
      return;
    }

    // Per-run staleness token, same pattern as the branches effect above:
    // flipped by this effect's cleanup so a response for a repo/branch the
    // user has since moved on from (or an unmounted page) is ignored.
    let stale = false;
    debounceRef.current = setTimeout(() => {
      runDetect(form.repoUrl, form.branch, form.rootDir, () => stale);
    }, 500);
    return () => {
      stale = true;
      if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    };
  }, [form.repoUrl, form.branch, form.rootDir, branchesLoading, runDetect]);

  /* --- create project mutation --- */
  // QA F-13: the type submitted is `form.runtime`/`form.role` — seeded from
  // /detect (which reads frostdeploy.json) and, where that had nothing, from
  // the repo scan; see `projectTypePayload` for what actually goes on the
  // wire. `form.framework` alone could not express a worker or a python app,
  // so it filed both as `kind:'static'` — the wrong deploy branch and a Caddy
  // route to a `dist/` that never appears.
  const projectType = resolveProjectType(form);
  // B0 (kept, unchanged gate): a single scanned python/worker service — the
  // one shape the root-scoped /detect can miss entirely, because it lives in a
  // subdirectory — still lends its start command and root dir, but only while
  // the resolved type is still a process (an owner who overrides the framework
  // must not drag a python start command along).
  const isProcessService =
    !!singleService &&
    (singleService.runtime === 'python' || singleService.role === 'worker') &&
    hasProcess(projectType);
  const useManagedDatabase = form.managedDatabase && !isGuest && !hasDatabaseUrl(form.envVars);
  const mutation = useMutation({
    mutationFn: async () => {
      const project = await createProject({
        repoUrl: form.repoUrl,
        branch: form.branch,
        name: form.name,
        ...(useManagedDatabase ? { skipInitialDeploy: true } : {}),
        envVars: form.envVars.length > 0 ? form.envVars : undefined,
        ...(form.serverId ? { serverId: form.serverId } : {}),
        ...projectTypePayload(form),
        ...projectDomainPayload(form.domain, domainApplies(projectType, !!isGuest)),
        ...(form.buildCmd ? { buildCmd: form.buildCmd } : {}),
        ...(form.startCmd
          ? { startCmd: form.startCmd }
          : isProcessService && singleService?.startCmd
            ? { startCmd: singleService.startCmd }
            : {}),
        ...(!form.rootDir && isProcessService && singleService?.rootDir
          ? { rootDir: singleService.rootDir }
          : {}),
        ...(form.rootDir ? { rootDir: form.rootDir } : {}),
        // Дефект A2, односервисный случай: репозиторий может объявить в
        // `frostdeploy.json` РОВНО ОДИН сервис — тогда мастер не показывает шаг
        // «Обнаружены сервисы», но дубль получается тот же самый. Имя берём
        // только у файлового сервиса: у сервиса из эвристики по дереву имя —
        // это имя каталога, оно владельцу нигде не показано, и переносить его
        // на строку БД не за что.
        ...(singleService?.fromConfig ? { primaryServiceName: singleService.name } : {}),
        // Only a guest server uses a docroot — never leak a stale deployTarget
        // if the user set one then switched to a non-guest server (AUDIT T4.8).
        ...(isGuest && form.deployTarget ? { deployTarget: form.deployTarget } : {}),
      });
      if (useManagedDatabase) {
        try {
          const result = await startFirstDeploy(project.id, true);
          if (result.warning) toast.warning(result.warning);
          return { ...project, deployQueued: true };
        } catch (err) {
          throw new PartialFailureError(project.id, err);
        }
      }
      return project;
    },
    onSuccess: (project) => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      // Creation starts the first deploy, so the console is where the answer
      // is. Landing on the project page instead left the build happening
      // somewhere off-screen with only a status dot to go on.
      if (project.deployQueued) {
        toast.success(t('wizardCreatedDeployStarted'));
        navigate(`/projects/${project.id}/deploys/current`);
      } else {
        toast.warning(t('wizardCreatedNoDeploy'));
        navigate(`/projects/${project.id}`);
      }
    },
    /**
     * Инвариант 12. Отказы `POST /api/projects` предметны и почти всегда
     * исправимы прямо здесь: «Имя «shop» занять нельзя: …» (409, конфликт
     * платформенного адреса), «домен уже привязан к другому проекту» (409,
     * `addressOwner`), «No available ports». Заглушка «Не удалось создать
     * проект» оставляла владельца на последнем шаге мастера без единой
     * подсказки, какое из полей чинить.
     */
    onError: (err) => {
      if (err instanceof PartialFailureError) {
        queryClient.invalidateQueries({ queryKey: ['projects'] });
        toast.error(t('wizardPartialFailure'), {
          description: mutationErrorText(err, t('wizardServerRefused')),
        });
        navigate(`/projects/${err.projectId}`);
        return;
      }
      toast.error(t('wizardCreateFailed'), {
        description: mutationErrorText(err, t('wizardServerRefused')),
      });
    },
  });

  /* --- create project + additional services mutation (D-P3-5, multi-service) ---
   * createProject(skipInitialDeploy: true) → createService() per additional
   * checked row → triggerDeploy(). Any failure AFTER the project exists
   * (a service create or the deploy trigger) leaves the project and whatever
   * services already landed in place — the user is routed to the project
   * page to retry rather than losing that work. Only a createProject failure
   * itself (no project at all) falls back to the plain error toast. */
  const multiServiceMutation = useMutation({
    mutationFn: async (): Promise<{
      project: Awaited<ReturnType<typeof createProject>>;
      deploymentId: string | null;
    }> => {
      const primary = serviceRows[0];
      const project = await createProject({
        repoUrl: form.repoUrl,
        branch: form.branch,
        name: form.name,
        envVars: form.envVars.length > 0 ? form.envVars : undefined,
        ...(form.serverId ? { serverId: form.serverId } : {}),
        ...(isGuest && form.deployTarget ? { deployTarget: form.deployTarget } : {}),
        // ROADMAP §3.1: в мультисервисном пути тип проекта задаёт PRIMARY-строка
        // (она и становится самим проектом), поэтому право на домен считается
        // по ней, а не по `form.runtime`, который описывает корень репозитория.
        ...projectDomainPayload(
          form.domain,
          domainApplies(
            resolveProjectType({
              framework: null,
              runtime: primary?.detected.runtime ?? null,
              role: primary?.detected.role ?? null,
            }),
            !!isGuest,
          ),
        ),
        // The first detected service becomes the project itself — its own
        // (possibly user-edited) config, not the single-service detect
        // result from Step 1/2. Дефект A2: и его ИМЯ тоже — иначе строка в БД
        // заводится как `app`, деплой не находит объявленный файлом сервис,
        // создаёт для него вторую строку, а `app` остаётся мёртвым дублем
        // (teardown отложен до успеха деплоя — на упавшем он не срабатывает).
        ...(primary ? { primaryServiceName: effectiveServiceNames[0] } : {}),
        ...(primary
          ? {
              runtime: primary.detected.runtime,
              role: primary.detected.role,
              ...(primary.detected.framework ? { framework: primary.detected.framework } : {}),
              ...(primary.buildCmd ? { buildCmd: primary.buildCmd } : {}),
              ...(primary.startCmd ? { startCmd: primary.startCmd } : {}),
              ...(primary.outputDir ? { outputDir: primary.outputDir } : {}),
              ...(primary.rootDir ? { rootDir: primary.rootDir } : {}),
            }
          : {}),
        skipInitialDeploy: true,
      });

      let deploymentId: string | null = null;
      try {
        for (let i = 1; i < serviceRows.length; i++) {
          const row = serviceRows[i];
          const name = effectiveServiceNames[i];
          if (!row || !name || !row.checked) continue;
          // Use the deduped name, not row.detected.name — a raw collision
          // with another selected row (два каталога репозитория могут
          // санироваться в одно имя) 409s here otherwise, and the wizard
          // already showed the user this exact name on the services step.
          await createService(project.id, {
            name,
            runtime: row.detected.runtime,
            role: row.detected.role,
            ...(row.rootDir ? { rootDir: row.rootDir } : {}),
            ...(row.buildCmd ? { buildCmd: row.buildCmd } : {}),
            ...(row.startCmd ? { startCmd: row.startCmd } : {}),
            ...(row.outputDir ? { outputDir: row.outputDir } : {}),
          });
        }
        // Cancel-deploy review I1: capture the id instead of discarding it —
        // it's what lets the console open THIS deploy (with a working cancel
        // button) instead of falling back to the `deploys/current` pseudo-page.
        const result = await startFirstDeploy(project.id, useManagedDatabase);
        deploymentId = result.deploymentId;
        if (result.warning) toast.warning(result.warning);
      } catch (err) {
        throw new PartialFailureError(project.id, err);
      }

      return { project, deploymentId };
    },
    onSuccess: ({ project, deploymentId }) => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast.success(t('wizardCreatedDeployStarted'));
      navigate(`/projects/${project.id}/deploys/${deploymentId ?? 'current'}`);
    },
    onError: (err) => {
      if (err instanceof PartialFailureError) {
        queryClient.invalidateQueries({ queryKey: ['projects'] });
        toast.error(t('wizardPartialFailure'), {
          description: mutationErrorText(err, t('wizardServerRefused')),
        });
        navigate(`/projects/${err.projectId}`);
        return;
      }
      toast.error(t('wizardCreateFailed'), {
        description: mutationErrorText(err, t('wizardServerRefused')),
      });
    },
  });

  /* --- validation --- */
  const stepKinds = buildStepKinds(multiService);
  // A repo swapped mid-wizard can flip `multiService` after the user has
  // already advanced past where the extra step now belongs — clamp rather
  // than leave `step` pointing past the end (or, worse, at a step whose kind
  // just shifted under it).
  useEffect(() => {
    setStep((s) => Math.min(s, stepKinds.length));
  }, [stepKinds.length]);
  const currentKind = stepKinds[step - 1] ?? 'repo';

  const canNext = (): boolean => {
    if (currentKind === 'repo') {
      return form.repoUrl.length > 0 && /github\.com/.test(form.repoUrl) && form.branch.length > 0;
    }
    if (currentKind === 'config') {
      // Домен НЕобязателен, но набранный мусор дальше не пускаем: сервер
      // отклонит его схемой уже после «Создать», а до этого мастер прогонит
      // владельца ещё через два шага.
      return (
        form.name.length > 0 &&
        /^[a-z0-9][a-z0-9-]*$/.test(form.name) &&
        isProjectDomainReady(form.domain)
      );
    }
    if (currentKind === 'env') {
      return duplicateEnvKeys(form.envVars).size === 0;
    }
    return true;
  };

  const next = () => {
    if (step < stepKinds.length && canNext()) setStep((s) => s + 1);
  };
  const back = () => {
    if (step > 1) setStep((s) => s - 1);
  };

  const activeMutation = multiService ? multiServiceMutation : mutation;

  return (
    <div className="max-w-2xl mx-auto space-y-8">
      {/* Хлебные крошки — просто текст, а не ссылки: «назад» здесь делает
          кнопка шага. Первый сегмент назван так же, как пункт в боковом меню
          («Обзор»), — «Dashboard» не существовало нигде, кроме этой строки. */}
      <p className="text-sm text-muted-foreground">{t('wizardBreadcrumb')}</p>

      <h1 className="text-2xl font-bold">{t('wizardPageTitle')}</h1>

      <StepIndicator current={step} kinds={stepKinds} />

      <Card>
        <CardContent className="p-6">
          {currentKind === 'repo' && (
            <StepRepo
              form={form}
              setForm={setForm}
              detecting={detecting}
              detected={detected}
              detectError={detectError}
              detectErrorCode={detectErrorCode}
              branchesLoading={branchesLoading}
              branches={branches}
              branchesDefault={branchesDefault}
              branchesError={branchesError}
              repoOptions={repoOptions}
              reposLoading={reposQuery.isLoading}
              reposNote={reposNote}
              badges={detectionFieldBadges}
              showNothingDetectedHint={showNothingDetectedHint}
            />
          )}
          {currentKind === 'config' && (
            <StepConfig
              form={form}
              setForm={setForm}
              isGuest={!!isGuest}
              badges={detectionFieldBadges}
            />
          )}
          {currentKind === 'services' && (
            <StepServices
              rows={serviceRows}
              setRows={setServiceRows}
              effectiveNames={effectiveServiceNames}
            />
          )}
          {currentKind === 'env' && <StepEnv form={form} setForm={setForm} isGuest={!!isGuest} />}
          {currentKind === 'review' && (
            <StepReview
              form={form}
              isGuest={!!isGuest}
              badges={detectionFieldBadges}
              detected={detected}
              extraServices={
                multiService
                  ? serviceRows
                      .map((row, i) => ({
                        row,
                        name: effectiveServiceNames[i] ?? row.detected.name,
                      }))
                      .slice(1)
                      .filter(({ row }) => row.checked)
                  : []
              }
            />
          )}

          {/* navigation */}
          <div className="flex justify-between pt-6 mt-6 border-t border-border">
            {step > 1 ? (
              <Button variant="outline" onClick={back} disabled={activeMutation.isPending}>
                <ArrowLeft className="h-4 w-4" />
                {t('wizardBack')}
              </Button>
            ) : (
              <div />
            )}

            {step < stepKinds.length ? (
              <Button onClick={next} disabled={!canNext()}>
                {t('wizardNext')}
                <ArrowRight className="h-4 w-4" />
              </Button>
            ) : (
              <Button onClick={() => activeMutation.mutate()} disabled={activeMutation.isPending}>
                {activeMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {t(
                  activeMutation.isPending && useManagedDatabase
                    ? 'wizardDatabasePreparing'
                    : 'wizardSubmit',
                )}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
