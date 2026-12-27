import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, CheckCircle2, AlertCircle, Lock } from 'lucide-react';
import { BRAND_NAME } from '@fd/shared';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import { summarizeGithubAppWebhook } from '@/lib/domain-move';
import { fetchSettings, updateSettings, fetchAdminDomainSuggestion } from '@/api/settings';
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
  Badge,
  Alert,
  AlertTitle,
  AlertDescription,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

// ---------------------------------------------------------------------------
// Admin domain section
// ---------------------------------------------------------------------------

export function AdminDomainSection() {
  const queryClient = useQueryClient();
  const { data: settings, isLoading } = useQuery({
    queryKey: ['settings'],
    queryFn: fetchSettings,
  });

  const { data: suggestionData } = useQuery({
    queryKey: ['admin-domain-suggestion'],
    queryFn: fetchAdminDomainSuggestion,
    enabled: !!settings?.platform_domain,
  });

  const currentAdminDomain = settings?.admin_domain || '';
  // The platform domain already serves the panel when no separate admin domain
  // is set, so "no domain" must be judged on the effective one — not on
  // admin_domain alone, which used to warn even with the panel live on HTTPS.
  const effectiveDomain = suggestionData?.effective ?? null;
  const [inputValue, setInputValue] = useState('');
  const [savedDomain, setSavedDomain] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (admin_domain: string) => updateSettings({ admin_domain }),
    onSuccess: (data, admin_domain) => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      // ROADMAP §8.0: сменился адрес панели — панель сама перевела вебхук
      // GitHub App. Именно на этом пути в 203.31.40.195 о нём не говорилось
      // вовсе, и автодеплой молча умер на три дня.
      const webhook = data.githubAppWebhook
        ? summarizeGithubAppWebhook(data.githubAppWebhook)
        : null;
      const saved = t('platformSettingsAdminDomainSaved');
      if (webhook && webhook.warnings.length > 0) {
        toast.warning(saved, { description: webhook.warnings.join(' ') });
      } else if (webhook?.line) {
        toast.success(saved, { description: webhook.line });
      } else {
        toast.success(saved);
      }
      setSavedDomain(admin_domain);
    },
    // Отказ несёт список конфликтов (409 PLATFORM_DOMAIN_CONFLICT) или причину,
    // по которой Caddy не принял конфиг (CADDY_ERROR) — ровно то, что надо
    // чинить; «не удалось сохранить» отправляло владельца искать вслепую.
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsAdminDomainFailed'))),
  });

  const handleSave = () => {
    const val = inputValue.trim();
    if (!val) return;
    mutation.mutate(val);
  };

  if (isLoading) return <CardSkeleton />;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Lock className="size-4" />
          {t('platformSettingsAdminDomainTitle')}
        </CardTitle>
        <CardDescription>{ru.platformSettingsAdminDomainHint(BRAND_NAME)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/*
          Текст был «Панель управления открыта по прямому порту» — описание
          мира, которого больше нет (QA F-21): панель слушает 127.0.0.1, снаружи
          её без домена вообще не видно. Честная формулировка меняет и смысл
          предупреждения: это не дыра, а неудобство.
        */}
        {!effectiveDomain && (
          <Alert variant="warning">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('platformSettingsNoDomainTitle')}</AlertTitle>
            <AlertDescription>{t('platformSettingsNoDomainText')}</AlertDescription>
          </Alert>
        )}

        {effectiveDomain && !currentAdminDomain && (
          <p className="text-sm text-muted-foreground">
            {t('platformSettingsPanelOnPlatformDomain')}{' '}
            <code className="font-mono text-foreground">{effectiveDomain}</code>
            {t('platformSettingsPanelOnPlatformDomainTail')}
          </p>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="admin-domain-input">{t('platformSettingsDomainField')}</Label>
          {suggestionData?.suggestion && (
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs text-muted-foreground">
                {t('platformSettingsSuggestionLabel')}
              </span>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs font-mono bg-muted px-2 py-0.5 rounded border hover:bg-muted/80 transition-colors"
                onClick={() => setInputValue(suggestionData.suggestion!)}
              >
                {suggestionData.suggestion}
                <Badge variant="secondary" className="ml-1 px-1.5 py-0 text-micro">
                  {t('platformSettingsSuggestedBadge')}
                </Badge>
              </button>
            </div>
          )}
          <div className="flex gap-2">
            {/* Запасной плейсхолдер НЕ уехал в словарь намеренно: `frostdeploy`
                в нём — то самое имя с диска, которое переименование не трогает
                (рамка `AGENTS.md`). В словаре его первым делом «дочинили» бы до
                бренда, и подсказка разошлась бы с тем, что стоит на серверах. */}
            <Input
              id="admin-domain-input"
              type="text"
              placeholder={suggestionData?.suggestion ?? 'frostdeploy.example.com'}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
            />
            <Button
              size="sm"
              disabled={!inputValue.trim() || mutation.isPending}
              onClick={handleSave}
            >
              {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('commonSave')}
            </Button>
          </div>
          {currentAdminDomain && (
            <p className="text-xs text-muted-foreground">
              {t('platformSettingsCurrentDomain')}{' '}
              <code className="font-mono">{currentAdminDomain}</code>
            </p>
          )}
        </div>

        {/*
          Раньше здесь предлагалось выполнить `sudo ufw delete allow 9000/tcp`
          (QA F-21). Правила с этим портом не существует: панель слушает
          127.0.0.1, а установщик специально удаляет унаследованное правило, если
          находит его. Команда молча ничего не делала, и владелец не понимал,
          справился он или нет. Наследие времён, когда панель действительно
          смотрела в интернет на :9000 (аудит C-2).
        */}
        {savedDomain && (
          <Alert>
            <CheckCircle2 className="h-4 w-4" />
            <AlertTitle>{t('platformSettingsDomainSavedTitle')}</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>
                {t('platformSettingsDomainSavedBefore')}{' '}
                <a
                  href={`https://${savedDomain}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-mono underline"
                >
                  https://{savedDomain}
                </a>
                {t('platformSettingsDomainSavedAfter')}
              </p>
              <p>{t('platformSettingsDomainSavedTunnel')}</p>
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}
