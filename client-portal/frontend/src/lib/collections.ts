/**
 * Which `SchemaDoc.collections[name].kind` values Editor.tsx's sidebar
 * renders as an ordinary form entry.
 *
 * `'array'`/`'singleton'` are the two kinds Editor's form renderer actually
 * knows how to draw (see the `contract.kind === 'array'` branch vs. the
 * singleton fallback in Editor.tsx). `entries` collections (catalog wave) are
 * a different beast entirely — one Markdown file per item, addressed by slug
 * — and get their own screen, `CatalogLayout`, reached from App.tsx's header
 * instead of this sidebar. They never appear in `schema.collections` (that's
 * `schema.entries`'s job), but a bare predicate here — rather than inlining
 * `kind === 'array' || kind === 'singleton'` at the sidebar call site — means
 * any FUTURE `kind` the server starts emitting before the client knows how to
 * render it (a schema evolution the client hasn't shipped support for yet)
 * silently falls out of the sidebar instead of rendering broken, undefined-shaped
 * form fields.
 */
export function isFormCollection(kind: string): boolean {
  return kind === 'array' || kind === 'singleton';
}
