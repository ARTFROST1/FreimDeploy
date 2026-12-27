import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import type { Server } from '@fd/shared';
import { provisionServerBackup } from '@/api/backups';
import { mutationErrorText } from '@/lib/mutation-error';

import {
  Button,
  Input,
  Label,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

// ---------------------------------------------------------------------------
// Настройка S3 для бэкапов сервера (stage 7, task 3 —
// docs/superpowers/plans/2026-08-16-backups-stage7-ui.md). Волной
// 2026-09-06-panel-ia (задача 4.1) вынесена сюда из `ui/src/pages/servers.tsx`,
// чтобы у бэкапов был один дом — строка матрицы на `/settings/backups`, а не
// диалог на списке серверов.
// ---------------------------------------------------------------------------

export function BackupProvisionDialog({
  server,
  open,
  onClose,
}: {
  server: Pick<Server, 'id' | 'name'>;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    endpoint: 'https://s3.cloud.ru',
    region: 'ru-central-1',
    bucket: '',
    accessKey: '',
    secretKey: '',
    password: '',
  });

  const provision = useMutation({
    mutationFn: () => provisionServerBackup(server.id, form),
    onSuccess: ({ instances }) => {
      queryClient.invalidateQueries({ queryKey: ['backup-status', server.id] });
      // `/settings/backups` рисует тот же провижининг ещё и через сводку
      // здоровья и чек-лист секретов — оба читают ['backup-health']
      // (backups.tsx), отдельный от построчного ['backup-status', id] выше;
      // без инвалидации оба оставались стухшими до случайного рефетча
      // (финальное ревью).
      queryClient.invalidateQueries({ queryKey: ['backup-health'] });
      toast.success(ru.platformServersBackupProvisioned(instances.join(' + ')));
      onClose();
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersBackupSetupFailed'))),
  });

  const complete =
    form.endpoint &&
    form.region &&
    form.bucket &&
    form.accessKey &&
    form.secretKey &&
    form.password;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{ru.platformServersBackupDialogTitle(server.name)}</DialogTitle>
          <DialogDescription>{t('platformServersBackupDialogDescription')}</DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (complete && !provision.isPending) provision.mutate();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`bk-endpoint-${server.id}`}>
                {t('platformServersBackupEndpoint')}
              </Label>
              <Input
                id={`bk-endpoint-${server.id}`}
                value={form.endpoint}
                onChange={(e) => setForm((p) => ({ ...p, endpoint: e.target.value.trim() }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`bk-region-${server.id}`}>{t('platformServersBackupRegion')}</Label>
              <Input
                id={`bk-region-${server.id}`}
                value={form.region}
                onChange={(e) => setForm((p) => ({ ...p, region: e.target.value.trim() }))}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`bk-bucket-${server.id}`}>{t('platformServersBackupBucket')}</Label>
            <Input
              id={`bk-bucket-${server.id}`}
              placeholder={`fd-backups-srv-${server.id.slice(0, 8)}`}
              value={form.bucket}
              onChange={(e) => setForm((p) => ({ ...p, bucket: e.target.value.trim() }))}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`bk-access-${server.id}`}>
                {t('platformServersBackupAccessKey')}
              </Label>
              <Input
                id={`bk-access-${server.id}`}
                value={form.accessKey}
                onChange={(e) => setForm((p) => ({ ...p, accessKey: e.target.value.trim() }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`bk-secret-${server.id}`}>
                {t('platformServersBackupSecretKey')}
              </Label>
              <Input
                id={`bk-secret-${server.id}`}
                type="password"
                value={form.secretKey}
                onChange={(e) => setForm((p) => ({ ...p, secretKey: e.target.value.trim() }))}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`bk-password-${server.id}`}>{t('platformServersBackupPassword')}</Label>
            <Input
              id={`bk-password-${server.id}`}
              type="password"
              autoComplete="current-password"
              placeholder={t('platformServersBackupPasswordPlaceholder')}
              value={form.password}
              onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={provision.isPending}
            >
              {t('commonCancel')}
            </Button>
            <Button type="submit" disabled={!complete || provision.isPending}>
              {provision.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('platformServersBackupEnable')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
