import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Badge, Input, Label, buttonVariants, cn } from '@fd/uikit';
import type { JsonSchemaDef } from './api';
import { uploadImage } from './api';
import { t } from './i18n';

/** Стили нативного `<select>`/многострочного `<textarea>` — Radix `Select`
 *  из @fd/uikit не подходит: его `Select.Item` не допускает `value=""`
 *  (структурное ограничение Radix), а «не выбрано»/«все категории» — ровно
 *  такой пункт в нескольких местах формы (см. `SelectField`/textarea ниже и
 *  CatalogList.tsx). Тот же вывод, что Toolbar.tsx (таск 2) сделал для
 *  пикера страниц: замена ради вида без выигрыша, риск для механики. Классы
 *  скопированы с Input-примитива (packages/ui/src/components/ui/input.tsx),
 *  а не унаследованы — Radix здесь не встаёт между `<input>`/`<select>` и
 *  DOM, поэтому нет компонента, у которого их можно было бы просто занять.
 *  Высота при этом читает ТОТ ЖЕ CSS-токен `--fd-control-h` (волна «Скорость
 *  и палец», packages/ui/src/styles/tokens.css), что и Input-примитив, —
 *  копия класса не значит копию числа: разъехаться высоте с остальными
 *  полями формы больше нечем, обе стороны берут значение из одного места. */
export const fieldControlClassName =
  'flex h-[var(--fd-control-h)] w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';
export const fieldTextareaClassName =
  'flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm transition-colors resize-y placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

export { resolvePreview, assetPreviewUrl } from './image-preview';
export type { UploadCache, UploadCacheEntry } from './image-preview';
import { resolvePreview, type UploadCache } from './image-preview';
import { linesToItems, itemsToLines, itemsHint, withPerLineSuffix } from './lib/string-list';
import { fieldLabel } from './lib/field-label';

// `buildCategoryOptions` and its types live in a pure, React-free module so
// their unit test can import them without dragging this JSX component (and
// thus `react`) into a vitest run that has no frontend deps installed. Kept
// re-exported here so existing `from './SchemaForm'` consumers are unchanged.
export { buildCategoryOptions } from './lib/category-options';
export type { CategoryOption, BuildCategoryOptionsOpts } from './lib/category-options';
import type { CategoryOption } from './lib/category-options';

/**
 * One field from the JSON Schema → one input. The Russian label is the
 * field's `description` (generated from Zod .describe() in astro-starter);
 * the field name is the fallback for fields someone forgot to describe.
 *
 * `activeField` carries the focus intent from a click on the live site
 * (TinaCMS's experimental_focusIntent pattern): when it names this field,
 * the input focuses itself, scrolls into view and flashes. For object
 * fields the dot-path remainder is passed down ("cta.label" → "label").
 * `focusNonce` re-arms the effect when the same element is clicked twice.
 */
