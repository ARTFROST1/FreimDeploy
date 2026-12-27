import { useState, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import { fetchSettings, updateSettings, testDeployNotify } from '@/api/settings';
import {
  notifyFormFromSettings,
  buildNotifySettingsPayload,
  summarizeNotifyTest,
  NOTIFY_SECRET_MASK,
} from '@/lib/notify-settings';
import { CardSkeleton } from './settings-card-skeleton';
import {
  Button,
  Input,
  Label,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Separator,
  Switch,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

// ---------------------------------------------------------------------------
// Deploy notifications (task П7) — Telegram + generic webhook
// ---------------------------------------------------------------------------

export function NotifySection() {
  const queryClient = useQueryClient();
  const { data: settings, isLoading } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });

  const [form, setForm] = useState(() => notifyFormFromSettings({}));
  const [initialized, setInitialized] = useState(false);
  useEffect(() => {
    if (settings && !initialized) {
      setForm(notifyFormFromSettings(settings));
      setInitialized(true);
    }
  }, [settings, initialized]);

  const save = useMutation({
    mutationFn: () => updateSettings(buildNotifySettingsPayload(form)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      toast.success(t('platformSettingsNotifySaved'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsNotifySaveFailed'))),
  });

  const test = useMutation({
    mutationFn: testDeployNotify,
    onSuccess: (result) => {
      const { tone, text } = summarizeNotifyTest(result);
      if (tone === 'error') toast.error(text);
      else if (tone === 'warning') toast.warning(text);
      else toast.success(ru.platformSettingsNotifyTestSent(text));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsNotifyTestFailed'))),
  });

  if (isLoading) return <CardSkeleton />;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Bell className="size-4" />
          {t('platformSettingsNotifyTitle')}
        </CardTitle>
        <CardDescription>{t('platformSettingsNotifyHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="notify-telegram-token">{t('platformSettingsTelegramToken')}</Label>
            <Input
              id="notify-telegram-token"
              placeholder={t('platformSettingsTelegramTokenPlaceholder')}
              value={form.telegramToken}
              onChange={(e) => setForm((p) => ({ ...p, telegramToken: e.target.value.trim() }))}
              onFocus={(e) =>
                e.target.value === NOTIFY_SECRET_MASK &&
                setForm((p) => ({ ...p, telegramToken: '' }))
              }
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="notify-telegram-chat-id">{t('platformSettingsTelegramChatId')}</Label>
            <Input
              id="notify-telegram-chat-id"
              placeholder={t('platformSettingsTelegramChatIdPlaceholder')}
              value={form.telegramChatId}
              onChange={(e) => setForm((p) => ({ ...p, telegramChatId: e.target.value.trim() }))}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="notify-webhook-url">{t('platformSettingsWebhookUrl')}</Label>
          <Input
            id="notify-webhook-url"
            placeholder={t('platformSettingsWebhookUrlPlaceholder')}
            value={form.webhookUrl}
            onChange={(e) => setForm((p) => ({ ...p, webhookUrl: e.target.value.trim() }))}
            onFocus={(e) =>
              e.target.value === NOTIFY_SECRET_MASK && setForm((p) => ({ ...p, webhookUrl: '' }))
            }
          />
          <p className="text-xs text-muted-foreground">
            {t('platformSettingsWebhookPayload')}{' '}
            {'{event, project, status, durationMs, commitSha, error?}'}.
          </p>
        </div>

        <Separator />

        <div className="flex items-center gap-3">
          <Switch
            id="notify-on-failed"
            checked={form.onFailed}
            onCheckedChange={(checked) => setForm((p) => ({ ...p, onFailed: checked }))}
            aria-label={t('platformSettingsNotifyOnFailed')}
          />
          <Label htmlFor="notify-on-failed">{t('platformSettingsNotifyOnFailed')}</Label>
        </div>
        <div className="flex items-center gap-3">
          <Switch
            id="notify-on-success"
            checked={form.onSuccess}
            onCheckedChange={(checked) => setForm((p) => ({ ...p, onSuccess: checked }))}
            aria-label={t('platformSettingsNotifyOnSuccess')}
          />
          <Label htmlFor="notify-on-success">{t('platformSettingsNotifyOnSuccess')}</Label>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('commonSave')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => test.mutate()}
            disabled={test.isPending}
          >
            {test.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('platformSettingsNotifyTest')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
