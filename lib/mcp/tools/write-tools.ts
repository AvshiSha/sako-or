import 'server-only'

import { revalidatePath } from 'next/cache'

import {
  BLOG_WRITABLE_FIELDS,
  CATEGORY_WRITABLE_FIELDS,
} from '@/lib/mcp/field-allowlist'
import { resolveFieldPatches } from '@/lib/mcp/field-patch'
import {
  categoryContext,
  describeCategory,
  indexCategories,
} from '@/lib/mcp/category-tree'
import {
  McpValidationError,
  parseFieldPayload,
  validateReadyToPublish,
  validateSlug,
  type ProductCollectionSelection,
} from '@/lib/mcp/validation'
import {
  CollectionResolutionError,
  DEFAULT_MAX_PRODUCTS,
  countCollectionProducts,
  resolveProductCollection,
} from '@/lib/server/blog-collection'
import type { RelatedProductsCarouselConfig } from '@/lib/firebase'
import { getIssuer } from '@/lib/mcp/oauth/config'
import { changedFieldNames, recordAudit, snapshotArticleRevision } from '@/lib/mcp/audit'
import { consumeUpload } from '@/lib/mcp/rate-limit'
import { importArticleImage } from '@/lib/mcp/image-import'
import {
  articlePublicUrl,
  articlePublicUrls,
  categoryPublicUrl,
  categoryRevalidationPaths,
} from '@/lib/mcp/urls'
import type { McpToolResult } from '@/lib/mcp/responses'
import type { McpAuthContext } from '@/lib/mcp/auth'
import { parseScheduleTime } from '@/lib/blog-schedule'
import {
  createArticleAdmin,
  findArticleBySlugAdmin,
  findArticleBySourceRefAdmin,
  getArticleAdmin,
  getArticleRawAdmin,
  setArticleScheduleAdmin,
  updateArticleFieldsAdmin,
} from '@/lib/server/blog-mutations'
import {
  getCategoryRawAdmin,
  listCategoriesAdmin,
  toIsoString,
  updateCategorySeoAdmin,
} from '@/lib/server/category-seo-mutations'

/**
 * The five write tools.
 *
 * Every one of them follows the same order, and the order is the security
 * model: allowlist the fields, validate and sanitize the values, check the
 * conflict token, write, then audit. Nothing writes before the allowlist check,
 * and nothing returns success before the audit entry is queued.
 */

interface ToolContext {
  auth: McpAuthContext
  requestId: string
}

// ── productCollection → relatedProductsCarousel ────────────────────────────

/**
 * Turn the caller's `productCollection` into the config the storefront reads.
 *
 * Mutates `fields` in place: the tool-level name is removed and the stored
 * field takes its place, so everything downstream -- the Firestore write, the
 * revision snapshot, `changedFieldNames` -- sees the real document shape and
 * the audit log records `relatedProductsCarousel`, which is what actually
 * changed.
 *
 * `current` is the article's existing config. It is merged rather than
 * replaced because `relatedProductsCarousel` is one Firestore field: writing
 * it at all rewrites the whole object, so an update that only names a
 * collection would otherwise silently reset `maxProducts` to the default and
 * `mode` to 'random'. Partial-update behaviour has to hold *inside* the object
 * as well as across the document.
 */
