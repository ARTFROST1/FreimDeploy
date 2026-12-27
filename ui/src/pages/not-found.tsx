import { Link } from 'react-router';
import { Compass } from 'lucide-react';

import { Button, Card } from '@fd/uikit';

import { t } from '@/i18n';

export default function NotFoundPage() {
  return (
    <Card className="flex flex-col items-center justify-center gap-1 py-20 text-center">
      <Compass className="mb-3 h-10 w-10 text-muted-foreground/30" />
      <p className="font-medium text-foreground">{t('wizardNotFoundTitle')}</p>
      <p className="mt-1 text-sm text-muted-foreground">{t('wizardNotFoundHint')}</p>
      <Button asChild className="mt-4" size="sm">
        <Link to="/">{t('wizardNotFoundHome')}</Link>
      </Button>
    </Card>
  );
}
