import { useState, useEffect, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  Button,
  Input,
} from '@fd/uikit';
import { createConfirmStore, type ConfirmRequest } from '@/lib/confirm-store';
import { ru, t } from '@/i18n';

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmText: string;
  onConfirm: () => void;
  loading?: boolean;
  /**
   * Require the user to type `confirmText` before confirming. Reserve this for
   * IRREVERSIBLE actions (deleting a project, wiping data). For reversible ones
   * — a rollback to a known-good release, unlinking a re-addable domain — set
   * false so a single click is enough (AUDIT T3.6).
   */
  requireTyping?: boolean;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  onConfirm,
  loading,
  requireTyping = true,
}: ConfirmDialogProps) {
  const [value, setValue] = useState('');

  useEffect(() => {
    if (!open) setValue('');
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {requireTyping && (
          <div className="py-4">
            <Input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={ru.componentsConfirmTypePlaceholder(confirmText)}
              autoFocus
            />
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading}>
            {t('commonCancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={onConfirm}
            disabled={(requireTyping && value !== confirmText) || loading}
          >
            {loading
              ? t('componentsConfirmRunning')
              : requireTyping
                ? t('componentsConfirmSubmit')
                : confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ *
 * Императивное подтверждение (QA F-5)
 * ------------------------------------------------------------------ */

/**
 * `confirmAction()` — замена `window.confirm` там, где диалог нельзя
 * отрендерить по месту: `useRebuildDeploy` — хук, а его четыре вызывающих
 * (шапка проекта, обзор, баннер устаревшего env, консоль деплоя) знают о нём
 * только как о `onClick={rebuild}`. Один общий хост на документ показывает
 * ТОТ ЖЕ `<ConfirmDialog>`, что и остальные подтверждения панели, поэтому
 * второй визуальной идиомы не появляется.
 *
 * Хост живёт в отдельном react-root на `document.body`: смонтировать его в
 * дерево приложения значило бы править `app.tsx`, а диалогу из контекстов
 * приложения ничего не нужно — тема висит классом на `<html>`, radix
 * портирует контент в body сам. Стейт вокруг хоста — чистый
 * `ui/src/lib/confirm-store.ts` (он и покрыт тестами; jsdom в проекте `ui`
 * не поднимается).
 *
 * Возвращает `false` на отказ и на закрытие — «отмена = ничего не делать».
 */
const confirmStore = createConfirmStore();

let confirmHostRoot: Root | null = null;

function ensureConfirmHost() {
  if (confirmHostRoot || typeof document === 'undefined') return;
  const mount = document.createElement('div');
  mount.dataset.confirmHost = '';
  document.body.appendChild(mount);
  confirmHostRoot = createRoot(mount);
  confirmHostRoot.render(<ConfirmHost />);
}

function ConfirmHost() {
  const pending = useSyncExternalStore(confirmStore.subscribe, confirmStore.getSnapshot);
  if (!pending) return null;

  return (
    <ConfirmDialog
      // key — чтобы набранный текст не переезжал из прошлой заявки в новую.
      key={pending.id}
      open
      onOpenChange={(open) => {
        if (!open) confirmStore.settle(pending.id, false);
      }}
      title={pending.title}
      description={pending.description}
      confirmText={pending.confirmText}
      requireTyping={pending.requireTyping ?? false}
      onConfirm={() => confirmStore.settle(pending.id, true)}
    />
  );
}

export function confirmAction(request: ConfirmRequest): Promise<boolean> {
  ensureConfirmHost();
  return confirmStore.request(request);
}
