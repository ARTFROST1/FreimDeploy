import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';
import { badgeVariants, Button, cn } from '@fd/uikit';
import {
  fetchMe,
  fetchSchema,
  fetchAllCollections,
  saveCollection,
  publishCollection,
  fetchDeployStatus,
  fetchSitePages,
  type MeInfo,
  type SchemaDoc,
  type ApiError,
} from './api';
import {
  isOverlayMessage,
  postInit,
  postApply,
  postFocus,
  postMode,
  applyPathEdit,
  type FieldPath,
} from './overlay-bridge';
import {
  FieldInput,
  blankItem,
  buildCategoryOptions,
  nextId,
  type UploadCache,
} from './SchemaForm';
import { Toolbar, type EditMode } from './Toolbar';
import { useHistory } from './use-history';
import { isFormCollection } from './lib/collections';
import { firstCollectionWithCategories } from './lib/collection-caps';
import { isCategoryId, matchEntryPath } from './lib/entry-url';
import { formatRoute } from './lib/route';
import { isPageChange } from './lib/iframe-navigation';
import { expandKey, setExpanded } from './lib/expanded-items';
import { pruneCleanCollections } from './lib/dirty-set';
import { itemKey, newItemKey } from './lib/item-key';
import type { StatusKind } from './ProductForm';
import { POLL_DELAYS_MS } from './lib/poll-backoff';
import { t, ru } from './i18n';

/**
 * `onDirtyChange` — H2 (deep-hunt), с A2 (каталог-UX) питает ЕДИНЫЙ
 * dirty-guard: App заводит репорт в `dirtyRef` роутера (use-route.ts), и
 * тот один отвечает и за confirm при hash-навигации прочь от Editor, и за
 * `beforeunload` при закрытии вкладки — собственного beforeunload у Editor
 * больше нет (drift-guard: __tests__/route-wiring.test.ts). Called
 * with `dirty.size > 0` whenever `dirty` changes (see the effect below);
 * optional so a test/caller that doesn't care about this can omit it.
 */
