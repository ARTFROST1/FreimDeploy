import { useMemo } from 'react';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { Badge, Button, Label, cn } from '@fd/uikit';
import type { EntriesContract, EntriesListContract, JsonSchemaDef } from './api';
import { hasCategoriesRef } from './lib/collection-caps';
import type { EntryFormActions } from './lib/entry-form-actions';
import { FieldInput, fieldTextareaClassName, type UploadCache } from './SchemaForm';
import { MediaLanes } from './MediaLanes';
import type { CategoryOption } from './lib/category-options';
import { buildFormSections } from './lib/form-sections';
import { catalogConfirmClassName } from './lib/catalog-split-classes';
import type { Route } from './lib/route';
import { t, ru } from './i18n';

export type StatusKind = 'error' | 'warning' | 'success';

/**
 * Форма товара (каталог-UX A3, спека D3) — ЧИСТО презентационный компонент:
 * всё хрупкое состояние (4 recovery-состояния, sha, poll-generation,
 * uploadCache) живёт в CatalogLayout.tsx и приходит сюда пропсами; здесь —
 * только раскладка по секциям (lib/form-sections.ts) и sticky-хедер с
 * кнопками действий. Ни одного собственного confirm/beforeunload (drift-guard:
 * __tests__/route-wiring.test.ts) и ни одной собственной точки сброса.
 *
 * Секции — заголовки-разделители, не табы: «Основное» → «Медиа» → «Цена и
 * свойства» → «Описание» (markdown body) → «SEO» (свёрнутый `<details>`) →
 * «Прочее» (не разложенные ключи схемы; `draft` скрыт). Нижних дублей
 * Save/Publish/«К списку» больше нет — их роль у sticky-хедера; «Удалить» с
 * inline-подтверждением — внизу, как деструктивному действию и положено.
 */
