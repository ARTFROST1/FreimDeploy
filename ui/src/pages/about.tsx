import { Github, Globe, LayoutTemplate, ExternalLink } from 'lucide-react';
import { Link } from 'react-router';

import {
  BRAND_NAME,
  BRAND_TAGLINE,
  BRAND_LINKS,
  activeBrandContacts,
  type BrandContact,
} from '@fd/shared';
import { UpdateSection } from '@/components/settings-update-section';
import { useCurrentUser } from '@/hooks/use-current-user';
import { can } from '@/lib/permissions';
import { ru, t } from '@/i18n';
import { Card, CardHeader, CardContent, CardTitle, CardDescription, Separator } from '@fd/uikit';

/**
 * «О программе» — что это за платформа и куда идти за исходниками, сайтом и
 * автором. Версию показывает ровно один раз соседняя `UpdateSection`, которая
 * получает её из профильного статуса обновлений.
 */

const CONTACT_LABEL: Record<BrandContact, string> = {
  telegram: 'Telegram',
  youtube: 'YouTube',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  x: 'X',
};

interface LinkRow {
  href: string;
  icon: typeof Github;
  label: string;
  hint: string;
}

/** Внешняя ссылка одной строкой: иконка, подпись, пояснение, стрелка. */
function ExternalRow({ href, icon: Icon, label, hint }: LinkRow) {
  return (
    <a
      href={href}
      target="_blank"
      // noopener — обязателен: без него открытая вкладка получает window.opener
      // и может увести исходную страницу на свой адрес.
      rel="noreferrer noopener"
      className="group flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-muted/60"
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block truncate text-xs text-muted-foreground">{hint}</span>
      </span>
      <ExternalLink className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
    </a>
  );
}

export default function AboutPage() {
  const { user } = useCurrentUser();
  const contacts = activeBrandContacts();

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">{t('platformAboutTitle')}</h2>
        <p className="text-sm text-muted-foreground">{t('platformAboutSubtitle')}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{BRAND_NAME}</CardTitle>
          <CardDescription>{BRAND_TAGLINE}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">{t('platformAboutProjectText')}</p>

          <Separator />
          <p className="text-xs text-muted-foreground">
            {t('platformAboutServerFactsHint')}{' '}
            <Link to="/settings" className="underline underline-offset-2">
              {t('componentsSettingsTabPlatform')}
            </Link>
          </p>
        </CardContent>
      </Card>

      {can(user, 'manage_settings') && <UpdateSection />}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('platformAboutLinksTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1">
          <ExternalRow
            href={BRAND_LINKS.repo}
            icon={Github}
            label={t('platformAboutLinkRepo')}
            hint={t('platformAboutLinkRepoHint')}
          />
          <ExternalRow
            href={BRAND_LINKS.site}
            icon={Globe}
            label={t('platformAboutLinkSite')}
            hint={t('platformAboutLinkSiteHint')}
          />
          <ExternalRow
            href={BRAND_LINKS.template}
            icon={LayoutTemplate}
            label={t('platformAboutLinkTemplate')}
            hint={t('platformAboutLinkTemplateHint')}
          />
        </CardContent>
      </Card>

      {/* Пустой набор контактов — не пустая карточка: блока просто нет. */}
      {contacts.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('platformAboutContactsTitle')}</CardTitle>
            <CardDescription>{t('platformAboutContactsText')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {contacts.map(([network, url]) => (
              <a
                key={network}
                href={url}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm transition-colors hover:bg-muted/60"
              >
                {CONTACT_LABEL[network]}
                <ExternalLink className="size-3 text-muted-foreground" />
              </a>
            ))}
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">{ru.platformAboutFooter(BRAND_NAME)}</p>
    </div>
  );
}
