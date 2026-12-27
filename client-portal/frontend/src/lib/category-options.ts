/** One flattened entry for a `ref:categories` `<select>` — see
 * `buildCategoryOptions` and the `categoryOptions` prop in SchemaForm. */
export interface CategoryOption {
  id: string;
  name: string;
  depth: 0 | 1;
}

/** Options for `buildCategoryOptions` — see the function doc for what each
 *  mode is FOR (which schema field it feeds) and why. */
export interface BuildCategoryOptionsOpts {
  /**
   * `'leaf'` — for `productSchema.category`: drop every category that has
   * children, so a build never has to decide what "this product is filed
   * under a category that ALSO has sub-categories" means (the live site has
   * no page for that). `'parent'` — for `categorySchema.parent`: only root
   * categories (astro-starter's `assertCategoryDepth` caps the tree at two
   * levels, so a child can never itself be a valid parent), further
   * narrowed by `excludeId`. Omitted — the full, unfiltered two-level tree
   * (e.g. `filterAndGroupEntries` — lib/filter-entries.ts, fed by
   * CatalogLayout — which needs every category's name and order for
   * grouping regardless of whether it's currently pickable).
   */
  mode?: 'leaf' | 'parent';
  /** `'parent'` mode only: the id of the category currently being edited —
   *  excluded from its own parent choices (a category cannot be its own
   *  ancestor). Ignored in every other mode. */
  excludeId?: string;
}

/**
 * Flatten the `categories` collection's raw value (an array of
 * `{ id, name, parent?, ... }` objects — see astro-starter's
 * `categorySchema`) into the `id`/`name`/`depth` list `ref:categories`
 * `<select>`s render. Top-level categories (no `parent`) come first, each
 * immediately followed by its own children (`depth: 1`) — good enough to
 * render a two-level indented list; unlike the live site's category nav,
 * this does NOT sort by `priority`/name, since a `<select>` just needs a
 * stable, readable order, not the exact on-site ranking.
 *
 * A category whose `parent` doesn't match any top-level category's `id`
 * (e.g. the parent was since deleted, or the data is mid-edit and
 * momentarily inconsistent) is still included — appended at the end,
 * `depth: 0` — rather than silently dropped, so an existing product's
 * category reference never vanishes from the list out from under it.
 *
 * `opts.mode` narrows the result for the TWO fields that must never offer a
 * choice the build can't actually render (see `BuildCategoryOptionsOpts`
 * above — this is the final-review fix for a portal that let a client pick
 * a category/parent combination that built fine in the portal and then
 * failed astro's own build). Every caller MUST pass the mode matching the
 * field it's building options for; the unfiltered default only ever suits a
 * caller that needs the whole tree, not a picker.
 *
 * Tolerates anything that isn't an array (`undefined` before the
 * collection loads, or a site with no `categories` collection at all) by
 * returning `[]` — callers don't need to guard first.
 *
 * This is pure, React-free logic deliberately kept OUT of SchemaForm.tsx so
 * its unit test (`__tests__/category-options.test.ts`) can import it without
 * pulling the JSX component — and thus `react` — into a vitest run that has
 * no frontend deps installed (the CI "Unit tests" step runs before the
 * frontend's own `npm ci`). SchemaForm re-exports these for its consumers.
 */
export function buildCategoryOptions(
  categoriesValue: unknown,
  opts: BuildCategoryOptionsOpts = {},
): CategoryOption[] {
  if (!Array.isArray(categoriesValue)) return [];
  const cats = (categoriesValue as Array<Record<string, unknown>>).filter(
    (c): c is { id: string; name: string; parent?: string } =>
      typeof c?.id === 'string' && typeof c?.name === 'string',
  );

  if (opts.mode === 'parent') {
    return cats
      .filter((c) => !c.parent && c.id !== opts.excludeId)
      .map((c) => ({ id: c.id, name: c.name, depth: 0 as const }));
  }

  const roots = cats.filter((c) => !c.parent);
  const rootIds = new Set(roots.map((r) => r.id));
  const options: CategoryOption[] = [];
  for (const root of roots) {
    options.push({ id: root.id, name: root.name, depth: 0 });
    for (const child of cats) {
      if (child.parent === root.id) options.push({ id: child.id, name: child.name, depth: 1 });
    }
  }
  for (const c of cats) {
    if (c.parent && !rootIds.has(c.parent)) options.push({ id: c.id, name: c.name, depth: 0 });
  }

  if (opts.mode !== 'leaf') return options;

  // `'leaf'`: drop any option whose id is referenced as SOMEONE's `parent`
  // — filtering the already-built tree (rather than recomputing) so the
  // remaining leaves keep the exact same root→children order/depth the
  // unfiltered tree has.
  const parentIds = new Set(cats.filter((c) => c.parent).map((c) => c.parent as string));
  return options.filter((o) => !parentIds.has(o.id));
}
