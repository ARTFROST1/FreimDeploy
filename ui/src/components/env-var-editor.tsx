import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Eye,
  EyeOff,
  Loader2,
  Trash2,
  Plus,
  Upload,
  Download,
  PackageOpen,
  PenLine,
  Users,
  AlertTriangle,
  ShieldCheck,
} from 'lucide-react';
import { Button, Input } from '@fd/uikit';
import { cn } from '@/lib/utils';
// isBuildExposed decides both the «доступна при сборке» badge AND whether the
// «в сборку» checkbox exists for a key — it must never drift from the
// pipeline's own selector, so it comes from the single @fd/shared constant
// (env-redeploy Task 4 fix round 1, F6) via env-scope's re-export.
import {
  isBuildExposed,
  ENV_MASK,
  normalizeEnvKey,
  applyDotenvImport,
  platformKeysInImport,
  visiblePlatformKeyNotes,
} from '@/lib/env-scope';
import type { EnvVariableOrigin, PlatformEnvKeyNote } from '@fd/shared';
import { parseDotenv } from '@/lib/dotenv';
import { ru, t } from '@/i18n';

export interface EnvVar {
  key: string;
  value: string;
  isSecret: boolean;
  /**
   * Opt-in: value gets baked into the build environment (readable via `ps`
   * on the server, and by dependency scripts during install/build) rather
   * than only injected into the running process. Keys matching a public
   * prefix are already build-exposed automatically (`isBuildExposed`
   * above, backed by `@fd/shared`'s `BUILD_EXPOSED_PREFIXES`) — the
   * checkbox is HIDDEN (not shown at all, not disabled+checked) for those
   * rows, since toggling it would be a no-op; the existing "доступна при
   * сборке" hint covers them instead.
   */
  buildExposed?: boolean;
  /**
   * Кто записал строку — платформа или владелец (§9.7, `GET /:id/env`).
   * Известно только для строк, ПРИШЕДШИХ с сервера: у только что добавленной
   * или набранной строки происхождения нет и быть не может, поэтому поле
   * необязательное, а не `'owner'` по умолчанию. Не редактируется и не
   * отправляется обратно: сервер его ВЫВОДИТ (`envOrigin`), а не хранит.
   */
  origin?: EnvVariableOrigin;
}

interface EnvVarEditorProps {
  vars: EnvVar[];
  onChange: (vars: EnvVar[]) => void;
  /** Keys present in the project's shared set — a row whose key is in here
   * shadows (overrides) an inherited variable, and gets a "переопределяет
   * общую" caption alongside the build-exposed one. */
  sharedKeys?: Set<string>;
  /**
   * key -> names of services that override that key with their own value
   * (`overridesByKey` in `@/lib/env-scope`). A row whose key is in here gets
   * a "переопределена в: …" caption. Only meaningful for the project's
   * shared rows — omit when editing a service's own set.
   */
  overriddenIn?: Map<string, string[]>;
  /**
   * Move focus into the value input of the row with `key` and select its
   * content. Bump `nonce` to re-fire even when `key` repeats (e.g. the
   * "Переопределить" button clicked twice for the same already-overridden
   * key). `autoFocus` doesn't work here — the row may already exist.
   */
  focusRequest?: { key: string; nonce: number };
  /**
   * Decrypted values fetched via the reveal endpoint, keyed by env var key —
   * present only for rows whose stored value is still the literal mask (an
   * unedited secret loaded from the server). Removing a key hides it again
   * (dots) without discarding anything server-side; showing it again just
   * re-fetches via `onReveal`. A typed-fresh secret never needs this map —
   * its real value already lives in `vars[i].value`.
   */
  revealedValues?: Map<string, string>;
  /** Keys currently mid-fetch via `onReveal` — shows a spinner on the eye. */
  revealingKeys?: Set<string>;
  /** Decrypt a still-masked secret row's real value on demand. */
  onReveal?: (key: string) => void;
  /** Re-hide an already-revealed row (drop it from `revealedValues`). */
  onHideRevealed?: (key: string) => void;
  /**
   * Keys repeated more than once within THIS list (`@/lib/env-scope`'s
   * `duplicateEnvKeys(vars)`) — never a cross-scope comparison, so a service
   * row legitimately shadowing a shared key (`sharedKeys` above) is never
   * flagged here. Every row sharing a flagged key gets the error caption, not
   * just the second one, so there's no "which row is the original" guessing.
   */
  duplicateKeys?: Set<string>;
  /**
   * Download the current list as a .env file. Omit to hide the "Экспорт"
   * button entirely — a host with no way to resolve masked secret values to
   * their real ones (i.e. no API access) has nothing meaningful to export.
   * The button itself does no work beyond calling this; a host whose export
   * needs a network round-trip (revealing masked secrets first) drives its
   * own loading state via `exporting`.
   */
  onExportClick?: () => void;
  /** Shows a spinner on the export button and disables it while true. */
  exporting?: boolean;
}

