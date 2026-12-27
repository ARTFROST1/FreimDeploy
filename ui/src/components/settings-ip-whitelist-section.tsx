import { useState, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Shield, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { mutationErrorText } from '@/lib/mutation-error';
import { fetchIpWhitelist, saveIpWhitelist } from '@/api/settings';
import {
  Button,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  CardDescription,
  Skeleton,
} from '@fd/uikit';
import { t } from '@/i18n';

export function IpWhitelistSection() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['ip-whitelist'], queryFn: fetchIpWhitelist });
  const [text, setText] = useState('');
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (data && !initialized) {
      setText(data.list.join('\n'));
      setInitialized(true);
    }
  }, [data, initialized]);

  const save = useMutation({
    mutationFn: (list: string[]) => saveIpWhitelist(list),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['ip-whitelist'] });
      toast.success(t('platformSettingsIpListSaved'));
    },
    onError: (err) => toast.error(mutationErrorText(err, t('platformSettingsIpListSaveFailed'))),
  });

  const list = text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Shield className="h-4 w-4" />
          {t('platformSettingsIpTitle')}
        </CardTitle>
        <CardDescription>
          {t('platformSettingsIpHint')}{' '}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">{data?.yourIp ?? '—'}</code>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {isLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <>
            <textarea
              className="min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm"
              placeholder={t('platformSettingsIpPlaceholder')}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <div className="flex items-center gap-2">
              <Button onClick={() => save.mutate(list)} disabled={save.isPending}>
                {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('commonSave')}
              </Button>
              {data?.yourIp && list.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setText((t) => (t ? `${t}\n${data.yourIp}` : data.yourIp))}
                >
                  {t('platformSettingsAddMyIp')}
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('platformSettingsIpNoteBefore')} <code>192.168.1.0/24</code>
              {t('platformSettingsIpNoteAfter')}
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
