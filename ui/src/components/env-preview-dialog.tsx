import { useQuery } from '@tanstack/react-query';
import { AlertCircle } from 'lucide-react';
import type { Service } from '@fd/shared';

import { fetchEnvPreview } from '@/api/projects';
import { ENV_PREVIEW_SOURCE_LABELS, envPreviewValueText } from '@/lib/env-scope';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  Card,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  Badge,
  Skeleton,
  Alert,
  AlertTitle,
  AlertDescription,
} from '@fd/uikit';
import { ru, t } from '@/i18n';

export interface EnvPreviewDialogProps {
  projectId: string;
  service: Service;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * «Итоговое окружение» — read-only payoff screen for the project-vs-service
 * env inheritance model (Task 6). Shows exactly what `service`'s process
 * will see: the merged shared∪own∪frostdeploy.json set from
 * `GET /:id/env/preview`, with each row's source and, for build-exposed
 * keys, an extra badge.
 *
 * Fetched lazily — `enabled: open` — so opening a service tab never hits
 * GitHub; only actually opening this dialog does. Uses its own query key
 * (`['project', projectId, 'env-preview', service.id]`), never the
 * `['project', id, 'env']` prefix a save invalidates — this is a different
 * resource (merged preview, not panel rows) and must not be silently
 * refetched by an unrelated env save.
 *
 * Secret values arrive already masked (`••••••••`) from the server — this
 * dialog only ever renders `v.value` as given, no reveal/decrypt affordance.
 */
export function EnvPreviewDialog({
  projectId,
  service,
  open,
  onOpenChange,
}: EnvPreviewDialogProps) {
  const previewQuery = useQuery({
    queryKey: ['project', projectId, 'env-preview', service.id],
    queryFn: () => fetchEnvPreview(projectId, service.id),
    enabled: open,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{ru.componentsEnvPreviewTitle(service.name)}</DialogTitle>
          {/* Имя файла-контракта и имя платформенной переменной подставляются
              ЗДЕСЬ: в словаре им не место — их перевод ломает деплой (шапка
              `ui/src/i18n/index.ts`, замок `ui/src/i18n/__tests__/i18n.test.ts`). */}
          <DialogDescription>
            {ru.componentsEnvPreviewDescription('frostdeploy.json', 'FD_SHARED_DIR')}
          </DialogDescription>
        </DialogHeader>

        {previewQuery.isLoading && <Skeleton className="h-64 w-full rounded-xl" />}

        {previewQuery.error && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>{t('componentsLoadErrorTitle')}</AlertTitle>
            <AlertDescription>{previewQuery.error.message}</AlertDescription>
          </Alert>
        )}

        {previewQuery.data && (
          <div className="space-y-3">
            {previewQuery.data.vars.length === 0 ? (
              <div className="rounded-md border border-border py-6 text-center text-sm text-muted-foreground">
                {t('componentsEnvPreviewEmpty')}
              </div>
            ) : (
              <>
                {/* Три колонки (ключ/значение/источник) плюс `max-w-2xl`
                    диалога сами по себе укладывались в 375px, но `<table>`
                    без `table-layout: fixed` считает ширину колонок по
                    контенту — длинные пути (`FD_SHARED_DIR` и т.п.) без
                    переноса раздували и таблицу, и сам диалог шире экрана
                    (живой прогон 07.09.2026: диалог вылезал за оба края).
                    Ниже md — те же переменные карточками, таблица остаётся
                    прежней для md и выше. */}
                <div className="hidden max-h-[60vh] overflow-auto rounded-md border border-border md:block">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('componentsEnvColKey')}</TableHead>
                        <TableHead>{t('componentsEnvColValue')}</TableHead>
                        <TableHead>{t('componentsEnvColSource')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {previewQuery.data.vars.map((v) => {
                        const value = envPreviewValueText(v);
                        return (
                          <TableRow key={v.key}>
                            <TableCell className="max-w-[180px] break-all font-mono text-xs">
                              {v.key}
                            </TableCell>
                            <TableCell
                              className={
                                value.pending
                                  ? 'max-w-[260px] truncate text-xs italic text-muted-foreground'
                                  : 'max-w-[260px] truncate font-mono text-xs'
                              }
                              title={value.text}
                            >
                              {value.text}
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge
                                  variant="outline"
                                  className={
                                    // §9.5: платформенный слой — не «проект» и не
                                    // «сервис»; отличаем его и цветом, иначе
                                    // `FD_SVC_*` читается как чужая опечатка в
                                    // наборе владельца.
                                    v.source === 'platform'
                                      ? 'border-primary/40 px-1.5 py-0 text-micro font-normal text-primary'
                                      : 'px-1.5 py-0 text-micro font-normal'
                                  }
                                >
                                  {ENV_PREVIEW_SOURCE_LABELS[v.source]}
                                </Badge>
                                {v.buildExposed && (
                                  <Badge
                                    variant="outline"
                                    // Та же метка «доступна при сборке», что в
                                    // `env-editor-card.tsx` — и тот же токен:
                                    // sky-500 давал 2.77:1 в светлой теме.
                                    className="border-link/40 px-1.5 py-0 text-micro font-normal text-link"
                                  >
                                    {t('componentsEnvBuildExposedBadge')}
                                  </Badge>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>

                <div className="max-h-[60vh] space-y-2 overflow-auto md:hidden">
                  {previewQuery.data.vars.map((v) => {
                    const value = envPreviewValueText(v);
                    return (
                      <Card key={v.key} className="p-3">
                        <p className="break-all font-mono text-xs font-medium">{v.key}</p>
                        <p
                          className={
                            value.pending
                              ? 'mt-1 break-all text-xs italic text-muted-foreground'
                              : 'mt-1 break-all font-mono text-xs'
                          }
                        >
                          {value.text}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant="outline"
                            className={
                              v.source === 'platform'
                                ? 'border-primary/40 px-1.5 py-0 text-micro font-normal text-primary'
                                : 'px-1.5 py-0 text-micro font-normal'
                            }
                          >
                            {ENV_PREVIEW_SOURCE_LABELS[v.source]}
                          </Badge>
                          {v.buildExposed && (
                            <Badge
                              variant="outline"
                              className="border-link/40 px-1.5 py-0 text-micro font-normal text-link"
                            >
                              {t('componentsEnvBuildExposedBadge')}
                            </Badge>
                          )}
                        </div>
                      </Card>
                    );
                  })}
                </div>
              </>
            )}

            {previewQuery.data.file.reason === 'absent' && (
              <p className="text-xs text-muted-foreground">
                {ru.componentsEnvPreviewNoConfigFile('frostdeploy.json')}
              </p>
            )}

            {previewQuery.data.file.reason === 'unreadable' && (
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">
                  {ru.componentsEnvPreviewUnreadableConfigFile('frostdeploy.json')}
                </p>
                {previewQuery.data.file.warning && (
                  <p className="text-micro text-muted-foreground/70">
                    {previewQuery.data.file.warning}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
