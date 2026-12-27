/**
 * Portal side of the fd-edit postMessage protocol. The site-side half lives
 * in astro-starter's public/fd-edit.js — keep the message shapes in sync
 * with it.
 *
 * ── Protocol ────────────────────────────────────────────────────────────────
 *
 *   site → portal  {source:'fd-edit', type, …}
 *     'ready'                     handshake; repeated (announce-loop) until we
 *                                 answer 'init'. Sent again on every page load.
 *     'select'  {path}            a [data-cms] element was clicked
 *     'edit'    {path, value}     (reserved) in-page edit
 *     'url'     {href, keys}       current page path, plus `keys` — the
 *                                 "collection:itemId:field" key of every
 *                                 [data-cms] element present on this page.
 *                                 Editor accumulates key→page from these so a
 *                                 form-panel focus for a field that lives on
 *                                 ANOTHER page can navigate there first.
 *     'pages'   {paths}           same-origin nav link pathnames (for the
 *                                 portal's page picker) — sent alongside
 *                                 'url' on every load
 *     'apply-miss' {path}         an 'apply' we sent named a path with no
 *                                 matching [data-cms] element on the current
 *                                 page — Editor records it in `missPaths` so
 *                                 the form shows a "visible after publish"
 *                                 badge instead of a silently-stale field.
 *
 *   portal → site  {source:'fd-portal', type, …}
 *     'init'    {values}          seed / re-seed all editable text
 *     'apply'   {path, value}     live-patch one field. Textual by default
 *                                 (textContent); if the element carries
 *                                 `data-fd-attr="src"|"href"|…` the named
 *                                 attribute is set instead — through
 *                                 `data-fd-attr-template="tel:{value}"` when
 *                                 present. Answered with 'apply-miss' if no
 *                                 element matches the path.
 *     'focus'   {path}            scroll to + highlight an element
 *     'mode'    {editing:boolean} edit (overlay on) vs preview (off); sent
 *                                 right after every 'init'.
 */

export interface FieldPath {
  collection: string;
  /** null for singleton collections */
  itemId: string | null;
  /** dot-path inside the item, e.g. "title" or "cta.label" */
  field: string;
}

export interface OverlayMessage {
  source: 'fd-edit';
  type: 'ready' | 'select' | 'edit' | 'url' | 'pages' | 'apply-miss';
  path?: FieldPath;
  value?: unknown;
  /** present on 'url' messages: the iframe's current location.pathname */
  href?: string;
  /** present on 'url' messages: "collection:itemId:field" keys of every
   *  [data-cms] element on the current page (for cross-page field focus) */
  keys?: string[];
  /** present on 'pages' messages: same-origin nav link pathnames */
  paths?: string[];
}

export function isOverlayMessage(data: unknown): data is OverlayMessage {
  return (
    typeof data === 'object' && data !== null && (data as { source?: string }).source === 'fd-edit'
  );
}

export function postInit(
  iframe: HTMLIFrameElement,
  targetOrigin: string,
  values: Record<string, unknown>,
): void {
  iframe.contentWindow?.postMessage({ source: 'fd-portal', type: 'init', values }, targetOrigin);
}

/**
 * Toggle the site overlay between edit (highlights + click-to-select on) and
 * preview (overlay off, the site behaves like a normal visitor's). Adapted
 * from TinaCMS's quickEditEnabled gating. Sent right after every 'init' so a
 * freshly-loaded / soft-navigated page adopts the current mode immediately.
 */
export function postMode(iframe: HTMLIFrameElement, targetOrigin: string, editing: boolean): void {
  iframe.contentWindow?.postMessage({ source: 'fd-portal', type: 'mode', editing }, targetOrigin);
}

export function postApply(
  iframe: HTMLIFrameElement,
  targetOrigin: string,
  path: FieldPath,
  value: unknown,
): void {
  // The overlay patches textContent — only primitives make sense in the DOM.
  if (typeof value !== 'string' && typeof value !== 'number') return;
  iframe.contentWindow?.postMessage(
    { source: 'fd-portal', type: 'apply', path, value },
    targetOrigin,
  );
}

/**
 * Ask the page to scroll to a field's element and highlight it — sent when
 * the client focuses that field in the form panel. The cross-origin
 * equivalent of TinaCMS's ActiveFieldIndicator (there the admin reaches into
 * the iframe DOM directly; we can't, so the site does it on its own side).
 */
export function postFocus(iframe: HTMLIFrameElement, targetOrigin: string, path: FieldPath): void {
  iframe.contentWindow?.postMessage({ source: 'fd-portal', type: 'focus', path }, targetOrigin);
}

/** Immutable deep-set by dot path ("cta.label") on a plain object. */
export function setDeep<T>(obj: T, path: string, value: unknown): T {
  const [head, ...rest] = path.split('.');
  if (!head) return obj;
  const clone: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
  clone[head] = rest.length
    ? setDeep((clone[head] ?? {}) as Record<string, unknown>, rest.join('.'), value)
    : value;
  return clone as T;
}

/** Apply one field edit to a collection draft (array of items or singleton object). */
export function applyPathEdit(
  kind: 'array' | 'singleton',
  current: unknown,
  path: FieldPath,
  value: unknown,
): unknown {
  if (kind === 'singleton') {
    return setDeep((current ?? {}) as object, path.field, value);
  }
  if (!Array.isArray(current)) return current;
  return current.map((item) =>
    (item as { id?: string }).id === path.itemId
      ? setDeep(item as object, path.field, value)
      : item,
  );
}
