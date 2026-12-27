import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import type { CreateServiceInput, ServiceRuntime, ServiceRole } from '@fd/shared';

import { createService } from '@/api/services';
import {
  Button,
  Input,
  Label,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@fd/uikit';
import { SERVICE_RUNTIME_LABELS, SERVICE_ROLE_LABELS } from '@/lib/constants';
import { ru, t } from '@/i18n';

interface AddServiceDialogProps {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Mirrors `serviceNameSchema` in packages/shared/src/validators/service.ts. */
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_NAME_LEN = 32;

const RUNTIME_OPTIONS: ServiceRuntime[] = ['static', 'node', 'python'];
const ROLE_OPTIONS: ServiceRole[] = ['web', 'worker'];

function validateName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return t('componentsAddServiceNameRequired');
  if (trimmed.length > MAX_NAME_LEN) return ru.componentsAddServiceNameTooLong(MAX_NAME_LEN);
  if (!NAME_RE.test(trimmed)) {
    return t('componentsAddServiceNameFormat');
  }
  return null;
}

export function AddServiceDialog({ projectId, open, onOpenChange }: AddServiceDialogProps) {
  const queryClient = useQueryClient();

  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<ServiceRuntime>('node');
  const [role, setRole] = useState<ServiceRole>('web');
  const [rootDir, setRootDir] = useState('');
  const [buildCmd, setBuildCmd] = useState('');
  const [startCmd, setStartCmd] = useState('');
  const [outputDir, setOutputDir] = useState('');

  const reset = () => {
    setName('');
    setNameError(null);
    setRuntime('node');
    setRole('web');
    setRootDir('');
    setBuildCmd('');
    setStartCmd('');
    setOutputDir('');
  };

  const createMutation = useMutation({
    mutationFn: (input: CreateServiceInput) => createService(projectId, input),
    onSuccess: () => {
      toast.success(t('componentsAddServiceCreated'));
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      reset();
      onOpenChange(false);
    },
    onError: (e: Error) => {
      toast.error(mutationErrorText(e, t('componentsAddServiceFailed')));
    },
  });

  const handleRuntimeChange = (value: ServiceRuntime) => {
    setRuntime(value);
    // static services are always web — mirrors the server's coherence rule
    // that static can never be worker.
    if (value === 'static') setRole('web');
  };

  const handleSubmit = () => {
    const error = validateName(name);
    setNameError(error);
    if (error) return;

    const input: CreateServiceInput = {
      name: name.trim(),
      runtime,
      role: runtime === 'static' ? 'web' : role,
      ...(rootDir.trim() ? { rootDir: rootDir.trim() } : {}),
      ...(buildCmd.trim() ? { buildCmd: buildCmd.trim() } : {}),
      ...(startCmd.trim() ? { startCmd: startCmd.trim() } : {}),
      ...(outputDir.trim() ? { outputDir: outputDir.trim() } : {}),
    };
    createMutation.mutate(input);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('componentsAddServiceTitle')}</DialogTitle>
          {/* Имя файла-контракта живёт ЗДЕСЬ, а не в словаре: это имя на диске
              клиента, и его перевод ломает деплой (шапка `ui/src/i18n/index.ts`). */}
          <DialogDescription>
            {ru.componentsAddServiceDescription('frostdeploy.json')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="new-svc-name">{t('componentsAddServiceNameLabel')}</Label>
            <Input
              id="new-svc-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError(null);
              }}
              placeholder="api"
              autoFocus
            />
            {/* `text-destructive-text`, а не `text-destructive`: в тёмной теме
                второй — тёмно-бордовая ЗАЛИВКА кнопки «Удалить» (#7f1d1d), и
                причина отказа формы читалась 1.97:1 к фону, то есть никак. */}
            {nameError && <p className="text-xs text-destructive-text">{nameError}</p>}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="new-svc-runtime">{t('componentsAddServiceRuntimeLabel')}</Label>
              <Select
                value={runtime}
                onValueChange={(v) => handleRuntimeChange(v as ServiceRuntime)}
              >
                <SelectTrigger id="new-svc-runtime">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {RUNTIME_OPTIONS.map((r) => (
                    <SelectItem key={r} value={r}>
                      {SERVICE_RUNTIME_LABELS[r]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="new-svc-role">{t('componentsAddServiceRoleLabel')}</Label>
              <Select
                value={role}
                onValueChange={(v) => setRole(v as ServiceRole)}
                disabled={runtime === 'static'}
              >
                <SelectTrigger id="new-svc-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ROLE_OPTIONS.map((r) => (
                    <SelectItem key={r} value={r}>
                      {SERVICE_ROLE_LABELS[r]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {runtime === 'static' && (
                <p className="text-xs text-muted-foreground">
                  {t('componentsAddServiceStaticIsWeb')}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="new-svc-rootDir">{t('componentsAddServiceRootDirLabel')}</Label>
            <Input
              id="new-svc-rootDir"
              value={rootDir}
              onChange={(e) => setRootDir(e.target.value)}
              placeholder={t('componentsAddServiceRootDirPlaceholder')}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="new-svc-buildCmd">{t('componentsAddServiceBuildCmdLabel')}</Label>
              <Input
                id="new-svc-buildCmd"
                value={buildCmd}
                onChange={(e) => setBuildCmd(e.target.value)}
                placeholder="npm run build"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="new-svc-startCmd">{t('componentsAddServiceStartCmdLabel')}</Label>
              <Input
                id="new-svc-startCmd"
                value={startCmd}
                onChange={(e) => setStartCmd(e.target.value)}
                placeholder={runtime === 'static' ? undefined : 'npm start'}
              />
              {runtime !== 'static' && (
                <p className="text-xs text-muted-foreground">
                  {t('componentsAddServiceStartCmdHint')}
                </p>
              )}
            </div>
          </div>

          {runtime === 'static' && (
            <div className="space-y-2">
              <Label htmlFor="new-svc-outputDir">{t('componentsAddServiceOutputDirLabel')}</Label>
              <Input
                id="new-svc-outputDir"
                value={outputDir}
                onChange={(e) => setOutputDir(e.target.value)}
                placeholder="dist"
              />
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={createMutation.isPending}
          >
            {t('commonCancel')}
          </Button>
          <Button onClick={handleSubmit} disabled={createMutation.isPending}>
            {createMutation.isPending ? t('componentsAddServiceSubmitting') : t('componentsAdd')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