export function FieldInput({
  name,
  def,
  value,
  savedValue,
  onChange,
  activeField,
  focusNonce,
  onFocusField,
  parentPath = '',
  dotPath,
  required = false,
  fieldErrors,
  onClearError,
  missPaths,
  uploadCache,
  categoryOptions,
  isNewItem = false,
  takenIds,
  onIdProblemChange,
}: {
  name: string;
  def: JsonSchemaDef;
  value: unknown;
  /**
   * The same field's slice of the last-saved snapshot (Editor's
   * `savedValues`), threaded down through the exact same recursion as
   * `value` — an object field passes `savedObj[key]` just like it passes
   * `obj[key]` for `value`. A field is "dirty" (unsaved) when
   * `JSON.stringify(value) !== JSON.stringify(savedValue)`; for an object/
   * group field this naturally aggregates to "something inside changed"
   * since its own `value`/`savedValue` are the whole subtree. Undefined
   * (e.g. a brand-new array item that has no counterpart in the saved
   * snapshot) compares unequal to any defined value, so every field of an
   * unsaved new item shows dirty — intentional.
   */
  savedValue?: unknown;
  /**
   * Called with (fieldDotPath, value) — the LEAF's own dot-path from the item
   * root ("cta.label", matching `FieldPath.field`/the site's `data-cms`
   * format) and its new primitive value. The object-field branch below passes
   * `onChange` straight through unchanged to its children (only `dotPath`
   * accumulates per level), so however deep the edit happened, the owner
   * (Editor's `onFormEdit`) always receives the exact leaf that changed
   * instead of a whole merged subtree — that whole-subtree shape used to be
   * sent to `postApply`, which silently drops anything that isn't a
   * string/number, which is why nested fields (e.g. a CTA's "label") used to
   * never live-patch the iframe and looked "stuck" on their old value.
   */
  onChange: (fieldPath: string, v: unknown) => void;
  activeField?: string | null;
  focusNonce?: number;
  onFocusField?: (fieldPath: string) => void;
  /**
   * Server instancePath up to (not including) this field — "" at the top of a
   * singleton, "/0" for array item 0, "/0/cta" once inside that item's nested
   * "cta" object. Built up one level per recursion so the path assembled here
   * (`${parentPath}/${name}`) matches the Ajv instancePath the server emits
   * for the same field (see content-service.ts `validateCollectionValue`),
   * letting `fieldErrors` lookups line up exactly.
   */
  parentPath?: string;
  /**
   * Accumulated dot-path from the item root to THIS field ("cta.label"),
   * matching `FieldPath.field` / the site's `data-cms` attribute format.
   * Defaults to `name` at the top of a recursion (a top-level field's dot
   * path is just its own key); the object-field branch below appends
   * `.${key}` per nested level. Used both to report the changed leaf via
   * `onChange` and to look this field up in `missPaths`.
   */
  dotPath?: string;
  /** Whether `name` is in the parent schema's `required` array. */
  required?: boolean;
  /**
   * Whether the ITEM this field belongs to has never been saved — Editor's
   * array branch passes `savedItem === undefined` (see its doc comment on
   * that variable), ProductForm passes `editingSlug === null`. Only the
   * `id` branch below reads this: a new item's `id` renders as an editable
   * input (so a client gets a human id like `furnitura` instead of the
   * auto-generated `categories-3`), a saved item's stays the read-only
   * display it always was — an id, once committed, addresses the item by
   * that exact value everywhere (astro's routing, other items' `parent`
   * references), so letting it change out from under a saved record would
   * silently break those references. Threaded down through the object-field
   * recursion unchanged, same as `fieldErrors`/`missPaths`, in case a future
   * schema ever nests an `id` field inside an object.
   */
  isNewItem?: boolean;
  /**
   * Round-2 (post-review) fix: every OTHER item's committed `id` in this
   * same collection — i.e. `values[collection]`'s ids minus this item's own
   * — passed only to the `id` branch below, only meaningful when
   * `isNewItem` is true. Typing a value that collides with one of these
   * must NOT commit into `values` (see the `id` branch's local-draft
   * handling): committing a colliding id would make the NEW item's
   * `savedItem` lookup (Editor's array branch, keyed by `id`) accidentally
   * resolve to the EXISTING record with that id — every field of the new
   * item would then diff its dirty-dot against a stranger's saved values,
   * and Editor's per-item React `key` would collide with that existing
   * item's key. The guard here is what makes that scenario structurally
   * impossible: `values` can never contain a duplicate id in the first
   * place, so no downstream lookup-by-id can ever mismatch.
   */
  takenIds?: Set<string>;
  /**
   * M6 (deep-hunt): called with whether THIS field currently has an
   * unresolved id problem (pattern-invalid or taken — see `takenIds` above)
   * — only ever invoked by the `id` branch of a NEW item, and only fires
   * `true` while the client hasn't fixed it yet. The `takenIds` guard
   * already keeps a bad id out of `values` (so the record CAN'T be saved
   * under a colliding/malformed id), but nothing used to stop the client
   * from clicking Save/Publish anyway — the whole COLLECTION would then
   * commit with that one item's id silently frozen at its last-good value,
   * which visibly disagrees with whatever the (still-invalid) input shows.
   * Editor.tsx aggregates this per-item (see its `reportIdProblem`) and
   * disables Save/Publish while ANY currently-mounted new item reports a
   * problem. Threaded down through the object-field recursion unchanged,
   * same as `onClearError`, in case a future schema ever nests an `id`
   * field inside an object.
   */
  onIdProblemChange?: (hasProblem: boolean) => void;
  /** Server-side validation errors keyed by instancePath, e.g. "/0/rating".
   * Passed down unchanged through the recursion — each field computes its
   * own instancePath and looks itself up. */
  fieldErrors?: Record<string, string>;
  /** Called with this field's instancePath whenever it's edited, so the
   * owner can drop its now-stale server error (if any). */
  onClearError?: (path: string) => void;
  /**
   * Dot-paths (see `dotPath` above), pre-scoped by Editor to the current
   * collection/item, that a live 'apply' bounced off the site as
   * 'apply-miss' — this field's value isn't reflected in the DOM, so instead
   * of a dirty/clean dot it gets a "visible after publish" badge. Passed down
   * unchanged through the recursion, same as `fieldErrors`.
   */
  missPaths?: Set<string>;
  /** The session's `fd-upload://` → picked-file cache (see `UploadCache`
   * above). Only consulted by the `format: 'image'` branch and the
   * array-of-images branch. */
  uploadCache?: UploadCache;
  /**
   * Flattened category tree (catalog wave, see `buildCategoryOptions`) for
   * `format: 'ref:categories'` fields — top-level categories at `depth: 0`,
   * their children at `depth: 1` (rendered with a `— ` indent prefix).
   * Threaded down through the recursion unchanged, same as
   * `fieldErrors`/`uploadCache`; only the `ref:categories` branch below
   * reads it. Built by whichever screen owns the field: Editor.tsx (this
   * same `categories` collection, edited on this same screen) and
   * форма каталога (Task 10, for `productSchema.category`) each call
   * `buildCategoryOptions` themselves — SchemaForm itself never fetches
   * categories.
   */
  categoryOptions?: CategoryOption[];
}) {
  // §5.11: `def.description ?? name` показывал клиенту сырой английский ключ
  // и молчал об этом. Текст остался тем же (другого имени у поля нет), но
  // рядом теперь зажигается плашка — см. lib/field-label.ts.
  const { text: label, unlabeled } = fieldLabel(def.description, name);
  const noLabelBadge = unlabeled ? (
    <Badge
      variant="outline"
      title={t('fieldNoLabelHint')}
      className="ml-1.5 align-middle font-normal text-status-warning"
    >
      {t('fieldNoLabel')}
    </Badge>
  ) : null;
  const isActive = activeField === name;
  const inputRef = useRef<
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLDivElement | null
  >(null);
  // Image-field upload-in-flight state. Local to this one input (not lifted
  // to Editor) because it's purely this picker's own UI concern — the only
  // thing Editor/the draft need to know is the resulting tempPath, which
  // arrives via the normal `onChange` once the upload resolves.
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // Array-of-images branch only: which item index (if any) has an upload
  // in flight — a single `uploading` boolean can't tell the picker for item
  // 2 apart from item 0, so each item's picker checks `uploadingIndex === i`
  // instead of the shared `uploading` above (which the single-image branch
  // still uses).
  const [uploadingIndex, setUploadingIndex] = useState<number | null>(null);
  // `id` branch (new item) only, round-2 fix: the raw text the client has
  // typed so far, kept SEPARATE from the committed `value` prop. `null`
  // until the client types their first character, at which point it takes
  // over as the display source of truth (see the `id` branch below) — the
  // input must always show exactly what was typed, even mid-collision,
  // while `value`/`values[collection]` only ever advances to a candidate
  // that passed the taken-id guard. Persists across re-renders of this same
  // FieldInput instance (stable as long as Editor's per-item React key
  // stays stable — see Editor.tsx's `savedIds`-based key), reverting to
  // `null` on the one-time remount a successful save causes.
  const [idDraft, setIdDraft] = useState<string | null>(null);
  // Hoisted out of the `id` branch below (M6, deep-hunt) so BOTH that
  // branch's own render AND the reporting effect right after it can use the
  // exact same values — computed unconditionally (hooks must run every
  // render regardless of which branch this component ends up returning),
  // but only ever non-null when this instance actually IS a new item's `id`
  // field; every other field's `idDisplayValue` stays `null` and both
  // problem flags stay `false`.
  const idDisplayValue =
    name === 'id' && isNewItem ? (idDraft ?? (typeof value === 'string' ? value : '')) : null;
  const idPatternProblem =
    idDisplayValue !== null && idDisplayValue.length > 0 && !/^[a-z0-9-]+$/.test(idDisplayValue);
  const idTakenProblem =
    idDisplayValue !== null && idDisplayValue !== '' && (takenIds?.has(idDisplayValue) ?? false);

  // C1 (re-review): Editor passes a FRESH inline arrow
  // (`(hasProblem) => reportIdProblem(\`new-${idx}\`, hasProblem)`) as
  // `onIdProblemChange` on every render. If the reporting effect below
  // depended on that identity, it would re-run every render — and on the
  // exact M6 path (a new item with a bad id, so the report is `true`) the
  // cleanup would fire `(false)` (Editor drops the key → new Set → re-render)
  // then the body `(true)` (re-adds → new Set → re-render), each Editor
  // re-render minting a new arrow → effect re-runs → infinite loop →
  // "Maximum update depth exceeded" white-screens the editor. So keep the
  // latest reporter in a ref (synced every render) and depend the reporting
  // effect ONLY on the problem booleans: a new parent identity no longer
  // re-runs it, while the unmount `(false)` report still points at the
  // current parent callback and a genuine true→false transition still fires.
  const onIdProblemChangeRef = useRef(onIdProblemChange);
  useEffect(() => {
    onIdProblemChangeRef.current = onIdProblemChange;
  });

  // M6 (deep-hunt): reports this field's own id problem (if any) to
  // whoever's listening (Editor.tsx's `reportIdProblem`) every time it
  // changes, and clears it (`false`) on unmount — an item being removed, or
  // the one-time remount a successful save causes (see `idDraft`'s doc
  // comment) — so a fixed/saved/deleted item's stale "still broken" flag
  // never outlives the field instance that raised it.
  useEffect(() => {
    onIdProblemChangeRef.current?.(idPatternProblem || idTakenProblem);
    return () => onIdProblemChangeRef.current?.(false);
  }, [idPatternProblem, idTakenProblem]);

  const path = `${parentPath}/${name}`;
  const fieldDotPath = dotPath ?? name;
  const error = fieldErrors?.[path];
  // `<Label>` (@fd/uikit) is no longer a wrapping `<label>` around its
  // control (the old `.fd-field` markup was `<label>…<input/></label>`,
  // implicit association) — it's a sibling now, so a stable id/htmlFor pair
  // is what keeps "click the label text → focus the field" working. `path`
  // is already unique per field instance (parentPath + name); '/'  isn't a
  // legal `id` character, so it's swapped for '-'.
  const controlId = `field${path.replace(/\//g, '-')}`;
  const requiredMark = required ? <span className="ml-0.5 text-status-error">*</span> : null;
  // Unsaved-edit indicator: differs from the last-saved snapshot at this
  // exact node (see the `savedValue` doc above for how it lines up).
  // Safe to compare by JSON.stringify (key order matters to it) only because
  // `value` and `savedValue` both come from the same shape of object
  // (`values`/`savedValues` in Editor, built by cloning/editing the same
  // server response) — an independently-constructed object with the same
  // keys in a different order would false-positive as dirty.
  const isFieldDirty = JSON.stringify(value) !== JSON.stringify(savedValue);
  // CMS-F11: чёрная точка 6px рядом с чёрным текстом читалась как типографский
  // мусор — владелец не различал «проколотую и непроколотую». Янтарная точка
  // 8px с подсказкой при наведении: цвет несёт смысл (внимание, не сохранено),
  // а не только форма.
  const dirtyDot = isFieldDirty ? (
    <span
      title={t('legendUnsaved')}
      className="ml-1.5 inline-block size-2 shrink-0 rounded-full bg-status-warning align-middle"
    />
  ) : null;
  // "Visible after publish": string AND number/integer fields ARE
  // live-patchable in principle (postApply forwards both — its guard is
  // `typeof value === 'string' || 'number'` — and fd-edit's
  // applyAttrOrText/textContent patch accepts either), so they rely purely
  // on miss-detection (apply-miss really did bounce off the DOM, e.g. no
  // matching element on this page, or a field like `rating` that isn't
  // annotated with data-cms at all and is rendered as star icons instead of
  // text). boolean and array fields can never be live-patched as text in the
  // first place (a checkbox, a bullet list) — see the `missPaths` doc above.
  const isMiss = missPaths?.has(fieldDotPath) ?? false;
  const livePatchable = def.type === 'string' || def.type === 'number' || def.type === 'integer';
  const showMissBadge = isMiss || !livePatchable;
  const missBadge = showMissBadge ? (
    <Badge variant="outline" className="ml-1.5 align-middle font-normal text-muted-foreground">
      {t('missBadge')}
    </Badge>
  ) : null;

  function handleChange(v: unknown) {
    onChange(fieldDotPath, v);
    onClearError?.(path);
  }

  /**
   * Image field "Заменить…" input: upload the picked file (Task 14's
   * endpoint), cache it under the returned tempPath so the thumbnail and
   * Editor's live-iframe patch can both find the actual bytes later, then
   * hand the tempPath to the field like any other edit. Revokes the
   * PREVIOUS blob URL if the field's old value was itself an unpublished
   * `fd-upload://` (this field is being replaced again before ever being
   * saved/published) — an already-published value has no cache entry to
   * revoke, and a value from a fresh reload was never in this session's
   * cache in the first place.
   */
  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Reset immediately so picking the exact same file again still fires a
    // change event next time.
    e.target.value = '';
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    try {
      const { tempPath } = await uploadImage(file);
      const url = URL.createObjectURL(file);
      const oldValue = typeof value === 'string' ? value : '';
      if (oldValue.startsWith('fd-upload://')) {
        const stale = uploadCache?.get(oldValue);
        if (stale) URL.revokeObjectURL(stale.url);
        uploadCache?.delete(oldValue);
      }
      uploadCache?.set(tempPath, { file, url });
      handleChange(tempPath);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }

  useEffect(() => {
    if (!isActive || !inputRef.current) return;
    const el = inputRef.current;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.animate?.(
      [{ boxShadow: '0 0 0 4px rgba(37,99,235,.45)' }, { boxShadow: '0 0 0 0 rgba(37,99,235,0)' }],
      { duration: 900 },
    );
  }, [isActive, focusNonce]);

  const focusProps = onFocusField ? { onFocus: () => onFocusField(name) } : {};

  if (name === 'id') {
    // A NEW item's id is still editable — this is the client's one chance to
    // set a human id (`furnitura`, not `categories-3`) before it's saved and
    // starts addressing the record everywhere (astro's routing, other
    // items' `parent` references). Once saved (`isNewItem` false from then
    // on, since `savedItem`/`editingSlug` now exist), it reverts to the
    // read-only display below — changing a committed id would silently
    // break whatever already points at the old one.
    if (isNewItem) {
      // Round-2 fix: the DISPLAYED value is the local draft once the client
      // has typed anything (`idDraft`), falling back to the committed
      // `value` prop before that — the input always echoes exactly what was
      // typed, never fighting the client. The COMMITTED value (`value`
      // itself, via `handleChange` below) only advances when the current
      // text is both pattern-valid and not in `takenIds` — see `takenIds`'
      // doc comment for why a colliding id must never reach `values`.
      // `idDisplayValue`/`idPatternProblem`/`idTakenProblem` are hoisted
      // above (M6, deep-hunt) — computed once, shared with the reporting
      // effect right below their declaration.
      const displayValue = idDisplayValue ?? '';

      function handleIdInput(next: string) {
        setIdDraft(next);
        const nextOk = next === '' || /^[a-z0-9-]+$/.test(next);
        const nextTaken = next !== '' && (takenIds?.has(next) ?? false);
        // Only a valid, unoccupied candidate ever reaches `values` — an
        // invalid or colliding keystroke stays visible (via `idDraft`
        // above) but the committed id, and everything keyed off it
        // (Editor's `savedIds`/`savedItem` lookup, the item's React key),
        // stands still until the client fixes it.
        if (nextOk && !nextTaken) handleChange(next);
      }

      const idHasError = idPatternProblem || idTakenProblem || Boolean(error);
      return (
        <div className="my-3 space-y-1.5">
          <Label htmlFor={controlId}>
            {t('idPrefix')}
            {requiredMark}
          </Label>
          <Input
            id={controlId}
            ref={inputRef as React.RefObject<HTMLInputElement>}
            className={cn(idHasError && 'border-status-error focus-visible:ring-status-error')}
            type="text"
            value={displayValue}
            onChange={(e) => handleIdInput(e.target.value)}
            {...focusProps}
          />
          <p className="text-micro leading-snug text-muted-foreground">{t('idEditableHint')}</p>
          {idTakenProblem && <p className="text-xs text-status-error">{t('idTakenError')}</p>}
          {!idTakenProblem && idPatternProblem && (
            <p className="text-xs text-status-error">{t('idPatternError')}</p>
          )}
          {error && <p className="text-xs text-status-error">{error}</p>}
        </div>
      );
    }
    return (
      <div className="my-3 text-micro text-muted-foreground">
        {t('idPrefix')}
        {String(value ?? '')}
      </div>
    );
  }

  if (def.type === 'boolean') {
    return (
      <label className="my-3 flex items-center gap-2">
        <input
          ref={inputRef as React.RefObject<HTMLInputElement>}
          type="checkbox"
          className="size-4 accent-primary"
          checked={Boolean(value)}
          onChange={(e) => handleChange(e.target.checked)}
          {...focusProps}
        />
        <span className="text-sm text-foreground">
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </span>
        {error && <p className="text-xs text-status-error">{error}</p>}
      </label>
    );
  }

  if (def.type === 'string' && def.format === 'image') {
    const previewSrc = resolvePreview(value, uploadCache);
    const pickLabel = previewSrc ? t('imageReplace') : t('imagePick');
    return (
      <div className="my-3 space-y-1.5">
        <Label>
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </Label>
        <div className="flex items-center gap-3">
          {previewSrc ? (
            <img
              className="size-16 shrink-0 rounded-md border border-border bg-secondary object-cover"
              src={previewSrc}
              alt=""
            />
          ) : (
            <div
              className="size-16 shrink-0 rounded-md border border-dashed border-border bg-secondary"
              aria-hidden="true"
            />
          )}
          <label
            className={cn(
              buttonVariants({ variant: 'ghost' }),
              'relative cursor-pointer overflow-hidden',
            )}
          >
            {uploading ? t('imageUploading') : pickLabel}
            <input
              ref={inputRef as React.RefObject<HTMLInputElement>}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              type="file"
              // CMS-F24: без image/svg+xml — загрузка SVG запрещена осознанно
              // (исполняемый XML, санитайзера нет), и предлагать
              // клиенту заведомо отказной формат незачем. Это
              // подсказка диалогу, а не защита: отказ на сервере остаётся.
              accept="image/png,image/jpeg,image/webp"
              disabled={uploading}
              onChange={handleFileSelect}
              {...focusProps}
            />
          </label>
        </div>
        {uploadError && <p className="text-xs text-status-error">{uploadError}</p>}
        {error && <p className="text-xs text-status-error">{error}</p>}
      </div>
    );
  }

  // `ref:categories` (catalog wave): a category-id field — `categoryOptions`
  // is the flattened tree (top level + one level of children), built by
  // whoever owns the collection this field lives in: Editor.tsx computes it
  // from the `categories` collection's OWN live values for `categorySchema.
  // parent` (categories are an ordinary `kind: 'array'` collection edited
  // right there on the Editor screen), and CatalogLayout (Task 10) builds the
  // same shape for `productSchema.category`. Must run before the generic
  // `def.enum` branch below (a ref:categories field has no `enum` of its
  // own, so order between the two doesn't actually matter today, but this
  // keeps the two format-driven `<select>` branches next to each other) and
  // well before the default-string fallback at the bottom.
  if (def.format === 'ref:categories') {
    return (
      <div className="my-3 space-y-1.5">
        <Label htmlFor={controlId}>
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </Label>
        <select
          id={controlId}
          ref={inputRef as React.RefObject<HTMLSelectElement>}
          className={cn(
            fieldControlClassName,
            error && 'border-status-error focus-visible:ring-status-error',
          )}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => handleChange(e.target.value)}
          {...focusProps}
        >
          {/* An empty `value` needs SOME `<option value="">` to match, or the
              browser silently falls back to showing whichever option is
              first in DOM order as "selected" while the real state stays ''
              — a value/display mismatch. Required fields get a disabled
              placeholder (forces an explicit pick, can't be re-selected once
              the client moves off it); optional fields get a real, always
              re-selectable "not chosen" option. */}
          {required ? (
            <option value="" disabled>
              {t('selectPlaceholder')}
            </option>
          ) : (
            <option value="">{t('selectEmptyOption')}</option>
          )}
          {(categoryOptions ?? []).map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.depth === 1 ? `— ${opt.name}` : opt.name}
            </option>
          ))}
        </select>
        {error && <p className="text-xs text-status-error">{error}</p>}
      </div>
    );
  }

  // `format: 'date'` (blog wave, Task 8): astro-starter's `z.iso.date()`
  // stamps this on `entries` collections' date fields (`date`/`updated`).
  // Must run before the generic `def.enum`/string fallback below (a date
  // field has no `enum` of its own, so ordering doesn't matter for
  // correctness today, but this keeps the format-driven branches together).
  if (def.type === 'string' && def.format === 'date') {
    return (
      <div className="my-3 space-y-1.5">
        <Label htmlFor={controlId}>
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </Label>
        <Input
          id={controlId}
          ref={inputRef as React.RefObject<HTMLInputElement>}
          type="date"
          className={cn(
            fieldControlClassName,
            error && 'border-status-error focus-visible:ring-status-error',
          )}
          value={typeof value === 'string' ? value : ''}
          // Пустая дата → undefined, не '': сервер валидирует '' по pattern и
          // валит ПУБЛИКАЦИЮ (черновик прощает бланк — isBlankValue), см.
          // content-service.test.ts «отсутствующая optional-дата…».
          onChange={(e) => handleChange(e.target.value === '' ? undefined : e.target.value)}
          {...focusProps}
        />
        {error && <p className="text-xs text-status-error">{error}</p>}
      </div>
    );
  }

  // Must run before the default-string fallback at the bottom (that's the
  // only ordering constraint — nothing else in this function checks `enum`).
  if (def.enum) {
    const options = def.enum;
    return (
      <div className="my-3 space-y-1.5">
        <Label htmlFor={controlId}>
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </Label>
        <select
          id={controlId}
          ref={inputRef as React.RefObject<HTMLSelectElement>}
          className={cn(
            fieldControlClassName,
            error && 'border-status-error focus-visible:ring-status-error',
          )}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => handleChange(e.target.value)}
          {...focusProps}
        >
          {/* Same value/display-mismatch fix as the ref:categories branch
              above — see its comment. */}
          {required ? (
            <option value="" disabled>
              {t('selectPlaceholder')}
            </option>
          ) : (
            <option value="">{t('selectEmptyOption')}</option>
          )}
          {options.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
        {error && <p className="text-xs text-status-error">{error}</p>}
      </div>
    );
  }

  if (def.type === 'number' || def.type === 'integer') {
    return (
      <div className="my-3 space-y-1.5">
        <Label htmlFor={controlId}>
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </Label>
        <Input
          id={controlId}
          ref={inputRef as React.RefObject<HTMLInputElement>}
          className={cn(error && 'border-status-error focus-visible:ring-status-error')}
          type="number"
          value={typeof value === 'number' ? value : ''}
          onChange={(e) => handleChange(e.target.value === '' ? 0 : Number(e.target.value))}
          {...focusProps}
        />
        {error && <p className="text-xs text-status-error">{error}</p>}
      </div>
    );
  }

  // Array of images (catalog wave, e.g. a product's `gallery`): one
  // single-image picker per element (same upload flow as the `format:
  // 'image'` branch above, just addressed by index instead of by field),
  // plus add/remove. Must run before the array-of-strings branch right
  // below — both match `def.type === 'array'`, and `def.items?.format ===
  // 'image'` is the more specific check, so it has to be tried first or the
  // array-of-strings branch would swallow it (its own check, `def.items?.type
  // === 'string'`, is also true for an image array: items are still
  // JSON-Schema `type: 'string'`, just with an extra `format`).
  if (def.type === 'array' && def.items?.format === 'image') {
    const images = Array.isArray(value) ? (value as string[]) : [];

    function replaceImageAt(index: number, tempPath: string) {
      const next = images.slice();
      next[index] = tempPath;
      handleChange(next);
    }

    // Same upload + stale-blob-revoke flow as the single-image branch's
    // `handleFileSelect`, just addressed by array index instead of
    // replacing the field's only value. Also clears this ONE item's own
    // server-side error (instancePath `${path}/${index}`, Ajv's own
    // convention for "item N of this array") — `replaceImageAt` →
    // `handleChange` already clears the whole array field's error via
    // `onClearError?.(path)`, but that's a different, coarser key than the
    // per-item one the error badge below actually looks up, so it needs
    // clearing explicitly here too.
    async function handleArrayFileSelect(index: number, e: React.ChangeEvent<HTMLInputElement>) {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      setUploadingIndex(index);
      setUploadError(null);
      try {
        const { tempPath } = await uploadImage(file);
        const url = URL.createObjectURL(file);
        const oldValue = images[index] ?? '';
        if (oldValue.startsWith('fd-upload://')) {
          const stale = uploadCache?.get(oldValue);
          if (stale) URL.revokeObjectURL(stale.url);
          uploadCache?.delete(oldValue);
        }
        uploadCache?.set(tempPath, { file, url });
        replaceImageAt(index, tempPath);
        onClearError?.(`${path}/${index}`);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : String(err));
      } finally {
        setUploadingIndex(null);
      }
    }

    function addImage() {
      handleChange([...images, '']);
    }

    // Same revoke-before-it's-gone methodology as Editor's `removeItem` (see
    // its doc comment) — just for a single array element's cached blob
    // instead of walking a whole item's subtree, since each element here is
    // already a plain string, not a nested object.
    function removeImage(index: number) {
      const removed = images[index];
      if (typeof removed === 'string' && removed.startsWith('fd-upload://')) {
        const cached = uploadCache?.get(removed);
        if (cached) URL.revokeObjectURL(cached.url);
        uploadCache?.delete(removed);
      }
      // Removing an element shifts every later index, so a stale per-item
      // error (keyed `${path}/<index>`, see the `itemError` lookup below)
      // would otherwise "migrate" onto the wrong, now-shifted element —
      // same false-positive/false-negative problem Editor's `removeItem`
      // solves for a whole collection's `fieldErrors` by dropping them all
      // rather than trying to remap indices (see its doc comment). Same
      // fix, scoped to this one array field: drop every `fieldErrors` entry
      // under this field's path (the per-item ones AND the field's own
      // whole-array key, which `handleChange` below would otherwise be the
      // only thing clearing) — the next save/publish re-validates against
      // the current shape and re-populates whatever's still actually wrong.
      if (fieldErrors) {
        for (const key of Object.keys(fieldErrors)) {
          if (key === path || key.startsWith(`${path}/`)) onClearError?.(key);
        }
      }
      handleChange(images.filter((_, i) => i !== index));
    }

    return (
      <div
        className="my-3 space-y-1.5"
        ref={inputRef as React.RefObject<HTMLDivElement>}
        // Not natively focusable (a plain `<div>`, unlike every other
        // branch's `<input>`/`<textarea>`/`<select>`) — without a tabIndex,
        // the click-from-site focus effect's `el.focus()` above is a no-op
        // and this field silently never scrolls/flashes into view.
        tabIndex={-1}
        {...focusProps}
      >
        <Label>
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </Label>
        <div className="flex flex-col gap-2">
          {images.map((img, i) => {
            const previewSrc = resolvePreview(img, uploadCache);
            const pickLabel = previewSrc ? t('imageReplace') : t('imagePick');
            // Ajv's own instancePath convention for an array item: the
            // field's own path plus `/<index>` (e.g. "/0/gallery/2"),
            // matching `fieldErrors`' keys exactly the same way `error`
            // (the whole-field lookup above) matches `path`.
            const itemError = fieldErrors?.[`${path}/${i}`];
            return (
              <div key={i}>
                <div className="flex flex-wrap items-center gap-3">
                  {previewSrc ? (
                    <img
                      className="size-16 shrink-0 rounded-md border border-border bg-secondary object-cover"
                      src={previewSrc}
                      alt=""
                    />
                  ) : (
                    <div
                      className="size-16 shrink-0 rounded-md border border-dashed border-border bg-secondary"
                      aria-hidden="true"
                    />
                  )}
                  <label
                    className={cn(
                      buttonVariants({ variant: 'ghost' }),
                      'relative cursor-pointer overflow-hidden',
                    )}
                  >
                    {uploadingIndex === i ? t('imageUploading') : pickLabel}
                    <input
                      className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                      type="file"
                      // CMS-F24: без image/svg+xml — загрузка SVG запрещена осознанно
                      // (исполняемый XML, санитайзера нет), и предлагать
                      // клиенту заведомо отказной формат незачем. Это
                      // подсказка диалогу, а не защита: отказ на сервере остаётся.
                      accept="image/png,image/jpeg,image/webp"
                      disabled={uploadingIndex !== null}
                      onChange={(e) => handleArrayFileSelect(i, e)}
                    />
                  </label>
                  {/* `text-destructive-text`, а не `text-status-error`:
                      единственное место портала, где красный означает
                      ДЕЙСТВИЕ («убрать картинку»), а не сломавшееся
                      СОСТОЯНИЕ. Остальные красные строки портала — сообщения
                      об ошибках, и они на `--status-error` (правило выбора —
                      комментарии в packages/ui/src/styles/tokens.css). */}
                  <button
                    type="button"
                    className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-card text-destructive-text hover:bg-secondary"
                    title={t('imageArrayRemove')}
                    aria-label={t('imageArrayRemove')}
                    onClick={() => removeImage(i)}
                  >
                    <X className="size-4" />
                  </button>
                </div>
                {itemError && <p className="mt-1 text-xs text-status-error">{itemError}</p>}
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className={cn(buttonVariants({ variant: 'ghost' }))}
          onClick={addImage}
        >
          {t('imageArrayAdd')}
        </button>
        {uploadError && <p className="text-xs text-status-error">{uploadError}</p>}
        {error && <p className="text-xs text-status-error">{error}</p>}
      </div>
    );
  }

  if (def.type === 'array' && def.items?.type === 'string') {
    const lines = itemsToLines(value);
    // CMS-F10: лимиты видны ДО попытки сохранить, а лишний перевод строки не
    // превращается в пустой пункт на живом сайте (см. lib/string-list.ts).
    const hint = itemsHint(Array.isArray(value) ? value.length : 0, def.minItems, def.maxItems);
    return (
      <div className="my-3 space-y-1.5">
        <Label htmlFor={controlId}>
          {/* CMS-F22: не дописываем «(по строке на пункт)» поверх подписи,
              которая уже это сказала — иначе «Особенности (по строке) (по
              строке на пункт)». */}
          {withPerLineSuffix(label, t('perLineSuffix'))}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
          {missBadge}
        </Label>
        <textarea
          id={controlId}
          ref={inputRef as React.RefObject<HTMLTextAreaElement>}
          className={cn(
            fieldTextareaClassName,
            error && 'border-status-error focus-visible:ring-status-error',
          )}
          rows={4}
          value={lines}
          onChange={(e) => handleChange(linesToItems(e.target.value))}
          {...focusProps}
        />
        {hint && !error && <p className="text-xs text-muted-foreground">{hint}</p>}
        {error && <p className="text-xs text-status-error">{error}</p>}
      </div>
    );
  }

  if (def.type === 'object' && def.properties) {
    const obj = (value ?? {}) as Record<string, unknown>;
    const savedObj = (savedValue ?? {}) as Record<string, unknown>;
    const subActive =
      activeField && activeField.startsWith(`${name}.`) ? activeField.slice(name.length + 1) : null;
    // CMS-F11: вложенный объект — отдельный блок, а не «ещё немного полей»:
    // тонированная поверхность + заметная рамка. Заголовок сидит на фоне
    // формы, чтобы рамка не резала его пополам.
    return (
      <fieldset className="my-3 rounded-lg border border-border-hover bg-secondary/40 px-3 pb-2.5 pt-1">
        <legend className="rounded bg-card px-1.5 text-xs font-semibold text-foreground">
          {label}
          {requiredMark}
          {noLabelBadge}
          {dirtyDot}
        </legend>
        {Object.entries(def.properties).map(([key, sub]) => (
          <FieldInput
            key={key}
            name={key}
            def={sub}
            value={obj[key]}
            savedValue={savedObj[key]}
            onChange={onChange}
            dotPath={`${fieldDotPath}.${key}`}
            activeField={subActive}
            focusNonce={focusNonce}
            onFocusField={onFocusField ? (fp) => onFocusField(`${name}.${fp}`) : undefined}
            parentPath={path}
            required={(def.required ?? []).includes(key)}
            fieldErrors={fieldErrors}
            onClearError={onClearError}
            missPaths={missPaths}
            uploadCache={uploadCache}
            categoryOptions={categoryOptions}
            isNewItem={isNewItem}
            takenIds={takenIds}
            onIdProblemChange={onIdProblemChange}
          />
        ))}
      </fieldset>
    );
  }

  // default: string
  return (
    <div className="my-3 space-y-1.5">
      <Label htmlFor={controlId}>
        {label}
        {requiredMark}
        {noLabelBadge}
        {dirtyDot}
        {missBadge}
      </Label>
      <textarea
        id={controlId}
        ref={inputRef as React.RefObject<HTMLTextAreaElement>}
        className={cn(
          fieldTextareaClassName,
          error && 'border-status-error focus-visible:ring-status-error',
        )}
        rows={2}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => handleChange(e.target.value)}
        {...focusProps}
      />
      {error && <p className="text-xs text-status-error">{error}</p>}
    </div>
  );
}

/**
 * ID for a brand-new item: `${collection}-N` where N is one past the highest
 * existing `${collection}-<number>` id, so ids stay stable and predictable
 * (`reviews-1`, `reviews-2`, …) instead of asking the client to invent one.
 * Falls back to a short random suffix if nothing already follows that
 * pattern (a non-empty collection whose ids were set by hand) — still
 * guaranteed non-empty and, in practice, collision-free.
 */
export function nextId(collection: string, existing: string[]): string {
  const prefix = `${collection}-`;
  const nums = existing
    .filter((id) => id.startsWith(prefix))
    .map((id) => Number(id.slice(prefix.length)))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (nums.length || existing.length === 0) {
    return `${collection}-${(nums.length ? Math.max(...nums) : 0) + 1}`;
  }
  return `${collection}-${Math.random().toString(36).slice(2, 8)}`;
}

/** An empty item skeleton for "add item": every schema field gets a type-appropriate zero value. */
export function blankItem(itemSchema: JsonSchemaDef, id: string): Record<string, unknown> {
  const item: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(itemSchema.properties ?? {})) {
    // Task 8 (blog): a `format: 'date'` string field gets NO key at all here,
    // not `''`. `''` would be a genuine value (CatalogLayout's `openCreate`
    // calls `blankItem` for a brand-new entry, and the client may never touch
    // an optional date), and the date branch below (`if (def.type ===
    // 'string' && def.format === 'date')`) only converts an EDIT back to
    // `''` into `undefined` — it never runs for a field the client didn't
    // touch. Left as `''`, that untouched optional date would still reach
    // `writeEntry`/`validateCollectionValue` on publish and fail the same
    // pattern check `''` always fails (content-service.test.ts
    // «отсутствующая optional-дата…»). Omitting the key here instead keeps
    // it consistent with every other "not filled in" convention in this
    // flow: the server's own `dropBlankFieldsForDraft` (entries-service.ts)
    // treats absent and blank as equivalent for a draft, and `setByDotPath`
    // (CatalogLayout.tsx) deletes the key when a later edit sets `undefined`
    // — so a fresh item and an edited-then-cleared item end up in the exact
    // same "key absent" shape. It also keeps the dirty-dot comparison
    // correct: `JSON.stringify(undefined) === JSON.stringify(undefined)` for
    // an untouched field (both `value` and `savedValue` come back `undefined`
    // for a missing key), whereas `''` vs the initial `{}` `savedFormFrontmatter`
    // would show a false "changed" dot on a field nobody touched.
    if (def.type === 'string' && def.format === 'date') continue;
    if (key === 'id') item['id'] = id;
    else if (def.type === 'boolean') item[key] = false;
    else if (def.type === 'number' || def.type === 'integer') item[key] = 0;
    else if (def.type === 'array') item[key] = [];
    else if (def.type === 'object') item[key] = blankItem(def, '');
    else item[key] = '';
  }
  return item;
}