export function EnvVarEditor({
  vars,
  onChange,
  sharedKeys,
  overriddenIn,
  focusRequest,
  revealedValues,
  revealingKeys,
  onReveal,
  onHideRevealed,
  duplicateKeys,
  onExportClick,
  exporting,
}: EnvVarEditorProps) {
  const valueInputs = useRef(new Map<string, HTMLInputElement>());
  const importInput = useRef<HTMLInputElement>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  /**
   * Платформенные ключи, приехавшие ПОСЛЕДНИМ импортом `.env` (дефект A3).
   * Живут отдельным состоянием, а не выводятся из `vars`: `DATABASE_URL`,
   * который платформа записала сама при создании управляемой базы, — законная
   * строка окружения, и ругаться на неё было бы враньём. Предупреждаем ровно о
   * том, что владелец только что притащил файлом.
   */
  const [importedPlatformKeys, setImportedPlatformKeys] = useState<PlatformEnvKeyNote[]>([]);

  useEffect(() => {
    if (!focusRequest) return;
    const el = valueInputs.current.get(focusRequest.key);
    if (el) {
      el.focus();
      el.select();
    }
  }, [focusRequest?.nonce]);

  const update = (index: number, patch: Partial<EnvVar>) => {
    const next = vars.map((v, i) => (i === index ? { ...v, ...patch } : v));
    onChange(next);
  };

  const remove = (index: number) => {
    onChange(vars.filter((_, i) => i !== index));
  };

  const add = () => {
    onChange([...vars, { key: '', value: '', isSecret: true, buildExposed: false }]);
  };

  /**
   * Read the selected .env file client-side and merge it into `vars` —
   * `applyDotenvImport` overwrites the value of a key that's already present
   * (keeping its `isSecret`/`buildExposed`) and appends anything new as a
   * secret. Nothing reaches the server until "Сохранить".
   */
  const handleImportFile = async (file: File) => {
    const text = await file.text();
    const entries = parseDotenv(text);
    if (entries.length === 0) {
      toast.error(t('componentsEnvImportEmpty'));
      return;
    }
    const { rows, added, updated } = applyDotenvImport(vars, entries);
    onChange(rows);
    // Дефект A3: dev-`.env` целиком — обычный способ занести в проект чужой
    // `DATABASE_URL`, и до правки он принимался молча. Ничего не блокируем
    // (внешняя база — законный сценарий), но говорим об этом СЕЙЧАС, а не
    // отказом 409 при попытке создать управляемую базу через полчаса.
    const platformKeys = platformKeysInImport(entries);
    setImportedPlatformKeys(platformKeys);
    const parts = [
      added > 0 && ru.componentsEnvImportAdded(added),
      updated > 0 && ru.componentsEnvImportUpdated(updated),
    ].filter(Boolean);
    toast.success(
      parts.length > 0
        ? ru.componentsEnvImportSummary(parts.join(', '))
        : t('componentsEnvImportNoChanges'),
    );
  };

  /** «Убрать эти ключи» — снимает импортированные платформенные строки и предупреждение. */
  const dropImportedPlatformKeys = () => {
    const keys = new Set(importedPlatformKeys.map((note) => note.key));
    onChange(vars.filter((v) => !keys.has(v.key)));
    setImportedPlatformKeys([]);
  };

  /**
   * Что из импортированного показывать предупреждением — правило в чистом
   * `visiblePlatformKeyNotes` (§9.7): убранная руками строка повода не даёт, а
   * строка, которую записала САМА платформа, законна и обходится стороной —
   * у неё есть собственный бейдж, а кнопка «Убрать эти ключи» на ней
   * предлагала бы снести строку подключения управляемой базы.
   */
  const platformKeyWarnings = visiblePlatformKeyNotes(importedPlatformKeys, vars);

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    setIsDraggingFile(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    // Fires on every child boundary crossing too — only actually leaving the
    // whole drop zone (relatedTarget outside it) should clear the highlight,
    // or it flickers on every row the pointer passes over while dragging.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDraggingFile(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files[0];
    if (file) void handleImportFile(file);
  };

  return (
    <div
      className={cn(
        'space-y-3 rounded-lg transition-colors',
        isDraggingFile && 'outline-dashed outline-2 outline-primary/50 bg-primary/5',
      )}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {platformKeyWarnings.length > 0 && (
        <div className="rounded-lg border border-status-warning/40 bg-status-warning/5 p-3 space-y-2">
          <p className="flex items-start gap-2 text-xs font-medium text-status-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('componentsEnvImportPlatformWarning')}</span>
          </p>
          <ul className="space-y-1 pl-6 text-xs text-muted-foreground">
            {platformKeyWarnings.map((note) => (
              <li key={note.key}>
                <code className="font-mono text-foreground">{note.key}</code> — {note.reason}
              </li>
            ))}
          </ul>
          <div className="pl-6">
            <Button type="button" variant="outline" size="sm" onClick={dropImportedPlatformKeys}>
              <Trash2 className="h-4 w-4" />
              {t('componentsEnvDropPlatformKeys')}
            </Button>
          </div>
        </div>
      )}

      {vars.length > 0 && (
        <div className="grid grid-cols-[1fr_1fr_auto_auto] gap-2 text-xs font-medium text-muted-foreground px-1">
          <span>{t('componentsEnvColKey')}</span>
          <span>{t('componentsEnvColValue')}</span>
          <span className="w-9" />
          <span className="w-9" />
        </div>
      )}

      {vars.map((v, i) => {
        // A row still carrying the literal mask is an unrevealed, unedited
        // secret loaded from the server — its real value doesn't live in
        // `v.value` yet, only (maybe) in `revealedValues` after a fetch. Any
        // other row (typed fresh, edited, or non-secret) already holds its
        // real value locally and needs no round-trip to show/hide it.
        const isMaskedRow = v.isSecret && v.value === ENV_MASK;
        const revealedValue = isMaskedRow ? revealedValues?.get(v.key) : undefined;
        const isRevealing = isMaskedRow && revealingKeys?.has(v.key);

        const displayValue = revealedValue ?? v.value;
        const masked = isMaskedRow ? revealedValue === undefined : v.isSecret;
        const isDuplicateKey = !!v.key && duplicateKeys?.has(v.key);

        const toggleVisibility = () => {
          if (!isMaskedRow) {
            update(i, { isSecret: !v.isSecret });
          } else if (revealedValue !== undefined) {
            onHideRevealed?.(v.key);
          } else if (!isRevealing) {
            onReveal?.(v.key);
          }
        };

        return (
          <div key={i} className="space-y-1.5">
            <div className="grid grid-cols-[1fr_1fr_auto_auto] gap-2 items-center">
              <Input
                value={v.key}
                onChange={(e) => update(i, { key: normalizeEnvKey(e.target.value) })}
                placeholder="KEY_NAME"
                aria-invalid={isDuplicateKey}
                className={cn(
                  'font-mono text-sm',
                  // Токен ТЕКСТА/РАМКИ разрушающего действия, а не заливки:
                  // `border-destructive` в тёмной теме — это #7f1d1d, рамка
                  // «поле невалидно» была темнее собственного поля и не
                  // отличалась от обычной.
                  isDuplicateKey &&
                    'border-destructive-text focus-visible:ring-destructive-text/40',
                )}
              />
              <Input
                type={masked ? 'password' : 'text'}
                value={displayValue}
                onChange={(e) => update(i, { value: e.target.value })}
                placeholder={t('componentsEnvValuePlaceholder')}
                className="font-mono text-sm"
                ref={(el) => {
                  // Blank keys (e.g. two rows just added via "Добавить", both
                  // still unnamed) would collide on the same map entry — skip
                  // registering those; `focusRequest.key` is always a
                  // concrete, already-typed key, never blank.
                  if (!v.key) return;
                  if (el) valueInputs.current.set(v.key, el);
                  else valueInputs.current.delete(v.key);
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={toggleVisibility}
                disabled={isRevealing}
                className={cn(
                  'text-muted-foreground hover:text-foreground',
                  !masked && 'text-foreground',
                )}
                title={
                  isRevealing
                    ? t('componentsEnvDecrypting')
                    : masked
                      ? t('componentsRevealValue')
                      : t('componentsHideValue')
                }
              >
                {isRevealing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : masked ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => remove(i)}
                // Иконка корзины — РАЗРУШАЮЩЕЕ ДЕЙСТВИЕ, а не «что-то
                // сломалось»: `--destructive-text`, не `--status-error`.
                className="text-muted-foreground hover:text-destructive-text"
                title={t('componentsEnvDeleteVar')}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-1">
              {isDuplicateKey && (
                <p className="flex items-center gap-1.5 text-micro text-destructive-text">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  {t('componentsEnvDuplicateKey')}
                </p>
              )}
              {isBuildExposed(v.key) ? (
                // `text-link`, а не сырой `sky-500`: на белой карточке светлой
                // темы sky-500 давал 2.77:1 — зеркальный близнец дефекта
                // `text-destructive`, только в другой теме. Синий тут не
                // «ссылка», а единственный синий токен системы; смысл несёт
                // иконка и текст, а метка «в сборку» стоит рядом с оранжевой
                // «переопределена» и обязана от неё отличаться.
                <p className="flex items-center gap-1.5 text-micro text-link">
                  <PackageOpen className="h-3 w-3 shrink-0" />
                  {t('componentsEnvBuildExposedRow')}
                </p>
              ) : (
                <label
                  className="flex w-fit items-center gap-1.5 text-micro text-muted-foreground"
                  title={t('componentsEnvBuildExposeHint')}
                >
                  <input
                    type="checkbox"
                    checked={v.buildExposed ?? false}
                    onChange={(e) => update(i, { buildExposed: e.target.checked })}
                    className="h-3.5 w-3.5 rounded border-input accent-primary"
                  />
                  {t('componentsEnvBuildExposeLabel')}
                </label>
              )}
              {/* §9.7: чьё это значение. `DATABASE_URL`, записанный самой
                  платформой при создании управляемой базы, — законная строка,
                  и до этого бейджа отличить её от набранной руками было
                  нечем: панель либо ругалась на собственное значение, либо
                  молчала обо всём. */}
              {v.origin === 'platform' && (
                <p className="flex items-center gap-1.5 text-micro text-primary">
                  <ShieldCheck className="h-3 w-3 shrink-0" />
                  {t('componentsEnvOriginPlatform')}
                </p>
              )}
              {sharedKeys?.has(v.key) && (
                <p className="flex items-center gap-1.5 text-micro text-status-warning">
                  <PenLine className="h-3 w-3 shrink-0" />
                  {t('componentsEnvOverridesShared')}
                </p>
              )}
              {overriddenIn?.has(v.key) && (
                <p className="flex items-center gap-1.5 text-micro text-status-warning">
                  <Users className="h-3 w-3 shrink-0" />
                  {ru.componentsEnvOverriddenIn(overriddenIn.get(v.key)!.join(', '))}
                </p>
              )}
            </div>
          </div>
        );
      })}

      <div className="flex flex-wrap gap-2 mt-1">
        <Button type="button" variant="outline" size="sm" onClick={add}>
          <Plus className="h-4 w-4" />
          {t('componentsAdd')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => importInput.current?.click()}
        >
          <Download className="h-4 w-4" />
          {t('componentsEnvImport')}
        </Button>
        <input
          ref={importInput}
          type="file"
          // No `accept` filter: macOS Finder's file picker fails to match a
          // dotfile like `.env` against an extension/MIME allow-list (the
          // name has no "basename" for it to check the extension of) and
          // greys the file out entirely — a hard block, not a cosmetic one.
          // Content is validated after picking (`handleImportFile`'s
          // "не найдено ни одной переменной" toast) instead of gatekeeping
          // by filename.
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = ''; // allow re-selecting the same file next time
            if (file) void handleImportFile(file);
          }}
        />
        {onExportClick && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onExportClick}
            disabled={exporting || vars.length === 0}
            title={exporting ? t('componentsEnvExportDecrypting') : t('componentsEnvExportWarning')}
          >
            {exporting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Upload className="h-4 w-4" />
            )}
            {t('componentsEnvExport')}
          </Button>
        )}
      </div>
      <p className="text-micro text-muted-foreground">{t('componentsEnvDropHint')}</p>
    </div>
  );
}