export function ProductForm({
  collectionName,
  navigate,
  itemSchema,
  entryContract,
  listContract,
  uploadCache,
  categoryOptions,
  formLoading,
  editingSlug,
  formFrontmatter,
  savedFormFrontmatter,
  formBody,
  onBodyChange,
  onFieldChange,
  onClearFieldError,
  displayFieldErrors,
  formPending,
  formStatus,
  formStatusKind,
  staleAfterSave,
  conflictPending,
  deletedElsewhere,
  categoryBlocksPublish,
  formActions,
  missingRequired,
  deleteConflictPending,
  publishedUrl,
  confirmingDelete,
  onConfirmingDeleteChange,
  onSubmit,
  onDelete,
  onRetryRefresh,
  onLoadFreshVersion,
  onRefreshListThenBack,
  onDeletedElsewhereBack,
}: {
  collectionName: string;
  navigate: (route: Route) => void;
  itemSchema: JsonSchemaDef;
  entryContract: EntriesContract | undefined;
  listContract: EntriesListContract | null;
  uploadCache: UploadCache;
  /** `categoryOptionsForForm` из CatalogLayout — mode 'leaf' + синтетическая
   *  опция недопустимой (fork/битой) категории; см. его doc comment. */
  categoryOptions: CategoryOption[];
  formLoading: boolean;
  editingSlug: string | null;
  formFrontmatter: Record<string, unknown>;
  savedFormFrontmatter: Record<string, unknown>;
  formBody: string;
  onBodyChange: (body: string) => void;
  onFieldChange: (fieldPath: string, value: unknown) => void;
  onClearFieldError: (path: string) => void;
  /** `displayFieldErrors` из CatalogLayout (реальные серверные ошибки +
   *  display-only overlay на /category); '/body' читается отсюда же —
   *  overlay '/body' не трогает, значение то же, что в сыром fieldErrors. */
  displayFieldErrors: Record<string, string>;
  formPending: boolean;
  formStatus: string | null;
  formStatusKind: StatusKind | null;
  staleAfterSave: boolean;
  conflictPending: boolean;
  deletedElsewhere: boolean;
  /** CMS-F32: категория товара удалена или стала развилкой — публиковать
   *  нельзя (сборка сайта упадёт), черновик сохранить можно. */
  categoryBlocksPublish: boolean;
  /** Когда кнопкам есть что делать — см. `lib/entry-form-actions.ts`. */
  formActions: EntryFormActions;
  /** Незаполненные обязательные поля: нужны только для подсказки на кнопке. */
  missingRequired: string[];
  deleteConflictPending: boolean;
  publishedUrl: string | null;
  confirmingDelete: boolean;
  onConfirmingDeleteChange: (v: boolean) => void;
  onSubmit: (draft: boolean) => void;
  onDelete: () => void;
  onRetryRefresh: () => void;
  onLoadFreshVersion: () => void;
  onRefreshListThenBack: () => void;
  onDeletedElsewhereBack: () => void;
}) {
  const sections = useMemo(() => buildFormSections(itemSchema.properties), [itemSchema]);
  const required = itemSchema.required ?? [];
  // Ревью Task 6 (blog entries), фикс-раунд: у плоской коллекции (блог, нет
  // ref:categories в itemSchema) категорий не существует — «Изменить
  // категории» ниже обещала бы экран, которого нет, а по факту тихо
  // схлопывала бы несохранённую форму в список без единой пользы взамен.
  // Признак ТОТ ЖЕ, что в CatalogLayout (flatCollection) и Editor.tsx
  // (firstCollectionWithCategories) — hasCategoriesRef из itemSchema, уже
  // доступного пропсом здесь: отдельного проп-моста от CatalogLayout не
  // нужно, вычисление по месту дешевле и не тянет ещё один параметр через
  // весь путь пропсов.
  const hasCategories = hasCategoriesRef(itemSchema);
  const bodySizeKb = Math.ceil(new TextEncoder().encode(formBody).length / 1024);

  const titleText =
    editingSlug === null
      ? t('catalogNewProduct')
      : typeof formFrontmatter['title'] === 'string' && formFrontmatter['title']
        ? (formFrontmatter['title'] as string)
        : editingSlug;

  const renderField = (field: string) => {
    const def = itemSchema.properties?.[field];
    if (!def) return null;
    return (
      <FieldInput
        key={field}
        name={field}
        def={def}
        value={formFrontmatter[field]}
        savedValue={savedFormFrontmatter[field]}
        onChange={onFieldChange}
        onClearError={onClearFieldError}
        required={required.includes(field)}
        fieldErrors={displayFieldErrors}
        uploadCache={uploadCache}
        categoryOptions={categoryOptions}
        isNewItem={editingSlug === null}
      />
    );
  };

  if (formLoading) {
    return <p className="text-xs leading-normal text-muted-foreground">{t('appLoading')}</p>;
  }

  return (
    <div>
      <div className="sticky top-0 z-[5] mb-1 border-b border-border bg-background pb-2 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => navigate({ kind: 'catalog-list', collection: collectionName })}
          >
            <ArrowLeft />
            {/* Живой прогон 2026-09-06: тут была отдельная, товарная строка
                «← Товары» — на общем для товаров и статей блога экране она
                врала (см. её doc comment рядом в i18n.ts). */}
            {t('catalogBackToList')}
          </Button>
          <span className="min-w-[120px] flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[15px] font-semibold">
            {titleText}
          </span>
          {/* I5 (final review): the record's own last-KNOWN publish state —
              `savedFormFrontmatter`, not the live (possibly unsaved)
              `formFrontmatter`, so this reflects what's actually committed,
              updating the moment a save/publish's `reloadEntryIntoForm`
              lands a fresh snapshot. Only shown for an existing record — a
              brand-new, never-saved item has no "known" state to report. */}
          {editingSlug !== null && (
            <Badge variant={savedFormFrontmatter['draft'] === true ? 'secondary' : 'default'}>
              {savedFormFrontmatter['draft'] === true
                ? t('catalogBadgeDraft')
                : t('catalogStatusPublished')}
            </Badge>
          )}
          {/* `formActions` — «есть ли что делать этой кнопкой»; разбор всех
              состояний в `lib/entry-form-actions.ts`. Коротко: у НОВОЙ записи
              обе кнопки заперты, пока пустуют обязательные поля (иначе слаг
              навсегда замёрзнет как `item`), а у сохранённой запирается то,
              что стало бессмысленным: повторное сохранение без правок. */}
          <Button
            variant="outline"
            onClick={() => onSubmit(true)}
            disabled={
              formPending ||
              staleAfterSave ||
              conflictPending ||
              deletedElsewhere ||
              !formActions.canSaveDraft
            }
            title={
              staleAfterSave
                ? t('catalogSavedButStale')
                : missingRequired.length > 0 && !formActions.canSaveDraft
                  ? t('catalogFillRequiredFirst')
                  : !formActions.canSaveDraft
                    ? t('catalogNothingToSave')
                    : undefined
            }
          >
            {t('catalogSaveDraft')}
          </Button>
          <Button
            onClick={() => onSubmit(false)}
            // CMS-F32: негодная категория (удалённая или ставшая развилкой)
            // запирает ИМЕННО публикацию. Раньше поле показывало
            // предупреждение, но обе кнопки оставались активными: клиент
            // публиковал, сервер отвечал 200 «сохранено», а сборка сайта
            // падала на явной ошибке «товар ссылается на несуществующую
            // категорию». Черновик не запираем — сборка отбрасывает
            // черновики ДО проверки ссылок, и запирать его значило бы не
            // дать отложить товар, пока категории приводят в порядок.
            disabled={
              formPending ||
              staleAfterSave ||
              conflictPending ||
              deletedElsewhere ||
              categoryBlocksPublish ||
              !formActions.canPublish
            }
            title={
              categoryBlocksPublish
                ? t('catalogPublishBlockedCategory')
                : staleAfterSave
                  ? t('catalogSavedButStale')
                  : missingRequired.length > 0 && !formActions.canPublish
                    ? t('catalogFillRequiredFirst')
                    : !formActions.canPublish
                      ? t('catalogAlreadyPublished')
                      : undefined
            }
          >
            {t('catalogPublish')}
          </Button>
        </div>

        {(formStatus || publishedUrl) && (
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
            {formStatus && (
              <div className="flex items-center gap-2">
                <p
                  className={cn(
                    'text-xs text-muted-foreground',
                    formStatusKind === 'error' && 'text-status-error',
                    formStatusKind === 'warning' && 'text-status-warning',
                    formStatusKind === 'success' && 'text-status-success',
                  )}
                >
                  {formStatus}
                </p>
                {/* Round-2/deep-hunt: `staleAfterSave`, `conflictPending`,
                    `deletedElsewhere` and `deleteConflictPending` are
                    mutually exclusive by construction (see each state's own
                    doc comment in CatalogLayout), so at most ONE of these
                    four recovery buttons ever renders at once. */}
                {staleAfterSave && (
                  <Button variant="ghost" size="sm" onClick={onRetryRefresh} disabled={formPending}>
                    {t('catalogRefresh')}
                  </Button>
                )}
                {/* I3 (final review): the ONLY control that overwrites the
                    form after a 409 — see `loadFreshVersion` (CatalogLayout). */}
                {conflictPending && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onLoadFreshVersion}
                    disabled={formPending}
                  >
                    {t('catalogLoadFresh')}
                  </Button>
                )}
                {deletedElsewhere && (
                  <Button variant="ghost" size="sm" onClick={onDeletedElsewhereBack}>
                    {t('catalogBackToList')}
                  </Button>
                )}
                {/* M4 (deep-hunt): a DELETE that 409'd — see
                    `refreshListThenBackToList` (CatalogLayout). */}
                {deleteConflictPending && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onRefreshListThenBack}
                    disabled={formPending}
                  >
                    {t('catalogConflictRefreshList')}
                  </Button>
                )}
              </div>
            )}
            {publishedUrl && (
              <a
                className="inline-flex shrink-0 items-center gap-1 text-[13px] font-semibold text-primary hover:underline"
                href={publishedUrl}
                target="_blank"
                rel="noreferrer"
              >
                {t('catalogOpenPage')}
                <ExternalLink className="size-4" />
              </a>
            )}
          </div>
        )}
      </div>

      {/* M7 (deep-hunt): a client already IN the product form (adding their
          first product with zero categories, or wanting another one) needs a
          way to the categories screen short of abandoning the form. A2: это
          hash-навигация — H1 dirty-confirm спрашивает route-guard
          (use-route.ts). Ревью Task 6: только когда у коллекции ЕСТЬ
          категории (hasCategories выше) — у плоской (блог) кнопка обещала бы
          несуществующий экран. */}
      {hasCategories && (
        <Button
          type="button"
          variant="ghost"
          className="mb-2.5 mt-1"
          onClick={() => navigate({ kind: 'catalog-categories', collection: collectionName })}
        >
          {t('catalogEditCategories')}
        </Button>
      )}

      {sections.main.length > 0 && (
        <section>
          <h3 className={sectionTitleClassName}>{t('catalogSectionMain')}</h3>
          {sections.main.map(renderField)}
        </section>
      )}

      {sections.media.length > 0 && (
        <MediaSection
          itemSchema={itemSchema}
          frontmatter={formFrontmatter}
          savedFrontmatter={savedFormFrontmatter}
          uploadCache={uploadCache}
          onFieldChange={onFieldChange}
          onClearFieldError={onClearFieldError}
          fieldErrors={displayFieldErrors}
        />
      )}

      {sections.props.length > 0 && (
        <section>
          <h3 className={sectionTitleClassName}>{t('catalogSectionProps')}</h3>
          {sections.props.map(renderField)}
        </section>
      )}

      {entryContract?.body.enabled && (
        <section>
          <h3 className={sectionTitleClassName}>{t('catalogSectionDescription')}</h3>
          <div className="my-3 space-y-1.5">
            <Label htmlFor="product-form-body">
              {listContract?.body.label ?? t('catalogBodyLabel')}
            </Label>
            <textarea
              id="product-form-body"
              className={cn(fieldTextareaClassName, 'font-mono text-[12.5px]')}
              rows={10}
              value={formBody}
              onChange={(e) => onBodyChange(e.target.value)}
            />
            <p className="text-micro leading-snug text-muted-foreground">
              {ru.catalogBodyCounter(bodySizeKb)}
            </p>
            {displayFieldErrors['/body'] && (
              <p className="text-xs text-status-error">{displayFieldErrors['/body']}</p>
            )}
          </div>
        </section>
      )}

      {sections.seo.length > 0 && (
        // Спека D3: SEO свёрнута по умолчанию — <details> без `open`.
        <details className="mt-[22px]">
          <summary className={cn(sectionTitleClassName, 'cursor-pointer list-inside')}>
            {t('catalogSectionSeo')}
          </summary>
          {/* §5.13: аббревиатура «SEO» остаётся заголовком (её и в русских
              интерфейсах пишут так), но сама по себе она клиенту-мебельщику
              не говорит ничего — строка ниже отвечает на «а что тут?». */}
          <p className="mb-1 text-micro leading-snug text-muted-foreground">
            {t('catalogSectionSeoHint')}
          </p>
          {sections.seo.map(renderField)}
        </details>
      )}

      {sections.other.length > 0 && (
        <section>
          <h3 className={sectionTitleClassName}>{t('catalogSectionOther')}</h3>
          {sections.other.map(renderField)}
        </section>
      )}

      {/* F-5 (deep-hunt): a deleted-elsewhere record has nothing left to
          delete — Delete stayed clickable and would just 404 again. Hidden
          entirely rather than disabled-with-title: the "К списку" button in
          the status row above is already the one and only action this state
          offers. */}
      {editingSlug !== null && !confirmingDelete && !deletedElsewhere && (
        <Button
          variant="destructive"
          className="mt-6"
          onClick={() => onConfirmingDeleteChange(true)}
          disabled={formPending}
        >
          {t('catalogDelete')}
        </Button>
      )}
      {confirmingDelete && (
        <div className={catalogConfirmClassName}>
          <p className="mb-2.5 text-sm">{t('catalogDeleteConfirm')}</p>
          <div className="flex gap-2">
            <Button onClick={onDelete} disabled={formPending}>
              {t('catalogDelete')}
            </Button>
            <Button
              variant="outline"
              onClick={() => onConfirmingDeleteChange(false)}
              disabled={formPending}
            >
              {t('catalogCancel')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Заголовок секции формы товара — общий для «Основное»/«Медиа» (передан
 *  внутрь `MediaSection` ниже)/«Цена и свойства»/«SEO»/«Прочее» (спека D3:
 *  секции — заголовки-разделители, не табы). */
const sectionTitleClassName =
  'mt-[22px] mb-1 border-b border-border pb-1 text-xs font-semibold uppercase tracking-wide text-foreground/60';

/**
 * Секция «Медиа» — ЕДИНСТВЕННОЕ место формы, где рендерятся image-поля
 * (одиночные `format:'image'` и массивы `items.format:'image'`; отбор — в
 * lib/form-sections.ts `isMediaField`). С A4 это медиа-полосы
 * (MediaLanes.tsx: сортировщик-паттерн + DnD + пачечная загрузка), а не
 * FieldInput-ветки; сами полосы MediaLanes строит из itemSchema теми же
 * критериями, что isMediaField отправил поля сюда, — набор совпадает по
 * построению. Ветки SchemaForm для НЕ-товарных форм (Editor, категории)
 * этим не затронуты.
 */
function MediaSection({
  itemSchema,
  frontmatter,
  savedFrontmatter,
  uploadCache,
  onFieldChange,
  onClearFieldError,
  fieldErrors,
}: {
  itemSchema: JsonSchemaDef;
  frontmatter: Record<string, unknown>;
  savedFrontmatter: Record<string, unknown>;
  uploadCache: UploadCache;
  onFieldChange: (fieldPath: string, value: unknown) => void;
  onClearFieldError: (path: string) => void;
  fieldErrors: Record<string, string>;
}) {
  return (
    <section>
      <h3 className={sectionTitleClassName}>{t('catalogSectionMedia')}</h3>
      <MediaLanes
        itemSchema={itemSchema}
        frontmatter={frontmatter}
        savedFrontmatter={savedFrontmatter}
        uploadCache={uploadCache}
        onFieldChange={onFieldChange}
        onClearFieldError={onClearFieldError}
        fieldErrors={fieldErrors}
      />
    </section>
  );
}
