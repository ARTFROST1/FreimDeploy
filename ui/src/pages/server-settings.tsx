import { useNavigate } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Loader2, ShieldCheck, ShieldAlert, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import {
  confirmServerHostKey,
  deleteServer,
  scanServerHostKey,
  type ServerDetails,
  type SshHostKeyCandidate,
} from '@/api/servers';
import { mutationErrorText } from '@/lib/mutation-error';
import { useServerContext, ServerLoadError } from '@/components/server-layout';
import { confirmAction } from '@/components/confirm-dialog';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  Input,
  Skeleton,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

export default function ServerSettingsPage() {
  const { id, server, isLoading, isError, error } = useServerContext();

  if (isError) return <ServerLoadError error={error} />;
  if (isLoading || !server) return <Skeleton className="h-48 w-full" />;
  // `key={id}` — та же причина, что в server-overview.tsx: без него тело на
  // миг ловит `server=undefined` при смене :id, а замыкания уже идущей
  // мутации могут обратиться к предыдущему серверу. Обязательный проп
  // `server: ServerDetails` убирает саму возможность такого состояния.
  return <ServerSettingsBody key={id} id={id} server={server} />;
}

function ServerSettingsBody({ id, server }: { id: string; server: ServerDetails }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [candidates, setCandidates] = useState<SshHostKeyCandidate[]>([]);
  const [candidate, setCandidate] = useState<SshHostKeyCandidate | null>(null);
  const [typedFingerprint, setTypedFingerprint] = useState('');

  const deleteMutation = useMutation({
    mutationFn: () => deleteServer(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['servers'] });
      toast.success(ru.platformServersDeleted(server.name));
      navigate('/servers');
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServersDeleteFailed'))),
  });

  const scanKeyMutation = useMutation({
    mutationFn: () => scanServerHostKey(id),
    onSuccess: ({ candidates }) => {
      setCandidates(candidates);
      setCandidate(null);
      setTypedFingerprint('');
      if (!candidates.length) toast.error(t('platformServerHostKeyScanEmpty'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServerHostKeyScanFailed'))),
  });

  const confirmKeyMutation = useMutation({
    mutationFn: () => confirmServerHostKey(id, candidate!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['servers'] });
      queryClient.invalidateQueries({ queryKey: ['server', id] });
      setCandidate(null);
      setCandidates([]);
      setTypedFingerprint('');
      toast.success(t('platformServerHostKeyConfirmed'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformServerHostKeyConfirmFailed'))),
  });

  /**
   * ROADMAP §3.24c: подтверждение вызывается императивно. Своё состояние
   * диалога держало только «открыт/закрыт», а карточка рисуется по одной на
   * сервер — то есть у каждой был свой лишний хук.
   */
  const askDelete = async () => {
    const confirmed = await confirmAction({
      title: ru.platformServersDeleteTitle(server.name),
      description:
        server.projects.length > 0
          ? ru.platformServersDeleteBlocked(server.projects.length)
          : t('platformServersDeleteDescription'),
      confirmText: t('commonDelete'),
      // Необратимо для панели: SSH-ключ этой записи не восстановить, сервер
      // придётся подключать заново (AUDIT T3.6).
      requireTyping: true,
    });
    if (!confirmed) return;
    deleteMutation.mutate();
  };

  if (server.isLocal) {
    return (
      <Card>
        <CardContent className="pt-6 text-sm text-muted-foreground">
          {t('platformServerSettingsLocalNote')}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            {server.sshHostFingerprint ? (
              <ShieldCheck className="size-4 text-status-success" />
            ) : (
              <ShieldAlert className="size-4 text-status-warning" />
            )}
            {t('platformServerHostKeyTitle')}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {server.sshHostFingerprint ? (
            <div className="space-y-1">
              <Badge
                variant="outline"
                className="border-0 bg-status-success/10 text-status-success"
              >
                {t('platformServerHostKeyVerified')}
              </Badge>
              <p className="break-all font-mono text-xs">{server.sshHostFingerprint}</p>
              {server.sshHostKeyVerifiedAt && (
                <p className="text-xs text-muted-foreground">
                  {ru.platformServerHostKeyVerifiedAt(
                    new Date(server.sshHostKeyVerifiedAt).toLocaleString('ru-RU'),
                  )}
                </p>
              )}
            </div>
          ) : (
            <div className="rounded-md bg-status-warning/10 p-3 text-xs text-status-warning">
              {t('platformServerHostKeyUnverified')}
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            {t('platformServerHostKeyIndependentHint')}
          </p>
          <code className="block break-all rounded bg-muted p-2 text-xs">
            {'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f" -E sha256; done'}
          </code>
          <Button
            variant="outline"
            size="sm"
            onClick={() => scanKeyMutation.mutate()}
            disabled={scanKeyMutation.isPending}
          >
            {scanKeyMutation.isPending && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
            {server.sshHostFingerprint
              ? t('platformServerHostKeyRotate')
              : t('platformServerHostKeyScan')}
          </Button>
          {candidates.length > 0 && (
            <div className="space-y-3 rounded-md border p-3">
              <p className="text-xs text-muted-foreground">
                {t('platformServerHostKeyChooseCandidate')}
              </p>
              <div className="space-y-2">
                {candidates.map((item) => (
                  <button
                    type="button"
                    key={item.publicKey}
                    onClick={() => {
                      setCandidate(item);
                      setTypedFingerprint('');
                    }}
                    className={`w-full rounded border p-2 text-left ${
                      candidate?.publicKey === item.publicKey ? 'border-primary' : 'border-border'
                    }`}
                  >
                    <span className="block text-xs text-muted-foreground">{item.algorithm}</span>
                    <span className="block break-all font-mono text-xs">{item.fingerprint}</span>
                  </button>
                ))}
              </div>
              {candidate && (
                <>
                  <Input
                    value={typedFingerprint}
                    onChange={(event) => setTypedFingerprint(event.target.value.trim())}
                    placeholder={t('platformServerHostKeyTypeFingerprint')}
                    className="font-mono text-xs"
                  />
                  <Button
                    size="sm"
                    onClick={() => confirmKeyMutation.mutate()}
                    disabled={
                      typedFingerprint !== candidate.fingerprint || confirmKeyMutation.isPending
                    }
                  >
                    {confirmKeyMutation.isPending && (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    )}
                    {t('platformServerHostKeyConfirm')}
                  </Button>
                </>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformServerSettingsProfileTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <Badge
            variant="outline"
            className={`border-0 font-normal ${
              server.profile === 'guest'
                ? // Информационный бейдж, общая идиома панели — см.
                  // `PredeployBadge` в `ui/src/pages/backups.tsx`.
                  'bg-sky-500/15 text-sky-700 dark:text-sky-400'
                : 'bg-muted text-muted-foreground'
            }`}
            title={
              server.profile === 'guest'
                ? t('platformServersProfileGuestHint')
                : t('platformServersProfileOwnerHint')
            }
          >
            {server.profile}
            {server.detectedPanel ? ` · ${server.detectedPanel}` : ''}
          </Badge>
          <p className="text-xs text-muted-foreground">{t('platformServerSettingsProfileHint')}</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformServerSettingsDangerTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          <Button
            variant="outline"
            size="sm"
            className="text-destructive-text hover:text-destructive-text"
            onClick={() => void askDelete()}
            disabled={deleteMutation.isPending}
          >
            <Trash2 className="mr-1.5 h-3.5 w-3.5" />
            {t('commonDelete')}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