export function Editor({ onDirtyChange }: { onDirtyChange?: (hasUnsaved: boolean) => void } = {}) {
  const [me, setMe] = useState<MeInfo | null>(null);
  const [schema, setSchema] = useState<SchemaDoc | null>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  // Snapshot of the last known-saved server state, keyed by collection —
  // whatever was loaded at mount, then replaced per-collection after every
  // successful save (and, defensively, after publish too, though publish
  // never changes content on its own). `values` and `savedValues` only ever
  // diverge on collections currently being edited; SchemaForm/FieldInput
  // diff a field's `value` against the matching slice of `savedValues` to
  // decide whether to show its per-field dirty dot. Reusing the loaded/saved
  // object references (rather than deep-cloning) is safe because every edit
  // path (`setDeep`/`applyPathEdit`) replaces objects immutably instead of
  // mutating them in place.
  const [savedValues, setSavedValues] = useState<Record<string, unknown>>({});
  // Two-stage change tracking (real-CMS semantics the client expects):
  // `dirty` — edited in this session, not yet saved (enables «Сохранить»);
  // `pending` — saved drafts awaiting publish (enables «Опубликовать» once
  // nothing is dirty). Loading a server-side draft starts in `pending`.
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<Set<string>>(new Set());
  // Server-side validation errors from the last failed save/publish, keyed
  // first by collection name (fieldErrors' instancePath keys, e.g. "/0/rating",
  // are only unique *within* one collection's schema) then by instancePath.
  const [fieldErrors, setFieldErrors] = useState<Record<string, Record<string, string>>>({});
  // `field` + `nonce` carry the focus intent from a click on the live site:
  // the matching form input focuses itself (TinaCMS focusIntent pattern);
  // the nonce re-arms it when the same element is clicked again.
  const [selected, setSelected] = useState<{
    collection: string;
    itemId: string | null;
    field?: string | null;
    nonce?: number;
  } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // Whether `status` currently represents "Исправьте поля: N" for a
  // save/publish validation failure. When true, the displayed status is
  // NOT `status` verbatim — it's derived live from `fieldErrors[selectedCollection]`
  // (see `displayedStatus` below) so the count stays correct as the client
  // fixes fields (or as add/remove invalidates stale instancePaths and wipes
  // the collection's errors). Any other `setStatus` call must flip this back
  // to false so it doesn't keep overriding an unrelated message.
  const [statusIsValidationSummary, setStatusIsValidationSummary] = useState(false);
  // CMS-F18: что именно сейчас происходит — чтобы это было видно В КНОПКЕ, а не
  // только неприметной строкой над ней; и чем закончилось — успех/ошибка
  // раскрашивают статус так же, как это давно делает вкладка «Категории».
  const [busy, setBusy] = useState<null | 'saving' | 'publishing'>(null);
  const [statusKind, setStatusKind] = useState<StatusKind | null>(null);
  // Toolbar state: `mode` drives the overlay (edit vs preview) via postMode;
  // `currentPath` mirrors the iframe's URL from 'url' messages so the client
  // always sees which page they're on. `pages` is the running union of every
  // same-origin path the overlay has reported via 'pages' — it only grows as
  // the client navigates (a page's nav rarely links back to itself, so this
  // fills in over a session rather than arriving complete on the first load).
  const [mode, setMode] = useState<EditMode>('edit');
  const [currentPath, setCurrentPath] = useState('/');
  // Обработчик сообщений моста живёт в эффекте с узким списком зависимостей,
  // поэтому `currentPath` в его замыкании был бы устаревшим — читаем через
  // ref (тот же приём, что у `valuesRef`/`modeRef` ниже).
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  // CMS-F17: какие карточки массива раскрыты — СВОЁ состояние, а не производная
  // от `selected`. Пока раскрытость вычислялась из выбранного элемента,
  // открытым мог быть только один блок, а сохранение схлопывало раскрытое.
  const [expandedItems, setExpandedItems] = useState<ReadonlySet<string>>(() => new Set());
  // Клик по элементу на живом сайте по-прежнему раскрывает карточку записи —
  // но теперь подсветка не УПРАВЛЯЕТ раскрытостью, а только добавляет её:
  // раскрытое остаётся раскрытым, пока клиент сам не свернёт.
  useEffect(() => {
    if (!selected?.itemId) return;
    const key = expandKey(selected.collection, selected.itemId);
    setExpandedItems((prev) => setExpanded(prev, key, true));
  }, [selected]);
  const [pages, setPages] = useState<string[]>([]);
  // Fields the site reported as 'apply-miss' — a live 'apply' named a path
  // with no matching [data-cms] element on the CURRENT page (wrong page, or
  // the value just isn't reflected in the DOM). Keyed by
  // "collection:itemId:field" (field is the dot-path, matching FieldPath) so
  // entries for different collections/items/pages never collide. A fresh
  // page or mode means a fresh hit map — nothing carries over (see the
  // 'url' and changeMode handling below) — since which fields exist in the
  // DOM can differ entirely from one page to the next.
  const [missPaths, setMissPaths] = useState<Set<string>>(new Set());
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  // Session-lifetime cache of picked-but-unpublished image files, keyed by
  // the `fd-upload://` tempPath their upload returned — see SchemaForm's
  // `UploadCache` doc. A plain ref (not state): populating it never needs to
  // trigger a re-render on its own, `onFormEdit` below reads it from an
  // async FileReader callback, and its identity must stay stable across
  // renders so SchemaForm doesn't see a "new" Map every time.
  const uploadCacheRef = useRef<UploadCache>(new Map());
  // The message handler is wired once (stable deps) but must read the latest
  // mode when a fresh 'ready' arrives, so mirror it in a ref.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Cross-page field focus. Each 'url' message carries the "collection:itemId:field"
  // keys of every [data-cms] element on the page that just loaded:
  //  - `currentInventory` — keys present on the page shown right now.
  //  - `keyToPage` — accumulated across visited pages: which page each key was
  //    last seen on. Lets a form-panel focus for a field that isn't on the
  //    current page navigate the iframe to the page that does have it.
  //  - `pendingFocus` — a focus deferred until that navigation's page loads;
  //    flushed by the 'url' handler once the target page's inventory arrives.
  const currentInventoryRef = useRef<Set<string>>(new Set());
  const keyToPageRef = useRef<Map<string, string>>(new Map());
  const pendingFocusRef = useRef<FieldPath | null>(null);
  // Server-derived field→pages map (GET /api/me/pages): the RELIABLE source
  // for which page a field lives on, independent of the in-iframe overlay's
  // postMessage reports. `onFieldFocus` consults this to decide whether to
  // navigate before focusing. The postMessage `currentInventoryRef` above is
  // kept as a same-page fast-path but no longer the source of truth.
  const fieldPagesRef = useRef<Record<string, string[]>>({});
  const siteOrigin = me ? safeOrigin(me.siteUrl) : null;

  // Computed here (rather than after the loading guard below) because it
  // feeds useHistory, which — like every hook — must run on every render
  // regardless of whether `schema` has loaded yet. Falls back to '' before
  // the schema arrives; `values['']` is simply undefined, which is fine —
  // nothing renders off `selectedCollection` until the loading guard passes.
  const selectedCollection: string =
    schema && selected?.collection && schema.collections[selected.collection]
      ? selected.collection
      : schema
        ? (Object.keys(schema.collections)[0] ?? '')
        : '';

  useEffect(() => {
    (async () => {
      // CMS-F5: значения ВСЕХ коллекций — одним батч-запросом. Прежний
      // последовательный цикл fetchCollection(name) давал N запросов ×
      // (схема + файл) и 10+ секунд сплошного спиннера на сайте с ~19
      // коллекциями.
      const meInfo = await fetchMe();
      const [doc, all] = await Promise.all([fetchSchema(), fetchAllCollections()]);
      const loaded: Record<string, unknown> = {};
      const initialPending = new Set<string>();
      for (const name of Object.keys(doc.collections)) {
        const data = all[name];
        if (!data) continue;
        loaded[name] = data.value;
        if (data.hasDraft) initialPending.add(name);
      }
      setMe(meInfo);
      setSchema(doc);
      setValues(loaded);
      setSavedValues(loaded);
      setPending(initialPending);
    })().catch((err) => {
      setStatusIsValidationSummary(false);
      setStatus(err instanceof Error ? err.message : t('loadError'));
    });
  }, []);

  // Logout (and any other unmount of Editor without a full page reload)
  // leaves `uploadCacheRef`'s blob URLs pinned in the browser's memory
  // otherwise — `URL.revokeObjectURL` is the only way to release one, and
  // nothing else in this component's lifecycle calls it for every entry (see
  // `removeItem`/`onFormEdit` below, which only revoke the ONE entry a given
  // edit replaces). Runs once, on unmount only (empty deps + cleanup-only
  // body), and clears the Map afterward for good measure even though the ref
  // itself is about to be discarded along with the component instance.
  useEffect(() => {
    return () => {
      for (const entry of uploadCacheRef.current.values()) URL.revokeObjectURL(entry.url);
      uploadCacheRef.current.clear();
    };
  }, []);

  // Load the site's page list + field→page map from the server (sitemap +
  // per-page [data-cms] scan). Best-effort: on failure the picker just stays
  // at the current page and focus degrades to same-page. Runs once; the
  // server caches per-site so this is cheap on re-mount.
  useEffect(() => {
    fetchSitePages()
      .then((sp) => {
        fieldPagesRef.current = sp.fieldPages;
        if (sp.pages.length) setPages(sp.pages);
      })
      .catch(() => {
        /* no sitemap / unreachable — page picker stays minimal */
      });
  }, []);

  // `ref:categories` fields Editor itself renders a picker for — today only
  // `categorySchema.parent` (`productSchema.category` lives on the catalog form,
  // a different screen — see its own `buildCategoryOptions` call). The
  // `categories` collection is edited right here (an ordinary `kind:
  // 'array'` collection, "Категории каталога"), so options are built from
  // whatever's currently in `values['categories']` — live edits to a
  // category's name/parent show up in the select immediately, same as any
  // other field.
  //
  // Final review (B1): a category can only ever be its own item's `parent`
  // candidate list — mode `'parent'` (root categories only, per
  // astro-starter's two-level depth cap) EXCLUDING the item itself (a
  // category can't be its own parent). That exclusion is per-ITEM, not
  // per-collection, so this can't be one collection-wide `useMemo` the way
  // it used to be — `optionsForItem` is called fresh inside the array-item
  // map below, once per item, with that item's own id as `excludeId`.
  // `buildCategoryOptions` already tolerates a missing/non-array
  // `values['categories']` by returning `[]`.
  const categoriesRawValue = values['categories'];
  const optionsForItem = useCallback(
    (itemId: string | null) =>
      buildCategoryOptions(categoriesRawValue, {
        mode: 'parent',
        excludeId: itemId ?? undefined,
      }),
    [categoriesRawValue],
  );

  // M6 (deep-hunt): ids any currently-mounted NEW item's `id` field has
  // reported as pattern-invalid or taken (see SchemaForm's
  // `onIdProblemChange` doc comment) — keyed by the SAME string Editor uses
  // as that item's React `key` (`new-${idx}` while unsaved, see the array
  // branch below), so two different new items misbehaving at once don't
  // clobber each other's entry, and fixing ONE doesn't silently clear the
  // block for a DIFFERENT one still broken. Save/Publish stay disabled
  // while this is non-empty — the `takenIds` guard already keeps a bad id
  // out of `values` entirely, but nothing used to stop the client from
  // clicking Save/Publish anyway while the input still showed something
  // that would NOT be what actually gets committed.
  const [idProblemKeys, setIdProblemKeys] = useState<Set<string>>(new Set());
  const reportIdProblem = useCallback((key: string, hasProblem: boolean) => {
    setIdProblemKeys((prev) => {
      const already = prev.has(key);
      if (hasProblem === already) return prev;
      const next = new Set(prev);
      if (hasProblem) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const markDirty = useCallback((collection: string) => {
    setDirty((d) => new Set(d).add(collection));
  }, []);

  // Record the `fields` from a 400 VALIDATION response against one collection,
  // replacing whatever errors it had before (a fresh save/publish attempt
  // supersedes the last one).
  const setCollectionFieldErrors = useCallback(
    (collection: string, fields: Array<{ path: string; message: string }>) => {
      setFieldErrors((fe) => ({
        ...fe,
        [collection]: Object.fromEntries(fields.map((f) => [f.path, f.message])),
      }));
    },
    [],
  );

  // All errors for a collection clear once it saves/publishes successfully.
  const clearCollectionFieldErrors = useCallback((collection: string) => {
    setFieldErrors((fe) => {
      if (!fe[collection] || Object.keys(fe[collection]).length === 0) return fe;
      return { ...fe, [collection]: {} };
    });
  }, []);

  // One field's error clears as soon as the client edits it — it was
  // validated against the stale value, so it no longer applies.
  const clearFieldError = useCallback((collection: string, path: string) => {
    setFieldErrors((fe) => {
      const collectionErrors = fe[collection];
      if (!collectionErrors || !(path in collectionErrors)) return fe;
      const nextCollection = { ...collectionErrors };
      delete nextCollection[path];
      return { ...fe, [collection]: nextCollection };
    });
  }, []);

  // Undo/redo tracks ONE stack for whichever collection is currently open.
  // Applying a snapshot goes through the same path a normal edit does —
  // replace the collection's value, mark it dirty, drop its (now
  // index-unstable — a snapshot can restore an add/remove of an item) field
  // errors wholesale, and fully re-seed the iframe — rather than a bespoke
  // "undo" code path.
  const applyHistorySnapshot = useCallback(
    (v: unknown) => {
      if (!selectedCollection) return;
      setValues((prev) => ({ ...prev, [selectedCollection]: v }));
      markDirty(selectedCollection);
      clearCollectionFieldErrors(selectedCollection);
      if (iframeRef.current && siteOrigin) {
        // Build the re-seed payload from the latest known values rather than
        // relying on the setValues above having flushed yet.
        postInit(iframeRef.current, siteOrigin, {
          ...valuesRef.current,
          [selectedCollection]: v,
        });
      }
    },
    [selectedCollection, markDirty, clearCollectionFieldErrors, siteOrigin],
  );

  const history = useHistory(values[selectedCollection], applyHistorySnapshot);
  const historyRef = useRef(history);
  historyRef.current = history;

  // A different collection is a different document — its history doesn't
  // apply here. Re-baseline to whatever that collection's value is right
  // now (whether that's the loaded/saved value or an in-progress draft).
  useEffect(() => {
    if (!selectedCollection) return;
    historyRef.current.reset(valuesRef.current[selectedCollection]);
  }, [selectedCollection]);

  // Cmd/Ctrl+Z / Cmd/Ctrl+Shift+Z anywhere on the page — including while a
  // form input has focus. A form-scoped undo stack is more useful here than
  // the browser's native per-input undo (which only ever knows about one
  // field's text, not the record you were editing), so this intentionally
  // takes over the shortcut everywhere rather than deferring to inputs.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      e.preventDefault();
      if (e.shiftKey) historyRef.current.redo();
      else historyRef.current.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Messages FROM the site overlay. Origin check against the DB-backed
  // siteUrl is the security boundary — nothing from the message body is
  // trusted for anything but display/draft state.
  useEffect(() => {
    if (!siteOrigin || !schema) return;
    function onMessage(e: MessageEvent) {
      if (e.origin !== siteOrigin) return;
      if (!isOverlayMessage(e.data)) return;
      const msg = e.data;
      if (msg.type === 'ready' && iframeRef.current) {
        // Every 'ready' is a (re)handshake — a new page, or a cold-start race.
        // Re-seed values AND immediately assert the current mode so the freshly
        // loaded page adopts edit/preview without a flash.
        postInit(iframeRef.current, siteOrigin!, valuesRef.current);
        postMode(iframeRef.current, siteOrigin!, modeRef.current === 'edit');
      }
      if (msg.type === 'url') {
        // The iframe is cross-origin and runs the CLIENT's own site code, so
        // `href` is attacker-controlled string data even though the origin check
        // above proves who sent it. It ends up in `currentPath`, which the page
        // picker feeds straight back into `goToPage` → `iframe.src`; anything
        // that is not a plain site-relative path is dropped here rather than
        // being sanitised later.
        const href = isSafeSitePath(msg.href) ? msg.href : null;
        // Сбрасываем выбор ТОЛЬКО при настоящей смене страницы (CMS-F8).
        // Мост отвечает `url` на каждый наш `init` — а `init` шлётся ещё и
        // после сохранения, и после Undo; безусловный сброс выкидывал клиента
        // в первую коллекцию и стирал историю. См. lib/iframe-navigation.ts.
        const pageChanged = isPageChange(href, currentPathRef.current);
        if (href) setCurrentPath(href);
        if (pageChanged) {
          // The page changed under us — any element selection is stale, and so
          // is every miss recorded against the previous page's DOM (a field
          // absent there might well exist here, and vice versa).
          setSelected(null);
          setMissPaths(new Set());
        }
        // Record this page's field inventory (older sites without inventory
        // support simply omit `keys` — cross-page focus then degrades to
        // best-effort same-page focus, which still works).
        if (Array.isArray(msg.keys)) {
          currentInventoryRef.current = new Set(msg.keys.filter((k) => typeof k === 'string'));
          if (href) for (const k of currentInventoryRef.current) keyToPageRef.current.set(k, href);
        }
        // If a focus was deferred until this page loaded and its field is now
        // here, deliver it (the navigation onFieldFocus kicked off has arrived).
        const pending = pendingFocusRef.current;
        if (pending && iframeRef.current && siteOrigin) {
          const key = `${pending.collection}:${pending.itemId ?? ''}:${pending.field}`;
          if (currentInventoryRef.current.has(key)) {
            postFocus(iframeRef.current, siteOrigin, pending);
            pendingFocusRef.current = null;
          }
        }
      }
      if (msg.type === 'pages' && Array.isArray(msg.paths)) {
        // Same reasoning as `href` above: every entry becomes a picker option
        // and therefore a candidate `iframe.src`.
        const paths = msg.paths.filter(isSafeSitePath);
        setPages((prev) => {
          const union = new Set(prev);
          for (const p of paths) union.add(p);
          return Array.from(union).sort();
        });
      }
      if (msg.type === 'select' && msg.path) {
        const path = msg.path;
        setSelected((prev) => ({
          collection: path.collection,
          itemId: path.itemId,
          field: path.field,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        // CMS-F31: раскрываем карточку ЗДЕСЬ ЖЕ, а не только эффектом по
        // `selected` ниже. Карточка записи — это <details>, её содержимое
        // смонтировано всегда, но у закрытой оно скрыто, а скрытый элемент
        // фокус не принимает. Пока раскрытие жило только в эффекте, порядок
        // был такой: клик по товару/вопросу на сайте → `isActive` стало true
        // → эффект фокуса в SchemaForm отработал по ЕЩЁ СКРЫТОМУ полю и не
        // дал ничего → следующим эффектом карточка раскрылась, но ни
        // `isActive`, ни `focusNonce` больше не менялись, и фокус не
        // повторился. Клиент видел раскрытую карточку с пустым фокусом и
        // попадал в поле лишь со ВТОРОГО клика.
        //
        // React батчит оба setState одного обработчика, поэтому здесь
        // раскрытие и выбор попадают в ОДИН коммит: к моменту, когда эффект
        // фокуса побежит, <details> уже open, и поле фокусируется с первого
        // клика. Эффект ниже остаётся — он обслуживает остальные источники
        // `selected` (мост из iframe в каталоге, восстановление маршрута),
        // где отдельного обработчика нет.
        if (path.itemId) {
          const key = expandKey(path.collection, path.itemId);
          setExpandedItems((prev) => setExpanded(prev, key, true));
        }
      }
      if (msg.type === 'apply-miss' && msg.path) {
        const path = msg.path;
        const key = `${path.collection}:${path.itemId ?? ''}:${path.field}`;
        setMissPaths((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
      }
      if (msg.type === 'edit' && msg.path) {
        const kind = schema!.collections[msg.path.collection]?.kind;
        if (!kind) return;
        const path = msg.path;
        setValues((v) => ({
          ...v,
          [path.collection]: applyPathEdit(kind, v[path.collection], path, msg.value),
        }));
        markDirty(path.collection);
        setSelected((prev) => ({
          collection: path.collection,
          itemId: path.itemId,
          field: path.field,
          nonce: prev?.nonce ?? 0,
        }));
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [siteOrigin, schema, markDirty]);

  // H2 (deep-hunt) / A2 (каталог-UX): tells App.tsx whether Editor currently
  // has unsaved edits — App feeds it into the route-guard's `dirtyRef`
  // (use-route.ts), which confirms any hash-navigation away from Editor and
  // owns the app's single `beforeunload`. `onDirtyChange` is a stable
  // useCallback in practice (App.tsx's `reportDirty`), so including it in
  // the deps below never causes an extra run on its own.
  useEffect(() => {
    onDirtyChange?.(dirty.size > 0);
  }, [dirty, onDirtyChange]);

  // CMS-F30: `dirty` копился по ФАКТУ КАСАНИЯ (markDirty только add), а точка
  // у поля гаснет по СРАВНЕНИЮ значений (isFieldDirty в SchemaForm) — вернув
  // значение руками или через Undo, клиент видел два противоречащих
  // индикатора одного и того же. Разбор и цена ошибки — в lib/dirty-set.ts.
  useEffect(() => {
    setDirty((d) => pruneCleanCollections(d, values, savedValues));
  }, [values, savedValues]);

  // Focus FROM the form panel: scroll the live page to the field's element.
  // If the field isn't on the page shown right now but the overlay has
  // reported it on another page we've visited, navigate there first and defer
  // the focus until that page loads (see `pendingFocusRef` and the 'url'
  // handler). Header/footer fields exist on every page, so they always take
  // the immediate branch. Unknown fields fall back to a best-effort focus on
  // the current page (a no-op if the element isn't there).
  function onFieldFocus(path: FieldPath) {
    if (!iframeRef.current || !siteOrigin) return;
    const key = `${path.collection}:${path.itemId ?? ''}:${path.field}`;
    // Where does this field render? Prefer the server-derived map; fall back
    // to whatever the overlay reported (postMessage inventory) if the server
    // scan missed it.
    const serverPages = fieldPagesRef.current[key];
    const onCurrentPage =
      currentInventoryRef.current.has(key) ||
      (serverPages ? serverPages.includes(currentPath) : false) ||
      !serverPages; // unknown → assume here, best-effort scroll
    if (onCurrentPage) {
      pendingFocusRef.current = null;
      postFocus(iframeRef.current, siteOrigin, path);
      return;
    }
    // Lives on another page — navigate there, then focus once it loads
    // (onIframeLoad). Prefer a page the server saw it on; keyToPage is a
    // postMessage-sourced fallback.
    const target = serverPages?.[0] ?? keyToPageRef.current.get(key);
    if (target && target !== currentPath) {
      pendingFocusRef.current = path;
      goToPage(target);
      return;
    }
    pendingFocusRef.current = null;
    postFocus(iframeRef.current, siteOrigin, path);
  }

  // Toolbar segment: flip edit/preview and tell the overlay right away.
  function changeMode(next: EditMode) {
    setMode(next);
    // A new mode means a new hit map — apply-misses recorded while the
    // overlay was off (or before) don't necessarily still apply.
    setMissPaths(new Set());
    if (iframeRef.current && siteOrigin) {
      // Re-seed on entering edit mode: preview navigation can leave the
      // iframe's fields holding whatever it last rendered (e.g. after
      // browsing several pages as a visitor), which may not match the
      // client's latest draft — assert the current values the moment the
      // overlay comes back on.
      if (next === 'edit') postInit(iframeRef.current, siteOrigin, valuesRef.current);
      postMode(iframeRef.current, siteOrigin, next === 'edit');
    }
  }

  // Toolbar page picker: navigate the iframe itself (a real load, not
  // postMessage) so the destination page's overlay boots fresh — same query
  // string the initial src below uses, just with the picked path instead of
  // '/'.
  function goToPage(path: string) {
    if (!iframeRef.current || !me || !siteOrigin) return;
    // Built with the URL parser and then checked, rather than string-concatenated:
    // `${me.siteUrl}${path}` treats `path` as opaque text, so a value like
    // `//evil.example.com/` or `\\evil.example.com` would produce a URL pointing
    // at somebody else's origin — and the editor would then hand that page its
    // postMessage stream. Asserting `.origin` after parsing is the only check
    // that survives every such spelling.
    const url = siteUrlFor(path, me.siteUrl, siteOrigin);
    if (!url) return;
    iframeRef.current.src = url;
    // Track the page ourselves rather than waiting for the site's 'url'
    // message — in edit mode the picker is the only way to change pages, so
    // this keeps the picker's selection and cross-page logic correct even if
    // that message never lands.
    setCurrentPath(path);
  }

  // The iframe finished (re)loading — a real browser event, not postMessage,
  // so it's a reliable moment to deliver a focus that was deferred across a
  // cross-page navigation (see onFieldFocus). Small delay lets the freshly
  // loaded page's fd-edit register its listener and seed before we scroll.
  function onIframeLoad() {
    const pending = pendingFocusRef.current;
    if (!pending || !siteOrigin) return;
    const iframe = iframeRef.current;
    window.setTimeout(() => {
      if (pendingFocusRef.current === pending && iframe) {
        postFocus(iframe, siteOrigin, pending);
        pendingFocusRef.current = null;
      }
    }, 450);
  }

  // Reads the CURRENT value at a FieldPath directly out of `valuesRef`
  // (always the latest `values`, never a stale closure) — used by
  // `onFormEdit`'s FileReader race guard below to check a field hasn't moved
  // on to a different value by the time an async read finishes.
  function getFieldValueAt(path: FieldPath): unknown {
    if (!schema) return undefined;
    const kind = schema.collections[path.collection]?.kind;
    const collectionValue = valuesRef.current[path.collection];
    const item =
      kind === 'singleton'
        ? collectionValue
        : Array.isArray(collectionValue)
          ? (collectionValue as unknown[]).find((it) => (it as { id?: string }).id === path.itemId)
          : undefined;
    if (item == null || typeof item !== 'object') return undefined;
    return path.field
      .split('.')
      .reduce<unknown>(
        (acc, key) =>
          acc != null && typeof acc === 'object'
            ? (acc as Record<string, unknown>)[key]
            : undefined,
        item,
      );
  }

  // Edits FROM the form panel: update draft state + patch the live DOM.
  //
  // Draft state (`values`) always stores the field's real value — for an
  // image field mid-upload that's the `fd-upload://<uuid>.<ext>` tempPath —
  // unconditionally and synchronously, same as every other field. Only the
  // live-DOM patch differs: the iframe is a same-process-but-cross-origin
  // document, and `fd-upload://` isn't a URL scheme any browser resolves, so
  // handing it to an `<img src>`/`data-fd-attr="src"` element the way
  // postApply hands off a normal string would just render a broken image.
  // Swap in a `data:` URL (read from the session's upload cache) instead,
  // via FileReader — inherently async, so this path returns without calling
  // postApply and fires it later from the reader's `onload`.
  //
  // If the tempPath isn't in the cache — the only way that happens is a page
  // reload after picking the file but before publish, since the cache is
  // in-memory only and nothing else can ever produce a `fd-upload://` value
  // — there is no file to read a preview from. Skip the live patch
  // entirely in that case: no postApply means no 'apply-miss' reply from the
  // iframe either, so the field can't show the "visible after publish"
  // badge like a normal apply-miss would (there's nothing to detect a miss
  // from). This is a known, accepted gap for that one edge case — the value
  // is still saved to the draft correctly and the thumbnail still tries to
  // resolve from siteUrl (blank until a real path exists) — a fresh upload
  // always populates the cache and live-previews normally.
  //
  // Race guard (reader.onload below): two replacements of the SAME image
  // field — pick file A, then pick file B before A's read finishes — start
  // two independent FileReaders, and nothing guarantees they resolve in the
  // order they started (a large/slow file A can finish reading AFTER a
  // small/fast file B). Without a check, A's `onload` firing last would
  // clobber the iframe back onto A's stale preview even though the field
  // (and its thumbnail) has already moved on to B. Each reader closes over
  // its own `value` — the exact tempPath it started reading for; by the time
  // ANY reader's `onload` fires, at least one full upload+FileReader round
  // trip (both inherently async) has elapsed since this function was called,
  // which is more than enough time for React to have re-rendered and synced
  // `valuesRef.current` to the latest `setValues` call — so
  // `getFieldValueAt(path)` reliably reflects the field's true current
  // value. Apply only if it still matches the value THIS reader started for.
  function onFormEdit(path: FieldPath, value: unknown) {
    if (!schema || !siteOrigin) return;
    const kind = schema.collections[path.collection]!.kind;
    setValues((v) => ({
      ...v,
      [path.collection]: applyPathEdit(kind, v[path.collection], path, value),
    }));
    markDirty(path.collection);
    if (!iframeRef.current) return;
    if (typeof value === 'string' && value.startsWith('fd-upload://')) {
      const cached = uploadCacheRef.current.get(value);
      if (!cached) return;
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== 'string' || !iframeRef.current || !siteOrigin) return;
        // See the race-guard doc above `onFormEdit`: only apply if the field
        // hasn't since moved on to a different value (a faster second
        // replacement, an undo, …).
        if (getFieldValueAt(path) !== value) return;
        postApply(iframeRef.current, siteOrigin, path, reader.result);
      };
      reader.readAsDataURL(cached.file);
      return;
    }
    postApply(iframeRef.current, siteOrigin, path, value);
  }

  function addItem(collection: string) {
    if (!schema) return;
    const existingIds = ((values[collection] as unknown[]) ?? []).map(
      (item) => (item as { id?: string }).id ?? '',
    );
    const id = nextId(collection, existingIds);
    const item = blankItem(schema.collections[collection]!.itemSchema, id);
    setValues((v) => ({ ...v, [collection]: [...((v[collection] as unknown[]) ?? []), item] }));
    markDirty(collection);
    // Inserting an item shifts every later item's array index, so every
    // instancePath the server sent (e.g. "/2/rating") now points at the wrong
    // record. Rather than try to remap them, drop them — the server
    // re-validates (and, if still broken, re-reports with fresh indices) on
    // the next save/publish.
    clearCollectionFieldErrors(collection);
  }

  function removeItem(collection: string, itemId: string | null) {
    // Revoke ObjectURLs for any image field(s) of the item being deleted
    // BEFORE it's gone — otherwise those blob URLs (and the File objects
    // backing them) stay pinned in `uploadCacheRef` for the rest of the
    // session with nothing left in `values` ever referencing their tempPath
    // again (a leak the same shape as the one the unmount-cleanup effect
    // above fixes for the whole cache, just triggered by deletion instead of
    // unmount).
    const removedItem = ((values[collection] as unknown[]) ?? []).find(
      (item) => (item as { id?: string }).id === itemId,
    );
    if (removedItem !== undefined) {
      for (const tempPath of collectUploadTempPaths(removedItem)) {
        const cached = uploadCacheRef.current.get(tempPath);
        if (cached) URL.revokeObjectURL(cached.url);
        uploadCacheRef.current.delete(tempPath);
      }
    }
    setValues((v) => ({
      ...v,
      [collection]: ((v[collection] as unknown[]) ?? []).filter(
        (item) => (item as { id?: string }).id !== itemId,
      ),
    }));
    markDirty(collection);
    // Same reasoning as addItem: removing an item shifts every later index,
    // so stale instancePaths would otherwise "migrate" onto the wrong record
    // (false positive) or stop matching the record that's actually still
    // invalid (false negative). Drop them all; the next save/publish
    // re-validates against the current shape.
    clearCollectionFieldErrors(collection);
  }

  async function pollDeployStatus() {
    setStatusIsValidationSummary(false);
    // CMS-F4: бэкофф вместо 40 × 3 с — тот же горизонт, в 4 раза меньше
    // запросов из сессионного rate-limit-бюджета.
    for (const delayMs of POLL_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        const result = await fetchDeployStatus();
        const s = result?.status;
        if (s === 'success') {
          setStatus(t('publishedSuccess'));
          setStatusKind('success');
          setBusy(null);
          return;
        }
        if (s === 'failed' || s === 'cancelled') {
          setStatus(ru.buildFailed(s));
          setStatusKind('error');
          setBusy(null);
          return;
        }
        setStatus(ru.publishingBuild(s ?? t('publishingQueueFallback')));
      } catch {
        // transient polling error — keep trying
      }
    }
    setStatus(t('stillBuilding'));
    setBusy(null);
  }

  async function handleSave() {
    setStatusIsValidationSummary(false);
    setStatusKind(null);
    setBusy('saving');
    setStatus(t('saving'));
    let name: string | undefined;
    try {
      for (name of dirty) {
        const valueToSave = values[name];
        await saveCollection(name, valueToSave);
        // `valueToSave` is what's now safely on the server — pending is
        // correct regardless of what happens below.
        setPending((p) => new Set(p).add(name!));
        // Snapshot exactly what was just persisted — not the live `values`,
        // in case the client kept typing during the `await` above — so
        // per-field dirty dots clear for what actually saved and nothing else.
        setSavedValues((sv) => ({ ...sv, [name!]: valueToSave }));
        clearCollectionFieldErrors(name);
        // Only clear dirty if nothing changed the collection while the save
        // was in flight. `dirty` (the closure variable this `for` loop is
        // iterating) can't tell us that — it's the snapshot from before the
        // `await`. If the client edited this same collection during the
        // request, `markDirty` already re-added it to React's `dirty` state,
        // but blindly deleting `name` here would silently erase that fact:
        // the Save button would go disabled, beforeunload would stay quiet,
        // and the sidebar dot would say "saved" while the form holds edits
        // the server never saw. Compare against `valuesRef.current` (always
        // the latest `values`, kept in sync every render) instead of the
        // stale `values` closure, and only drop dirty when it still matches
        // what we just sent.
        if (JSON.stringify(valuesRef.current[name]) === JSON.stringify(valueToSave)) {
          setDirty((d) => {
            const n = new Set(d);
            n.delete(name!);
            return n;
          });
        }
      }
      setStatus(t('draftSaved'));
      setStatusKind('success');
      // Re-seed after every successful save: a save is the client explicitly
      // committing whatever's in `values`, so re-asserting it against the
      // live DOM catches anything the individual per-field 'apply' calls
      // missed along the way (a field added since the last handshake, a
      // stale iframe render) — cheap and idempotent either way.
      if (iframeRef.current && siteOrigin)
        postInit(iframeRef.current, siteOrigin, valuesRef.current);
    } catch (err) {
      const fields = (err as ApiError)?.fields;
      if (name && fields && fields.length > 0) {
        setCollectionFieldErrors(name, fields);
        // Fallback text for the rare case the derived render below can't run
        // (e.g. this collection is never selected again) — normally
        // `displayedStatus` overrides this with the live count instead.
        setStatus(ru.fieldsToFix(fields.length));
        setStatusIsValidationSummary(true);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        setStatus(name ? ru.saveErrorNamed(name, message) : ru.saveError(message));
      }
      setStatusKind('error');
    } finally {
      setBusy(null);
    }
  }

  async function handlePublish() {
    setStatusIsValidationSummary(false);
    setStatusKind(null);
    const toPublish = [...pending];
    if (toPublish.length === 0) return;
    // Снимается не здесь, а в `pollDeployStatus`: для клиента «публикуется» —
    // это до конца СБОРКИ, а не до ответа на коммит (CMS-F18).
    setBusy('publishing');
    setStatus(t('publishing'));
    // A redeploy failure does not mean the content wasn't published (see
    // AUDIT finding: publish/redeploy are separate stages server-side now).
    // Track whether ANY collection actually kicked off a redeploy so we only
    // poll when there's something to poll for.
    let redeployTriggered = false;
    let redeployErrorMessage: string | undefined;
    let name: string | undefined;
    try {
      for (name of toPublish) {
        const result = await publishCollection(name);
        // Published either way (GitHub commit landed) — remove from pending
        // regardless of whether the redeploy stage succeeded.
        setPending((p) => {
          const n = new Set(p);
          n.delete(name!);
          return n;
        });
        clearCollectionFieldErrors(name);
        // Publish never changes content (it re-commits whatever was already
        // saved), so this is normally a no-op — kept for safety so
        // `savedValues` can't drift from `values` for a published collection.
        setSavedValues((sv) => ({ ...sv, [name!]: values[name!] }));
        // A publish makes the current value the new baseline — undoing past
        // it would just re-dirty an already-published state. Only reset if
        // the published collection is the one whose history is live right
        // now; the others' stacks get re-baselined lazily by the
        // selectedCollection-change effect above when the client switches to them.
        if (name === selectedCollection) historyRef.current.reset(values[name]);
        if (result.redeployError) {
          redeployErrorMessage = result.redeployError;
        } else {
          redeployTriggered = true;
        }
      }
      if (redeployTriggered) {
        void pollDeployStatus();
      } else if (redeployErrorMessage) {
        setStatus(ru.publishedNoRedeploy(redeployErrorMessage));
        setStatusKind('warning');
        setBusy(null);
      }
    } catch (err) {
      const fields = (err as ApiError)?.fields;
      if (name && fields && fields.length > 0) {
        setCollectionFieldErrors(name, fields);
        // See the matching comment in handleSave — `displayedStatus` below
        // normally overrides this with the live count.
        setStatus(ru.fieldsToFix(fields.length));
        setStatusIsValidationSummary(true);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        setStatus(name ? ru.publishErrorNamed(name, message) : ru.publishError(message));
        // Only here, not in the validation branch above: pollDeployStatus's first
        // line resets statusIsValidationSummary(false), which in the same React
        // batch would beat our setStatusIsValidationSummary(true) and hide the
        // validation summary entirely — the redeploy already triggered continues
        // server-side regardless, so it's safe to skip polling for it here.
        if (redeployTriggered) void pollDeployStatus();
      }
      setStatusKind('error');
      if (!redeployTriggered) setBusy(null);
      return;
    }
  }

  // `missPaths` is stored flat, keyed by "collection:itemId:field" (see the
  // state doc above) so entries from different collections/items never
  // collide. FieldInput only ever needs to know about the item it's
  // currently rendering, so — same pattern as `fieldErrors[selectedCollection]`
  // below — this strips the prefix down to just the dot-paths relevant here
  // before handing the Set to FieldInput.
  function missPathsFor(itemId: string | null): Set<string> {
    const prefix = `${selectedCollection}:${itemId ?? ''}:`;
    const result = new Set<string>();
    for (const key of missPaths) {
      if (key.startsWith(prefix)) result.add(key.slice(prefix.length));
    }
    return result;
  }

  if (me && !siteOrigin) {
    // A siteUrl that does not parse, or that resolves to the PORTAL's own
    // origin. The latter is the dangerous one: the whole trust model here is
    // "the iframe is a different origin, so `e.origin !== siteOrigin` is a real
    // boundary and `allow-same-origin` in the sandbox below grants the frame
    // nothing over us". If the two origins coincided, that boundary would
    // silently evaporate — the framed document could reach into this one. Refuse
    // to render rather than degrade.
    return <p className="p-6 text-sm text-status-error">{t('siteOriginInvalid')}</p>;
  }

  if (!me || !schema) {
    // A load failure (fetchMe/fetchSchema throwing) sets `status` before
    // either ever resolves, so this branch stays reachable — show that
    // message instead of spinning forever on a request that already failed.
    if (status) return <p className="p-6 text-sm text-muted-foreground">{status}</p>;
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background text-muted-foreground">
        <Loader2 className="size-8 animate-spin" />
        <span className="text-sm">{t('appLoading')}</span>
      </div>
    );
  }

  const contract = schema.collections[selectedCollection]!;
  const collectionValue = values[selectedCollection];
  const savedCollectionValue = savedValues[selectedCollection];
  // While `statusIsValidationSummary` is set, the status line shows the LIVE
  // error count for the collection currently open, not whatever number was
  // true at the moment the save/publish failed — so it drops as the client
  // fixes fields, disappears the moment none are left, and re-derives itself
  // correctly if they switch tabs (each collection's errors are independent).
  const currentCollectionErrorCount = Object.keys(fieldErrors[selectedCollection] ?? {}).length;
  const displayedStatus = statusIsValidationSummary
    ? currentCollectionErrorCount > 0
      ? ru.fieldsToFix(currentCollectionErrorCount)
      : null
    : status;

  // Мост из iframe (каталог-UX B, спека D6). `currentPath` уже прошёл две
  // проверки в message-обработчике выше: `e.origin === siteOrigin` (инвариант 8
  // docs/map/portal.md) и isSafeSitePath — здесь только сопоставление с
  // routeBase entries-коллекций (matchEntryPath, lib/entry-url). Матч → кнопка
  // «Редактировать эту запись» в тулбаре; переход — записью в location.hash
  // через formatRoute, т.е. обычный hashchange, который проходит единый
  // dirty-guard роутера (use-route.ts). На сайте без entries кнопки нет.
  //
  // CMS-F25: страница КАТЕГОРИИ со slug-подобным последним сегментом даёт
  // ЛОЖНЫЙ матч (`/katalog/bed/` → слаг `bed`), и раньше кнопка появлялась на
  // ней тоже, уводя в «Запись не найдена». Довод «у Editor нет данных для
  // сверки» оказался неполным: коллекция `categories` уже загружена здесь же
  // (см. `categoriesRawValue` выше — редактор сам рисует по ней пикер), так
  // что сверка не стоит ни одной лишней загрузки. Инвариант D6 требовал её от
  // вызывающего с самого начала — см. комментарий `matchEntryPath`.
  const entryContracts = schema.entries ?? {};
  const rawEntryMatch =
    Object.keys(entryContracts).length > 0 ? matchEntryPath(currentPath, entryContracts) : null;
  const entryMatch =
    rawEntryMatch && isCategoryId(categoriesRawValue, rawEntryMatch.slug) ? null : rawEntryMatch;
  const onEditEntry = entryMatch
    ? () => {
        window.location.hash = formatRoute({
          kind: 'catalog-entry',
          collection: entryMatch.collection,
          slug: entryMatch.slug,
        });
      }
    : null;

  return (
    <div className="flex h-[calc(100vh-52px)] max-[900px]:flex-col">
      <aside className="flex w-[420px] min-w-[420px] flex-col border-r border-border bg-card max-[900px]:min-w-0 max-[900px]:flex-1 max-[900px]:w-full max-[900px]:border-r-0 max-[900px]:border-t">
        <div className="flex-1 overflow-y-auto p-4">
          <div className="-mx-4 -mt-4 mb-4 border-b border-border bg-secondary/60 px-4 pb-2 pt-3.5">
            <h2 className="mb-3 text-xs uppercase tracking-wide text-foreground/60">
              {t('siteSectionsTitle')}
            </h2>
            {/* CMS-F11: список разделов — СВОЙ прокручиваемый контейнер.
                На сайте с ~20 коллекциями сплошной список отодвигал форму
                далеко вниз: чтобы дойти до полей выбранного раздела,
                приходилось каждый раз пролистывать весь перечень (замечание
                владельца, живой прогон 2026-08-30). Ограничение по высоте
                экрана, а не по числу пунктов: на коротком списке контейнер
                просто не появляется, на длинном — форма начинается сразу
                под ним. */}
            <nav className="flex max-h-[32vh] flex-col gap-0.5 overflow-y-auto overscroll-contain pr-1">
              {Object.entries(schema.collections)
                .filter(([, c]) => isFormCollection(c.kind))
                .map(([name, c]) => (
                  <button
                    key={name}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-foreground hover:bg-secondary',
                      name === selectedCollection && 'bg-primary/10 font-semibold text-primary',
                    )}
                    onClick={() => {
                      // A5 (каталог-UX, спека D5): на каталожном сайте
                      // (schema.entries непуст) коллекция `categories`
                      // редактируется лёгкой вкладкой каталога, не здесь —
                      // клик уводит на `#/catalog/<entries-коллекция с
                      // ref:categories>/categories`. Запись в location.hash
                      // поднимает hashchange, т.е. переход проходит сквозь
                      // единый dirty-guard роутера (use-route.ts). Generic-сайт
                      // без entries редактирует категории по-старому, обычной
                      // коллекцией Editor.
                      //
                      // Task 6 (blog entries): раньше бралась entriesNames[0] —
                      // первая entries-коллекция по порядку схемы, БЕЗ разбора,
                      // есть ли у неё вообще категории. Появление плоской
                      // entries-коллекции (блог, без ref:categories) сделало
                      // это неверным: если блог идёт первым в schema.entries,
                      // клик уводил бы на несуществующую вкладку категорий
                      // блога, а не на настоящий каталог с категориями.
                      // firstCollectionWithCategories (Task 5) ищет коллекцию
                      // ПО ПРИЗНАКУ (ref:categories в itemSchema), не по
                      // порядку — null, если такой нет ни у одной entries.
                      const catCollection = firstCollectionWithCategories(schema!.entries ?? {});
                      if (name === 'categories' && catCollection) {
                        window.location.hash = formatRoute({
                          kind: 'catalog-categories',
                          collection: catCollection,
                        });
                        return;
                      }
                      setSelected({ collection: name, itemId: null });
                    }}
                  >
                    <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                      {c.label ?? name}
                    </span>
                    {dirty.has(name) ? (
                      <span
                        className="ml-auto inline-block size-1.5 shrink-0 rounded-full bg-primary"
                        title={t('unsavedChanges')}
                      />
                    ) : (
                      pending.has(name) && (
                        <span
                          className="ml-auto inline-block size-1.5 shrink-0 rounded-full border-[1.5px] border-status-building"
                          title={t('hasChanges')}
                        />
                      )
                    )}
                  </button>
                ))}
            </nav>
          </div>

          <div>
            <h2 className="sticky top-0 z-[1] mb-3 bg-card pb-1 text-xs uppercase tracking-wide text-foreground/60">
              {contract.label ?? selectedCollection}
            </h2>

            {contract.kind === 'array' && Array.isArray(collectionValue) ? (
              <>
                {(() => {
                  // Round-2 (post-review) fix: a SNAPSHOT of every id that
                  // actually made it into the last save — independent of
                  // whatever's mid-typing right now. Computed once per
                  // render (not per item) so it never drifts between items
                  // in the same pass. `key`/`isNewItem` below are derived
                  // from THIS, not from an id-based `.find()` into
                  // `savedCollectionValue` — the latter (the old approach)
                  // could accidentally match a DIFFERENT, existing record
                  // if a new item's live-typed id happened to collide with
                  // it; this can't, because membership in `savedIds` never
                  // changes just because some unrelated item's live text
                  // matches one of its members.
                  const savedIds = new Set(
                    Array.isArray(savedCollectionValue)
                      ? (savedCollectionValue as unknown[])
                          .map((si) => (si as { id?: string }).id)
                          .filter((id): id is string => typeof id === 'string')
                      : [],
                  );
                  return collectionValue.map((item, idx) => {
                    const itemId = (item as { id?: string }).id ?? null;
                    const isNew = itemId === null || !savedIds.has(itemId);
                    // Ключ раскрытости (CMS-F17) — по id записи, а НЕ по
                    // React-ключу выше: тот у новой записи меняется с
                    // `new-${idx}` на настоящий id в момент первого успешного
                    // сохранения, и раскрытость схлопывалась бы ровно там, где
                    // мы её и чиним. Индекс — запасной вариант для записи вовсе
                    // без id (она и живёт-то до первого сохранения).
                    const expandTarget = expandKey(selectedCollection, itemId ?? `idx-${idx}`);
                    // A brand-new item (added this session) has no counterpart
                    // in `savedValues` — `savedItem` stays undefined, so every
                    // field below reads its saved slice as undefined and shows
                    // dirty, which is correct: nothing in it is saved yet. Safe
                    // to look up by id (rather than by `isNew`/`savedIds`
                    // directly) because SchemaForm's `takenIds` guard (below)
                    // makes a live collision with an existing id structurally
                    // impossible — `values` can never actually contain a
                    // duplicate id.
                    const savedItem = Array.isArray(savedCollectionValue)
                      ? (savedCollectionValue as unknown[]).find(
                          (si) => (si as { id?: string }).id === itemId,
                        )
                      : undefined;
                    // Every OTHER item's committed id — the `takenIds` guard
                    // SchemaForm's id branch enforces (see its doc comment).
                    const takenIds = new Set(
                      (collectionValue as unknown[])
                        .map((it) => (it as { id?: string }).id)
                        .filter((id): id is string => typeof id === 'string' && id !== itemId),
                    );
                    return (
                      <details
                        // I2 (final review) fix, refined round-2: a NEW
                        // item's `id` is editable (FieldInput's `isNewItem`
                        // branch) — keying by `itemId` while unsaved would
                        // change React's key on every keystroke, remounting
                        // this whole subtree and kicking the id input out of
                        // focus. `new-${idx}` is stable while the item stays
                        // unsaved AND uncollided — the `takenIds` guard above
                        // is what keeps `itemId` from ever silently becoming
                        // some OTHER item's id mid-typing, which is what
                        // would otherwise make `isNew`/this key flip
                        // spuriously. A SAVED item's id never changes once
                        // committed, so keying by it there is exactly as
                        // safe as before. One remount when a new item is
                        // FIRST successfully saved (its key switches from
                        // `new:${idx}` to its real id) is expected and
                        // accepted — see the doc comment on `idDraft` in
                        // SchemaForm for why that's a one-time, harmless
                        // reset rather than a per-keystroke one.
                        //
                        // §5.3: пространства ключей разведены двоеточием —
                        // `new-3` был законным id и сталкивался с ключом
                        // новой строки №3 (см. lib/item-key.ts).
                        key={itemKey(isNew, idx, itemId)}
                        // CMS-F11: в светлой теме `--background` и `--card`
                        // оба белые, поэтому карточка отличалась от фона одной
                        // волосяной рамкой #e8e8e8 — блоки «сливались».
                        // Закрытая карточка living на тонированной поверхности
                        // (`secondary`), открытая поднимается на `card` с тенью:
                        // видно и границы блока, и какой из них сейчас открыт.
                        // В тёмной теме пара тоже различима (#1a1a1a vs #0a0a0a).
                        className="group mb-2 rounded-lg border border-border bg-secondary/60 transition-colors hover:border-border-hover open:border-ring/45 open:bg-card open:shadow-sm"
                        open={expandedItems.has(expandTarget)}
                        onToggle={(e) => {
                          // Значение читаем СИНХРОННО, до setState: функция-
                          // обновитель вызывается позже, а к тому моменту React
                          // уже обнулил синтетическое событие — `e.currentTarget`
                          // равен null, и рендер падал целиком (белый экран).
                          const isOpen = e.currentTarget.open;
                          setExpandedItems((prev) => setExpanded(prev, expandTarget, isOpen));
                        }}
                      >
                        <summary className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2.5 text-[13.5px] font-semibold [&::-webkit-details-marker]:hidden">
                          <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
                          <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                            {itemLabel(item, contract.itemSchema, idx)}
                          </span>
                          {/* "Не сохранено" (savedItem undefined) — deliberately not a
                            publish-state claim; that's legendPending's job, and
                            per-field apply-miss is FieldInput's (see missPaths). */}
                          {/* Минорный долг финального ревью редизайна
                            (2026-09-03): был `<Badge>`, а он из @fd/uikit
                            рендерит `<div>` — внутри `<summary>` это
                            невалидно (контент-модель summary — phrasing
                            content либо заголовок), и браузер вправе
                            перестроить дерево. Нужен вид бэйджа, а не его
                            тег: те же классы через `badgeVariants` на
                            `<span>`. Ср. CatalogList.tsx (там тот же
                            `<div>` жил внутри `<button>`). */}
                          {savedItem === undefined && (
                            <span
                              className={cn(
                                badgeVariants({ variant: 'outline' }),
                                'shrink-0 font-normal',
                              )}
                            >
                              {t('newRecordBadge')}
                            </span>
                          )}
                        </summary>
                        <div className="border-t border-border px-3 pb-3 pt-1">
                          {Object.entries(contract.itemSchema.properties ?? {}).map(
                            ([field, def]) => (
                              <FieldInput
                                key={field}
                                name={field}
                                def={def}
                                value={(item as Record<string, unknown>)[field]}
                                savedValue={
                                  (savedItem as Record<string, unknown> | undefined)?.[field]
                                }
                                onChange={(fieldPath, v) =>
                                  onFormEdit(
                                    { collection: selectedCollection, itemId, field: fieldPath },
                                    v,
                                  )
                                }
                                activeField={
                                  selected?.itemId === itemId ? (selected?.field ?? null) : null
                                }
                                focusNonce={selected?.nonce ?? 0}
                                onFocusField={(fp) =>
                                  onFieldFocus({
                                    collection: selectedCollection,
                                    itemId,
                                    field: fp,
                                  })
                                }
                                parentPath={`/${idx}`}
                                required={(contract.itemSchema.required ?? []).includes(field)}
                                fieldErrors={fieldErrors[selectedCollection]}
                                onClearError={(path) => clearFieldError(selectedCollection, path)}
                                missPaths={missPathsFor(itemId)}
                                uploadCache={uploadCacheRef.current}
                                categoryOptions={optionsForItem(itemId)}
                                isNewItem={isNew}
                                takenIds={takenIds}
                                onIdProblemChange={
                                  isNew
                                    ? (hasProblem) => reportIdProblem(newItemKey(idx), hasProblem)
                                    : undefined
                                }
                              />
                            ),
                          )}
                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => removeItem(selectedCollection, itemId)}
                          >
                            {t('removeItem')}
                          </Button>
                        </div>
                      </details>
                    );
                  });
                })()}
                {/* CMS-F7: лимит длины коллекции виден ДО попытки добавить.
                    Сервер всё равно откажет, но узнавать о пределе из ошибки
                    после десяти добавленных карточек — не работа клиента. */}
                {typeof contract.maxItems === 'number' &&
                collectionValue.length >= contract.maxItems ? (
                  <p className="px-1 text-xs text-muted-foreground">
                    {ru.itemsLimitReached(contract.maxItems)}
                  </p>
                ) : (
                  <Button variant="ghost" onClick={() => addItem(selectedCollection)}>
                    {t('addItem')}
                  </Button>
                )}
              </>
            ) : (
              Object.entries(contract.itemSchema.properties ?? {}).map(([field, def]) => (
                <FieldInput
                  key={field}
                  name={field}
                  def={def}
                  value={((collectionValue ?? {}) as Record<string, unknown>)[field]}
                  savedValue={((savedCollectionValue ?? {}) as Record<string, unknown>)[field]}
                  onChange={(fieldPath, v) =>
                    onFormEdit(
                      { collection: selectedCollection, itemId: null, field: fieldPath },
                      v,
                    )
                  }
                  activeField={selected?.itemId == null ? (selected?.field ?? null) : null}
                  focusNonce={selected?.nonce ?? 0}
                  onFocusField={(fp) =>
                    onFieldFocus({ collection: selectedCollection, itemId: null, field: fp })
                  }
                  required={(contract.itemSchema.required ?? []).includes(field)}
                  fieldErrors={fieldErrors[selectedCollection]}
                  onClearError={(path) => clearFieldError(selectedCollection, path)}
                  missPaths={missPathsFor(null)}
                  uploadCache={uploadCacheRef.current}
                  categoryOptions={optionsForItem(null)}
                />
              ))
            )}

            <p className="mt-3.5 text-xs leading-normal text-muted-foreground">
              {mode === 'edit' ? t('hintEdit') : t('hintPreview')}
            </p>
          </div>
        </div>

        {displayedStatus && (
          <p
            className={cn(
              'px-4 pt-2 text-xs',
              statusKind === 'error' && 'font-medium text-status-error',
              statusKind === 'warning' && 'font-medium text-status-warning',
              statusKind === 'success' && 'font-medium text-status-success',
              statusKind === null && 'text-muted-foreground',
            )}
          >
            {displayedStatus}
          </p>
        )}
        <div className="flex gap-2 border-t border-border bg-card px-4 py-3">
          {/* M6 (deep-hunt): a currently-visible new item's `id` field
              reporting a problem (pattern-invalid or taken — see
              `idProblemKeys`'s own doc comment) blocks Save/Publish the same
              way `dirty.size === 0`/`pending.size === 0` already do — the
              `takenIds` guard in SchemaForm already keeps such an id out of
              `values`, but committing the COLLECTION anyway would silently
              save that one item under its last-good id while the input
              still shows something else. */}
          {/* CMS-F18: пока идёт запись или сборка — это видно В КНОПКЕ.
              Строка статуса ниже остаётся, но она мелкая и серая: владелец на
              живом прогоне не понял, публикуется ли что-нибудь вообще. */}
          <Button
            variant="outline"
            className="flex-1"
            onClick={handleSave}
            disabled={dirty.size === 0 || idProblemKeys.size > 0 || busy !== null}
          >
            {busy === 'saving' && <Loader2 className="size-4 animate-spin" />}
            {busy === 'saving' ? t('saving') : t('save')}
          </Button>
          <Button
            className="flex-1"
            onClick={handlePublish}
            disabled={
              pending.size === 0 || dirty.size > 0 || idProblemKeys.size > 0 || busy !== null
            }
            title={dirty.size > 0 ? t('saveFirst') : undefined}
          >
            {busy === 'publishing' && <Loader2 className="size-4 animate-spin" />}
            {busy === 'publishing' ? t('publishing') : t('publish')}
          </Button>
        </div>
        <div className="flex gap-4 px-4 pb-3 pt-2 text-micro text-muted-foreground">
          {/* CMS-F11: метки те же, что в форме, и различаются не только
              «залитая/пустая точка» — цветом тоже: несохранённое янтарное,
              ожидающее публикации — цветом сборки. */}
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2 shrink-0 rounded-full bg-status-warning" />
            {t('legendUnsaved')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2 shrink-0 rounded-full border-2 border-status-building" />
            {t('legendPending')}
          </span>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col max-[900px]:flex-[0_0_45vh]">
        <Toolbar
          mode={mode}
          onModeChange={changeMode}
          currentPath={currentPath}
          pages={pages.includes(currentPath) ? pages : [...pages, currentPath].sort()}
          onNavigate={goToPage}
          onEditEntry={onEditEntry}
          siteUrl={me.siteUrl}
          canUndo={history.canUndo}
          canRedo={history.canRedo}
          onUndo={history.undo}
          onRedo={history.redo}
        />
        {/*
          `sandbox` — `allow-same-origin` reads alarmingly but is required and
          safe here: it means "keep your OWN origin" (the client's site), not
          "share ours". Without it the frame becomes an opaque origin, every
          postMessage arrives as `origin: 'null'` and the fd-edit overlay cannot
          run at all. The same-origin refusal above is what guarantees the site's
          origin is never the portal's, which is what makes that distinction
          hold. Everything not listed is denied — no top-level navigation, no
          downloads, no pointer lock, no modals.

          `allow=""` — empty permissions policy: the client's site gets no
          camera, microphone, geolocation, payment or clipboard access through
          us.
        */}
        <iframe
          ref={iframeRef}
          className="flex-1 border-0 bg-white"
          title={t('siteIframeTitle')}
          onLoad={onIframeLoad}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          allow=""
          src={siteUrlFor('/', me.siteUrl, siteOrigin!) ?? undefined}
        />
      </div>
    </div>
  );
}

/**
 * Site-relative paths the editor is willing to navigate the iframe to, or to
 * show in the page picker.
 *
 * Must start with a single `/` and contain only characters legal in a URL path.
 * The single-slash rule is the point: `//evil.example.com/` is a
 * protocol-relative URL, and `/\evil.example.com` is treated as one by several
 * browsers — both of which resolve to a FOREIGN origin while looking like a
 * path. Everything here arrives over postMessage from the client's own site, so
 * it is data, not instruction.
 */
export function isSafeSitePath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  if (path.length > 512) return false;
  if (path.startsWith('//') || path.startsWith('/\\')) return false;
  return /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(path);
}

/** `siteUrl`'s origin, or null when it does not parse — or when it is the
 *  PORTAL's own origin, see the refusal branch in the component. */
export function safeOrigin(siteUrl: string): string | null {
  let origin: string;
  try {
    origin = new URL(siteUrl).origin;
  } catch {
    return null;
  }
  if (origin === window.location.origin) return null;
  return origin;
}

/**
 * The full iframe URL for a site path, or null if the result would leave
 * `siteOrigin`. Resolution goes through the URL parser (which is what a browser
 * would do with the value anyway) and the origin is then asserted, so no
 * spelling of a path — protocol-relative, backslashed, percent-encoded — can
 * point the editor's iframe at somebody else's site.
 */
export function siteUrlFor(path: string, siteUrl: string, siteOrigin: string): string | null {
  if (!isSafeSitePath(path)) return null;
  let url: URL;
  try {
    url = new URL(path, siteUrl);
  } catch {
    return null;
  }
  if (url.origin !== siteOrigin) return null;
  url.searchParams.set('fd_edit', '1');
  url.searchParams.set('fd_origin', window.location.origin);
  return url.toString();
}

/**
 * Human title for an item card: the first non-empty string field that isn't
 * the id — for reviews that's the author, for pricing the plan name, for faq
 * the question. Falls back to the id, then to the position.
 */
function itemLabel(
  item: unknown,
  itemSchema: { properties?: Record<string, unknown> },
  idx: number,
): string {
  const rec = item as Record<string, unknown>;
  for (const key of Object.keys(itemSchema.properties ?? {})) {
    if (key === 'id') continue;
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return v.length > 48 ? `${v.slice(0, 48)}…` : v;
  }
  return typeof rec['id'] === 'string' && rec['id'] ? (rec['id'] as string) : ru.itemFallback(idx);
}

/**
 * Every `fd-upload://…` string found anywhere inside `value`, walked
 * recursively through plain objects and arrays — used by `removeItem` to
 * find which of a deleted item's upload-cache entries (if any; most fields
 * aren't images) need their blob URLs revoked. Schema-agnostic on purpose:
 * an `fd-upload://` value can only ever come from this session's own
 * `uploadImage` calls (see SchemaForm's `handleFileSelect`), so any string
 * with that prefix, wherever it's nested (a top-level image field, one
 * inside an object sub-field, …), is unambiguously a tempPath worth
 * checking against the cache — no need to consult the item's schema to find
 * it.
 */
function collectUploadTempPaths(value: unknown, acc: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.startsWith('fd-upload://')) acc.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectUploadTempPaths(v, acc);
  } else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectUploadTempPaths(v, acc);
  }
  return acc;
}