async function materializeProductCollection(
  fields: Record<string, unknown>,
  current: RelatedProductsCarouselConfig | undefined
): Promise<{ warnings: string[]; summary: unknown }> {
  if (!('productCollection' in fields)) return { warnings: [], summary: undefined }

  const selection = fields.productCollection as ProductCollectionSelection | null
  delete fields.productCollection

  // Whatever the storefront was told to do with the selection is preserved.
  // Only 'random' is implemented today (see lib/blog-related-products.ts), but
  // reading it back rather than hardcoding it means this stays correct the day
  // another mode ships and somebody sets it in the admin panel.
  const mode = current?.mode ?? 'random'

  if (selection === null) {
    fields.relatedProductsCarousel = {
      enabled: false,
      mode,
      categoryIds: [],
      maxProducts: current?.maxProducts && current.maxProducts > 0
        ? current.maxProducts
        : DEFAULT_MAX_PRODUCTS,
    } satisfies RelatedProductsCarouselConfig

    return {
      warnings: [],
      summary: {
        productCollection: null,
        collectionNote:
          'The product section was removed from this article. No product, price, stock ' +
          'level or collection membership was changed — only this article stopped pointing ' +
          'at a collection.',
      },
    }
  }

  let resolved
  try {
    resolved = await resolveProductCollection(selection.collectionId)
  } catch (error) {
    if (error instanceof CollectionResolutionError) {
      throw new McpValidationError(
        error.reason === 'not_found' ? 'NOT_FOUND' : 'VALIDATION_FAILED',
        [error.message]
      )
    }
    throw error
  }

  const maxProducts =
    selection.maxProducts ??
    (current?.maxProducts && current.maxProducts > 0 ? current.maxProducts : DEFAULT_MAX_PRODUCTS)

  fields.relatedProductsCarousel = {
    enabled: true,
    mode,
    categoryIds: resolved.categoryIds,
    maxProducts,
  } satisfies RelatedProductsCarouselConfig

  // Counted after resolution, not before: an empty collection is a legitimate
  // thing to point at (the editor may be publishing ahead of a drop), so this
  // is a warning rather than a refusal. It is still worth saying, because a
  // section that renders nothing is otherwise indistinguishable from a
  // selection that did not save.
  const { count, capped } = await countCollectionProducts(resolved.categoryIds)
  const warnings =
    count === 0
      ? [
          `"${resolved.breadcrumb.en}" currently has no products that are live on the site, so ` +
            'the article will render no product section until it does. The association was ' +
            'saved regardless.',
        ]
      : []

  return {
    warnings,
    summary: {
      productCollection: {
        collectionId: resolved.collectionId,
        path: resolved.path,
        title: resolved.title,
        breadcrumb: resolved.breadcrumb,
        urls: resolved.urls,
        maxProducts,
      },
      liveProducts: capped ? `${count}+` : count,
      collectionNote:
        'One association serves both languages. The section shows up to ' +
        `${maxProducts} products, with names and prices rendered in the visitor's locale.`,
    },
  }
}

// ── create_blog_draft ──────────────────────────────────────────────────────

export async function createBlogDraft(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<McpToolResult> {
  const { fields: rawFields, sourceRef, slug: rawSlug } = splitCreateInput(input)

  const slug = validateSlug(rawSlug)
  const { fields: patched, warnings } = parseFieldPayload(
    rawFields,
    BLOG_WRITABLE_FIELDS,
    'create_blog_draft',
    getIssuer()
  )

  // A create has nothing to merge against, so the patches are resolved here
  // against an empty document: a language the caller did not supply becomes ''
  // in the new article, which is the shape createArticleAdmin seeds anyway.
  // Resolving before the completeness check matters too -- validateReadyToPublish
  // reads field values, and a patch is not one.
  const fields = resolveFieldPatches({}, patched, { deleteWhenEmpty: false }).writes

  // Idempotency, before anything is written. A retried import -- which is the
  // normal case when a tool call times out on the client but succeeded here --
  // must find its own earlier article rather than create a second one.
  if (sourceRef) {
    const existing = await findArticleBySourceRefAdmin(sourceRef)
    if (existing) {
      return {
        ok: true,
        created: false,
        contentId: existing.id,
        contentType: 'blog_article',
        status: existing.status,
        url: articlePublicUrl(existing.slug),
        updatedAt: existing.updatedAt,
        warnings: [
          ...warnings,
          `An article already exists for sourceRef "${sourceRef}" (slug "${existing.slug}"). ` +
            'Nothing was created. Use update_blog_content to change it.',
        ],
        data: { slug: existing.slug },
      }
    }
  }

  const slugTaken = await findArticleBySlugAdmin(slug)
  if (slugTaken) {
    throw new McpValidationError('CONFLICT', [
      `The slug "${slug}" is already used by article ${slugTaken.id}. ` +
        'Choose a different slug, or update that article instead.',
    ])
  }

  // After the slug/sourceRef checks, so a create that is going to be refused
  // for a duplicate slug does not first spend two Firestore reads resolving a
  // collection it will never store.
  const collection = await materializeProductCollection(fields, undefined)

  const id = await createArticleAdmin({
    slug,
    fields,
    sourceRef,
    actor: ctx.auth.email,
  })

  await recordAudit({
    action: 'create_blog_draft',
    contentType: 'blog_article',
    contentId: id,
    actor: ctx.auth.email,
    changedFields: ['slug', ...Object.keys(fields)].sort(),
    via: 'mcp',
    requestId: ctx.requestId,
    statusTo: 'draft',
  })

  const created = await getArticleAdmin(id)

  const missing = validateReadyToPublish({ slug, ...fields })

  return {
    ok: true,
    created: true,
    contentId: id,
    contentType: 'blog_article',
    status: 'draft',
    url: articlePublicUrl(slug),
    updatedAt: created?.updatedAt,
    warnings: [
      ...warnings,
      ...collection.warnings,
      ...(missing.length > 0
        ? [
            'Still needed before this can be scheduled: ' + missing.join(' '),
          ]
        : []),
    ],
    data: {
      slug,
      urls: articlePublicUrls(slug),
      ...(collection.summary ?? {}),
      note: 'The draft is private. It is not on the site, in the sitemap, or reachable by URL.',
    },
  }
}

/**
 * Pull the three non-field arguments out of a create payload.
 *
 * `sourceRef` and `slug` are arguments *about* the article rather than fields
 * *of* it, so they are removed before the allowlist check -- otherwise every
 * create would be rejected for sending fields that are not in
 * BLOG_WRITABLE_FIELDS.
 */
function splitCreateInput(input: Record<string, unknown>): {
  fields: Record<string, unknown>
  sourceRef?: string
  slug: unknown
} {
  const { sourceRef, slug, ...fields } = input

  if (sourceRef !== undefined && (typeof sourceRef !== 'string' || sourceRef.length > 300)) {
    throw new McpValidationError('INVALID_REQUEST', [
      'sourceRef must be a string of at most 300 characters, such as a Google Drive file id.',
    ])
  }

  return {
    fields,
    sourceRef: typeof sourceRef === 'string' && sourceRef.trim() ? sourceRef.trim() : undefined,
    slug,
  }
}

// ── update_blog_content ────────────────────────────────────────────────────

export async function updateBlogContent(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<McpToolResult> {
  const { id, expectedUpdatedAt, ...rawFields } = input

  if (typeof id !== 'string' || !id.trim()) {
    throw new McpValidationError('INVALID_REQUEST', ['id is required.'])
  }
  if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt.trim()) {
    throw new McpValidationError('INVALID_REQUEST', [
      'expectedUpdatedAt is required. Read the article with get_content first and pass back ' +
        'its updatedAt value, so a concurrent edit is detected instead of overwritten.',
    ])
  }
  if (Object.keys(rawFields).length === 0) {
    throw new McpValidationError('INVALID_REQUEST', ['No fields to update were supplied.'])
  }

  const { fields, warnings } = parseFieldPayload(
    rawFields,
    BLOG_WRITABLE_FIELDS,
    'update_blog_content',
    getIssuer()
  )

  // A slug change moves a live URL. Refusing it on a published article is not
  // a technical limit -- it is that redirecting the old URL is a decision with
  // SEO consequences, and this integration has no way to create a redirect.
  const current = await getArticleAdmin(id.trim())
  if (!current) {
    throw new McpValidationError('NOT_FOUND', [`No blog article with id "${id}".`])
  }
  if (
    typeof fields.slug === 'string' &&
    fields.slug !== current.slug &&
    current.status === 'published'
  ) {
    throw new McpValidationError('FORBIDDEN', [
      `This article is published at "${articlePublicUrl(current.slug)}". Changing its slug ` +
        'would break that URL with no redirect. Change it in the admin panel if that is intended.',
    ])
  }
  if (typeof fields.slug === 'string' && fields.slug !== current.slug) {
    const taken = await findArticleBySlugAdmin(fields.slug, id.trim())
    if (taken) {
      throw new McpValidationError('CONFLICT', [
        `The slug "${fields.slug}" is already used by article ${taken.id}.`,
      ])
    }
  }

  // Resolved against the article's *current* config, so naming a collection
  // without naming maxProducts keeps the count the editor already chose.
  const collection = await materializeProductCollection(
    fields,
    current.relatedProductsCarousel
  )

  const before = await getArticleRawAdmin(id.trim())

  const outcome = await updateArticleFieldsAdmin(id.trim(), fields, {
    expectedUpdatedAt: expectedUpdatedAt.trim(),
    actor: ctx.auth.email,
  })

  if (!outcome.ok) {
    if (outcome.reason === 'not_found') {
      throw new McpValidationError('NOT_FOUND', [`No blog article with id "${id}".`])
    }
    return {
      ok: false,
      errorCode: 'CONFLICT',
      contentId: id.trim(),
      contentType: 'blog_article',
      updatedAt: outcome.currentUpdatedAt,
      errors: [
        'This article changed since you read it, so nothing was written. Somebody edited it in ' +
          'the admin panel, or an earlier call of yours succeeded.',
      ],
    }
  }

  if (before) {
    await snapshotArticleRevision(id.trim(), before, {
      actor: ctx.auth.email,
      requestId: ctx.requestId,
      via: 'mcp',
    })
  }

  await recordAudit({
    action: 'update_blog_content',
    contentType: 'blog_article',
    contentId: id.trim(),
    actor: ctx.auth.email,
    changedFields: changedFieldNames(before, outcome.auditShape ?? fields),
    via: 'mcp',
    requestId: ctx.requestId,
  })

  const slug = typeof fields.slug === 'string' ? fields.slug : current.slug

  return {
    ok: true,
    contentId: id.trim(),
    contentType: 'blog_article',
    status: current.status,
    url: articlePublicUrl(slug),
    updatedAt: outcome.updatedAt,
    warnings: [...warnings, ...collection.warnings, ...(outcome.warnings ?? [])],
    data: {
      updatedFields: Object.keys(outcome.saved ?? fields).sort(),
      // The merged values, so a one-language call can be seen to have kept the
      // other language rather than merely claimed to.
      saved: outcome.saved,
      ...(collection.summary ?? {}),
    },
  }
}

// ── update_category_seo ────────────────────────────────────────────────────

export async function updateCategorySeo(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<McpToolResult> {
  const { id, expectedUpdatedAt, ...rawFields } = input

  if (typeof id !== 'string' || !id.trim()) {
    throw new McpValidationError('INVALID_REQUEST', ['id is required.'])
  }
  if (Object.keys(rawFields).length === 0) {
    throw new McpValidationError('INVALID_REQUEST', [
      'No fields to update were supplied. Name at least one of ' +
        `${CATEGORY_WRITABLE_FIELDS.join(', ')}. To clear one, pass null for the field or "" ` +
        'for a single language — omitting it leaves it unchanged.',
    ])
  }

  const { fields, warnings } = parseFieldPayload(
    rawFields,
    CATEGORY_WRITABLE_FIELDS,
    'update_category_seo',
    getIssuer()
  )

  // Existence is checked before the write and reported distinctly from a
  // permission failure: this tool cannot create a category, and a model that
  // guessed an id should be told the id is wrong rather than that it lacks
  // permission.
  const categories = await listCategoriesAdmin()
  const category = categories.find((entry) => entry.id === id.trim())
  if (!category) {
    throw new McpValidationError('NOT_FOUND', [
      `No category with id "${id}". This tool edits existing categories only — it cannot ` +
        'create one. Use search_content to find the right id.',
    ])
  }

  const ancestry = describeCategory(category, indexCategories(categories))
  const before = await getCategoryRawAdmin(id.trim())

  const outcome = await updateCategorySeoAdmin(id.trim(), fields, {
    expectedUpdatedAt:
      typeof expectedUpdatedAt === 'string' && expectedUpdatedAt.trim()
        ? expectedUpdatedAt.trim()
        : undefined,
    actor: ctx.auth.email,
  })

  if (!outcome.ok) {
    if (outcome.reason === 'not_found') {
      throw new McpValidationError('NOT_FOUND', [`No category with id "${id}".`])
    }
    return {
      ok: false,
      errorCode: 'CONFLICT',
      contentId: id.trim(),
      contentType: 'category',
      updatedAt: outcome.currentUpdatedAt,
      errors: [
        'This category changed since you read it, so nothing was written. Somebody edited it ' +
          'in the admin panel, or an earlier call of yours succeeded. Re-read it with ' +
          'get_content, merge your change into what is there now, and retry.',
      ],
    }
  }

  await recordAudit({
    action: 'update_category_seo',
    contentType: 'category',
    contentId: id.trim(),
    actor: ctx.auth.email,
    changedFields: changedFieldNames(before, outcome.auditShape),
    via: 'mcp',
    requestId: ctx.requestId,
  })

  // After the write, and never allowed to fail it: the content is committed by
  // this point and a cache flush that throws must not turn a saved edit into an
  // error the caller will retry.
  const revalidated = revalidateCategory(ancestry.path)

  return {
    ok: true,
    contentId: id.trim(),
    contentType: 'category',
    url: categoryPublicUrl(ancestry.path),
    updatedAt: outcome.updatedAt,
    warnings: [
      ...warnings,
      ...outcome.warnings,
      ...(ancestry.hasLivePage
        ? []
        : [
            `This category (or its ancestor "${ancestry.blockedBy}") is disabled, so ` +
              `${categoryPublicUrl(ancestry.path)} does not serve a page. The text was saved and ` +
              'will apply as soon as somebody enables it in the admin panel.',
          ]),
    ],
    data: {
      updatedFields: Object.keys(outcome.saved).sort(),
      clearedFields: outcome.cleared.sort(),
      // The values as stored, read back out of the merge rather than re-queried:
      // this is what the page will render, including the language the call did
      // not mention.
      saved: outcome.saved,
      category: categoryContext(ancestry),
      revalidated,
      note:
        'Only the fields named above changed; every other field, and the language you did not ' +
        'supply, is exactly as it was. Category structure, visibility, ordering and product ' +
        'assignments are not reachable through this tool and were not touched.',
    },
  }
}

/**
 * Flush the two collection URLs for a category.
 *
 * Mirrors what the admin form does through /api/admin/revalidate. The
 * navigation tag is deliberately *not* flushed: the nav is built from category
 * names, levels and order, none of which this tool can change, so purging it
 * would be a site-wide cache eviction in response to an edit that cannot affect
 * it.
 */
function revalidateCategory(path: string): string[] {
  const paths = categoryRevalidationPaths(path)
  for (const target of paths) {
    try {
      revalidatePath(target)
    } catch (error) {
      console.error('[MCP] revalidatePath failed for', target, error)
    }
  }
  return paths
}

// ── upload_article_image ───────────────────────────────────────────────────

export async function uploadArticleImage(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<McpToolResult> {
  if (!consumeUpload(ctx.auth.email)) {
    throw new McpValidationError('RATE_LIMITED', [
      'Too many uploads in the last minute. Wait and retry.',
    ])
  }

  const altHe = typeof input.altHe === 'string' ? input.altHe.trim() : ''
  const altEn = typeof input.altEn === 'string' ? input.altEn.trim() : ''

  // Alt text is mandatory rather than optional. These images go on pages
  // published specifically to be found, and an image with no alt text is both
  // an accessibility defect and a wasted SEO signal. Requiring it at upload
  // time is the only point where the person who knows what the image shows is
  // still in the loop.
  if (!altHe || !altEn) {
    throw new McpValidationError('INVALID_REQUEST', [
      'altHe and altEn are both required: describe what the image shows, in Hebrew and English.',
    ])
  }
  if (altHe.length > 300 || altEn.length > 300) {
    throw new McpValidationError('INVALID_REQUEST', [
      'Alt text must be at most 300 characters.',
    ])
  }

  const purpose = input.purpose === 'inline' ? 'inline' : 'editorial'
  const fit = typeof input.fit === 'string' ? input.fit : 'strict'

  if (!['strict', 'cover'].includes(fit)) {
    throw new McpValidationError('INVALID_REQUEST', [
      'fit must be "strict" (refuse a source that is the wrong shape) or "cover" ' +
        '(take the centre crop). It only applies to editorial images.',
    ])
  }

  const imported = await importArticleImage({
    imageBase64: typeof input.imageBase64 === 'string' ? input.imageBase64 : undefined,
    mimeType: typeof input.mimeType === 'string' ? input.mimeType : undefined,
    sourceUrl: typeof input.sourceUrl === 'string' ? input.sourceUrl : undefined,
    purpose,
    allowCrop: fit === 'cover',
  })

  await recordAudit({
    action: 'upload_article_image',
    contentType: 'image',
    contentId: imported.storagePath,
    actor: ctx.auth.email,
    changedFields: [],
    via: 'mcp',
    requestId: ctx.requestId,
  })

  return {
    ok: true,
    contentType: 'image',
    contentId: imported.storagePath,
    url: imported.url,
    warnings: [
      ...imported.warnings,
      ...(imported.reused
        ? ['This exact image was already stored; the existing copy was reused.']
        : []),
    ],
    data: {
      storagePath: imported.storagePath,
      url: imported.url,
      contentType: imported.contentType,
      bytes: imported.bytes,
      // Measured off the stored object, not assumed from the request. This is
      // the number lib/seo.ts declares as og:image:width, so it has to be the
      // truth about the asset rather than the size that was asked for.
      width: imported.width,
      height: imported.height,
      purpose,
      ...(imported.resized
        ? { sourceDimensions: `${imported.source.width}x${imported.source.height}` }
        : {}),
      alt: { he: altHe, en: altEn },
      usage:
        purpose === 'editorial'
          ? `Stored at ${imported.width}x${imported.height}. Pass this url as featuredImage ` +
            '(with featuredImageAlt set to the alt text above) or as ogImage.'
          : `Stored at ${imported.width}x${imported.height}. Use it in an <img src> inside ` +
            'the article content.',
    },
  }
}

// ── schedule_blog_post / unschedule_blog_post ──────────────────────────────

export async function scheduleBlogPost(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<McpToolResult> {
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const publishAt = typeof input.publishAt === 'string' ? input.publishAt : ''
  const expectedUpdatedAt =
    typeof input.expectedUpdatedAt === 'string' ? input.expectedUpdatedAt.trim() : undefined

  if (!id) throw new McpValidationError('INVALID_REQUEST', ['id is required.'])

  const parsed = parseScheduleTime(publishAt)
  if (!parsed.ok) {
    throw new McpValidationError('INVALID_REQUEST', [parsed.error])
  }

  const article = await getArticleAdmin(id)
  if (!article) {
    throw new McpValidationError('NOT_FOUND', [`No blog article with id "${id}".`])
  }
  if (article.status === 'published') {
    throw new McpValidationError('CONFLICT', [
      'This article is already published. Re-scheduling it would take a live URL down; ' +
        'change it in the admin panel if that is intended.',
    ])
  }

  // Completeness is checked here and not at create time. A draft is allowed to
  // be half-finished; something queued to go live unattended is not, because by
  // the time the cron runs there is nobody to notice a missing meta description.
  const missing = validateReadyToPublish(article)
  if (missing.length > 0) {
    return {
      ok: false,
      errorCode: 'VALIDATION_FAILED',
      contentId: id,
      contentType: 'blog_article',
      status: article.status,
      updatedAt: article.updatedAt,
      errors: [
        'This article is not ready to publish, so it was not scheduled:',
        ...missing,
      ],
    }
  }

  const outcome = await setArticleScheduleAdmin(
    id,
    { status: 'scheduled', publishedAt: parsed.publishAtUtc },
    { expectedUpdatedAt, actor: ctx.auth.email }
  )

  if (!outcome.ok) {
    if (outcome.reason === 'not_found') {
      throw new McpValidationError('NOT_FOUND', [`No blog article with id "${id}".`])
    }
    return {
      ok: false,
      errorCode: 'CONFLICT',
      contentId: id,
      contentType: 'blog_article',
      updatedAt: outcome.currentUpdatedAt,
      errors: ['This article changed since you read it, so it was not scheduled.'],
    }
  }

  await recordAudit({
    action: 'schedule_blog_post',
    contentType: 'blog_article',
    contentId: id,
    actor: ctx.auth.email,
    changedFields: ['status', 'publishedAt'],
    via: 'mcp',
    requestId: ctx.requestId,
    statusFrom: outcome.statusFrom,
    statusTo: 'scheduled',
  })

  return {
    ok: true,
    contentId: id,
    contentType: 'blog_article',
    status: 'scheduled',
    publishAt: parsed.publishAtUtc,
    url: articlePublicUrl(article.slug),
    updatedAt: outcome.updatedAt,
    warnings: parsed.wasInPast
      ? [
          'The time you gave is in the past, so this will publish at the next scheduled check ' +
            '(within 15 minutes) rather than immediately.',
        ]
      : [],
    data: {
      urls: articlePublicUrls(article.slug),
      note:
        'The article is queued, not live. It becomes reachable at its scheduled time. ' +
        'Whether and when Google indexes it is separate and not controlled here.',
    },
  }
}

export async function unscheduleBlogPost(
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<McpToolResult> {
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!id) throw new McpValidationError('INVALID_REQUEST', ['id is required.'])

  const article = await getArticleAdmin(id)
  if (!article) {
    throw new McpValidationError('NOT_FOUND', [`No blog article with id "${id}".`])
  }
  if (article.status === 'published') {
    throw new McpValidationError('FORBIDDEN', [
      'This article is already published. Unpublishing a live URL is not something this ' +
        'integration can do; use the admin panel.',
    ])
  }
  if (article.status === 'draft') {
    return {
      ok: true,
      contentId: id,
      contentType: 'blog_article',
      status: 'draft',
      updatedAt: article.updatedAt,
      warnings: ['This article was already a draft; nothing changed.'],
    }
  }

  const outcome = await setArticleScheduleAdmin(
    id,
    { status: 'draft' },
    { actor: ctx.auth.email }
  )

  if (!outcome.ok) {
    throw new McpValidationError('CONFLICT', [
      'This article changed since you read it, so it was not unscheduled.',
    ])
  }

  await recordAudit({
    action: 'unschedule_blog_post',
    contentType: 'blog_article',
    contentId: id,
    actor: ctx.auth.email,
    changedFields: ['status'],
    via: 'mcp',
    requestId: ctx.requestId,
    statusFrom: outcome.statusFrom,
    statusTo: 'draft',
  })

  return {
    ok: true,
    contentId: id,
    contentType: 'blog_article',
    status: 'draft',
    updatedAt: outcome.updatedAt,
    data: { note: 'Back to a private draft. It will not publish until scheduled again.' },
  }
}

/** Re-exported so the route file has one import for every handler. */
export { toIsoString }
