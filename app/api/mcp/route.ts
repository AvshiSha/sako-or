import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createMcpHandler, withMcpAuth } from 'mcp-handler'
import { z } from 'zod4'

import {
  requireAuthContext,
  requireWriteScope,
  verifyMcpToken,
  type McpAuthContext,
} from '@/lib/mcp/auth'
import { BLOG_IMAGE_HEIGHT, BLOG_IMAGE_WIDTH } from '@/lib/blog-image-spec'
import { MCP_PATHS, getIssuer } from '@/lib/mcp/oauth/config'
import { consumeToolCall } from '@/lib/mcp/rate-limit'
import { runTool, type McpToolResult } from '@/lib/mcp/responses'
import {
  MAX_CAROUSEL_PRODUCTS,
  MIN_CAROUSEL_PRODUCTS,
  McpValidationError,
} from '@/lib/mcp/validation'
import { getContent, listCollections, searchContent } from '@/lib/mcp/tools/read-tools'
import {
  createBlogDraft,
  scheduleBlogPost,
  unscheduleBlogPost,
  updateBlogContent,
  updateCategorySeo,
  uploadArticleImage,
} from '@/lib/mcp/tools/write-tools'
import { isMcpEnabled } from '@/lib/server/content-role'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
/** Image imports fetch and store megabytes; the default 10s is not enough. */
export const maxDuration = 60

/**
 * The MCP endpoint for the SEO content workflow.
 *
 * Streamable HTTP, stateless -- mcp-handler v2 serves the 2026-07-28 protocol
 * natively with no session store, which is why this needs no Redis.
 *
 * Tool schemas are declared with zod 4 (aliased as `zod4`, since the app itself
 * is on zod 3 and will stay there) because the SDK takes Standard Schema. They
 * are a hint to the model about what to send. Every one of them is validated
 * again inside the handler with the app's own zod 3 and the field allowlists in
 * lib/mcp/field-allowlist.ts -- the declaration is documentation, the handler
 * is the access control, and keeping them in different libraries makes that
 * split impossible to blur.
 *
 * `readOnlyHint` is what makes ChatGPT prompt for confirmation: a tool without
 * it is treated as a write, so only the two read tools carry it. The five write
 * tools are confirmed in the conversation every time, which is ChatGPT's
 * behaviour and cannot be turned off from here.
 */

/**
 * The three field-bearing write tools declare `z.looseObject`, not `z.object`.
 *
 * A plain zod object **strips** keys it does not know, and the SDK validates
 * arguments against the declared schema before the handler sees them. With
 * `z.object` a payload of `{ seoTitle: {...}, status: 'published' }` therefore
 * had `status` removed in transit: the write applied `seoTitle`, the
 * publication gate correctly held, and the call returned `ok: true` with no
 * indication that anything had been dropped. Safe, but a model that asked to
 * publish got a success back.
 *
 * `looseObject` passes unknown keys through to the handler, where
 * `rejectUnknownFields` fails the whole call and names both the offending field
 * and the writable set. The allowlist in lib/mcp/field-allowlist.ts is the
 * access control either way; this is what makes the refusal visible instead of
 * silent.
 */

/** Shared localized-field schema. Both languages optional so one can be filled at a time. */
const localized = z
  .object({
    he: z.string().describe('Hebrew text.').optional(),
    en: z.string().describe('English text.').optional(),
  })
  .describe(
    'A Hebrew/English pair. Supply at least one language — the language you do not name keeps ' +
      'its current value. Pass "" to clear one language.'
  )

/**
 * A localized field that can also be edited one language at a time and cleared.
 *
 * The three states are distinct and the schema has to make all three
 * expressible, because a model will reach for each of them:
 *
 *   - omit the field          -> both languages unchanged
 *   - omit a language key     -> that language unchanged
 *   - `""` or `null` for one  -> clear that language, keep the other
 *   - `null` for the field    -> remove it in both languages
 *
 * `nullable()` on each half is not decoration. Told to clear the English meta
 * title, a model sends `{ en: null }` about as often as `{ en: "" }`, and a
 * schema that accepts only the string reads back as "this field cannot be
 * cleared" rather than "spell it differently".
 */
const editableLocalized = z
  .object({
    he: z.string().nullable().optional().describe('Hebrew text. "" or null clears Hebrew only.'),
    en: z.string().nullable().optional().describe('English text. "" or null clears English only.'),
  })
  .nullable()
  .describe(
    'A Hebrew/English pair. Name only the language you are changing — the other is left ' +
      'exactly as it is. Pass "" or null for one language to clear that language, or null as ' +
      'the whole field to remove it in both. Omit the field entirely to change nothing.'
  )

const BLOG_FIELD_SCHEMA = {
  title: localized.optional().describe('Article headline. Inline markup only (links, emphasis).'),
  excerpt: localized
    .optional()
    .describe('Short summary, plain text. Used as the meta-description fallback and on cards.'),
  content: localized
    .optional()
    .describe(
      'Article body as HTML. Allowed: p, h2, h3, ul/ol/li, a, strong, em, u, blockquote, hr, ' +
        'img, table and YouTube iframes. Anything else is stripped. Hebrew text is kept as-is; ' +
        'do not add dir attributes — the page handles direction.'
    ),
  featuredImage: z
    .string()
    .optional()
    .describe(
      'URL returned by upload_article_image with purpose "editorial". No other host is ' +
        `accepted. The asset is ${BLOG_IMAGE_WIDTH}x${BLOG_IMAGE_HEIGHT}.`
    ),
  featuredImageAlt: localized
    .optional()
    .describe('Alt text for the featured image, in both languages.'),
  seoTitle: localized.optional().describe('Meta title. Aim for 45-60 characters including " | SAKO-OR".'),
  seoDescription: localized.optional().describe('Meta description. Aim for 140-160 characters.'),
  ogTitle: localized.optional().describe('Open Graph title. Defaults to seoTitle when empty.'),
  ogDescription: localized.optional().describe('Open Graph description.'),
  ogImage: z
    .string()
    .optional()
    .describe(
      'Social preview image URL from upload_article_image. Defaults to featuredImage. ' +
        `Stored at ${BLOG_IMAGE_WIDTH}x${BLOG_IMAGE_HEIGHT}, which is what the page declares ` +
        'as og:image:width/height.'
    ),
  canonicalUrl: z
    .string()
    .optional()
    .describe(
      'Only to point this article at another page on this site. Must be a path or a URL on ' +
        'this domain. Pass "" to clear it. Leave unset for a normal article.'
    ),
  // looseObject, for the same reason the three write tools declare one at the
  // top level: a plain z.object STRIPS unknown keys before the handler runs, so
  // a payload of { collectionId, categoryIds } reached the server with
  // `categoryIds` already gone. The association applied, the hand-built chain
  // was correctly not stored -- and the call returned ok:true, telling a caller
  // that had tried to choose the product set itself that it had succeeded.
  // Passing the key through is what lets validateProductCollection refuse the
  // whole call and name it.
  productCollection: z
    .looseObject({
      collectionId: z
        .string()
        .describe('Collection id from list_product_collections. Not the slug from the URL.'),
      maxProducts: z
        .number()
        .int()
        .min(MIN_CAROUSEL_PRODUCTS)
        .max(MAX_CAROUSEL_PRODUCTS)
        .optional()
        .describe('How many cards to show. Omit to keep what the article already uses (8 by default).'),
    })
    .nullable()
    .optional()
    .describe(
      'Which product collection the article\'s product section draws from. ' +
        'Omit to leave the current selection alone, pass an object to set or replace it, ' +
        'or pass null to remove the section. One selection serves both Hebrew and English. ' +
        'This only points the article at a collection that already exists — it cannot create ' +
        'a collection, change which products are in one, or touch a product, price or stock level.'
    ),
}

function mcpDisabled(): NextResponse {
  return new NextResponse(null, { status: 404 })
}

/**
 * Per-call preamble shared by every tool.
 *
 * Rate limited per subject so one client cannot multiply its budget by
 * spreading calls across tools.
 *
 * Everything that can refuse a call -- missing auth context, rate limit, and
 * for a write tool the scope check -- runs *inside* runTool, so a refusal comes
 * back as the same structured envelope as a validation failure. Before this was
 * restructured, requireWriteScope threw outside the wrapper: the SDK caught it
 * and produced a bare error with no `structuredContent` and no errorCode, so a
 * client could read the message but not the machine-readable reason.
 */
function begin(authInfo: Parameters<typeof requireAuthContext>[0], requestId: string) {
  const auth = requireAuthContext(authInfo)
  if (!consumeToolCall(auth.email)) {
    throw new McpValidationError('RATE_LIMITED', [
      'Too many tool calls in the last minute. Wait and retry.',
    ])
  }
  return { auth, requestId }
}

type ToolRunner = (context: { auth: McpAuthContext; requestId: string }) => Promise<McpToolResult>

/** A read tool: auth context plus the rate limit. */
function runReadTool(
  toolName: string,
  authInfo: Parameters<typeof requireAuthContext>[0],
  run: ToolRunner
) {
  const requestId = randomUUID()
  return runTool(toolName, requestId, () => run(begin(authInfo, requestId)))
}

/** A write tool: the same, plus content:write. */
function runWriteTool(
  toolName: string,
  authInfo: Parameters<typeof requireAuthContext>[0],
  run: ToolRunner
) {
  const requestId = randomUUID()
  return runTool(toolName, requestId, () => {
    const context = begin(authInfo, requestId)
    requireWriteScope(context.auth)
    return run(context)
  })
}

const handler = createMcpHandler(
  (server) => {
    // ── Read ───────────────────────────────────────────────────────────────

    server.registerTool(
      'search_content',
      {
        title: 'Search SAKO-OR content',
        description:
          'Search the blog articles and product categories you may edit. This is the only way ' +
          'to discover a contentId — ids are not guessable and are not the slug in the URL.\n\n' +
          'Categories are matched on Hebrew name, English name, either slug, or the full ' +
          'category path — a pasted collection URL works too. Every category result carries its ' +
          'id, hierarchy level (0 category, 1 subcategory, 2 sub-subcategory), parent, full ' +
          'path, breadcrumb in both languages, both public URLs, and which SEO fields already ' +
          'hold copy in which language. Several categories share a name (each outlet page is ' +
          'named after its full-price twin), so choose by breadcrumb or path, never by name.\n\n' +
          'Covers blog articles and categories only; it cannot see products, orders, customers ' +
          'or anything else on the site.',
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.object({
          query: z
            .string()
            .optional()
            .describe(
              'Hebrew or English substring to match against names, slugs and category paths — ' +
                'e.g. "מגפיים", "boots", "women/shoes/boots", or a pasted collection URL. ' +
                'Omit to list everything.'
            ),
          contentTypes: z
            .array(z.enum(['blog_article', 'category']))
            .optional()
            .describe('Narrow the search. Defaults to both.'),
          status: z
            .enum(['draft', 'scheduled', 'published'])
            .optional()
            .describe('Blog articles only.'),
          level: z
            .number()
            .int()
            .optional()
            .describe(
              'Categories only: 0 for top-level categories, 1 for subcategories, 2 for ' +
                'sub-subcategories. Omit for every level.'
            ),
        }),
      },
      async (args, ctx) => {
        return runReadTool('search_content', ctx.http?.authInfo, () =>
          searchContent(args as Record<string, unknown>)
        )
      }
    )

    server.registerTool(
      'get_content',
      {
        title: 'Get SAKO-OR content',
        description:
          'Read the editable fields of one blog article or category, plus its updatedAt. ' +
          'Always call this before an update: updatedAt is the conflict token that ' +
          'update_blog_content requires and update_category_seo accepts, and it is how a ' +
          'concurrent edit by a human gets detected instead of silently overwritten.\n\n' +
          'For a category the response carries the complete editable SEO surface, not just the ' +
          'fields that happen to be filled: every writable field with its current Hebrew and ' +
          'English value (null where nothing has been written), what it renders as, what the ' +
          'page falls back to once it is cleared, and the rules for changing or clearing one ' +
          'language without touching the other. It also carries the hierarchy — level, parent, ' +
          'full path, breadcrumb, both public URLs — and whether the category is enabled, i.e. ' +
          'whether that URL serves a page at all.\n\n' +
          'For an article the response also carries productCollection — the collection its ' +
          'product section draws from, or null when it has none.',
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.object({
          contentType: z.enum(['blog_article', 'category']),
          contentId: z.string().describe('Id from search_content.'),
        }),
      },
      async (args, ctx) => {
        return runReadTool('get_content', ctx.http?.authInfo, () =>
          getContent(args as Record<string, unknown>)
        )
      }
    )

    server.registerTool(
      'list_product_collections',
      {
        title: 'List product collections',
        description:
          'List the product collections a blog article can point its product section at, with ' +
          'each one\'s id, Hebrew and English names, public URLs and how many products are ' +
          'currently live in it. This is the only way to discover a collectionId — it is not ' +
          'the slug in the collection URL. Returns counts only: no product name, price, stock ' +
          'level or image is reachable here or anywhere else in this integration.',
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.object({
          query: z
            .string()
            .optional()
            .describe('Hebrew or English substring to match against names and paths, e.g. "מגפיים" or "boots".'),
          includeProductCounts: z
            .boolean()
            .optional()
            .describe('Defaults to true. Set false for a faster list when the count does not matter.'),
        }),
      },
      async (args, ctx) => {
        return runReadTool('list_product_collections', ctx.http?.authInfo, () =>
          listCollections(args as Record<string, unknown>)
        )
      }
    )

    // ── Write ──────────────────────────────────────────────────────────────

    server.registerTool(
      'create_blog_draft',
      {
        title: 'Create a blog draft',
        description:
          'Create a new article as a private draft. It is not on the site, not in the sitemap ' +
          'and not reachable by URL until it is scheduled and its time arrives. ' +
          'Pass sourceRef (for example the Google Drive file id) so re-running an import ' +
          'returns the same article instead of creating a duplicate.',
        annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
        inputSchema: z.looseObject({
          slug: z
            .string()
            .describe(
              'URL segment: lowercase a-z, digits, single hyphens. Required and not derivable ' +
                'from a Hebrew title — choose a transliterated or English slug.'
            ),
          sourceRef: z
            .string()
            .optional()
            .describe('Stable reference to the source document. Makes retries safe.'),
          ...BLOG_FIELD_SCHEMA,
        }),
      },
      async (args, ctx) => {
        return runWriteTool('create_blog_draft', ctx.http?.authInfo, (context) =>
          createBlogDraft(args as Record<string, unknown>, context)
        )
      }
    )

    server.registerTool(
      'update_blog_content',
      {
        title: 'Update blog article fields',
        description:
          'Change specified fields of an article. Only the fields you pass are touched, and ' +
          'within a localized field only the languages you pass — { "seoTitle": { "he": "..." } } ' +
          'leaves the English meta title alone. Everything else is left alone, including its ' +
          'product collection, which keeps its current value unless you pass productCollection ' +
          'explicitly. ' +
          'Requires expectedUpdatedAt from get_content. ' +
          'This tool cannot change publication status — use schedule_blog_post for that.',
        annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
        inputSchema: z.looseObject({
          id: z.string(),
          expectedUpdatedAt: z
            .string()
            .describe('The updatedAt value from get_content. A mismatch aborts the write.'),
          slug: z
            .string()
            .optional()
            .describe('Changing the slug of a published article is refused — it would break a live URL.'),
          ...BLOG_FIELD_SCHEMA,
        }),
      },
      async (args, ctx) => {
        return runWriteTool('update_blog_content', ctx.http?.authInfo, (context) =>
          updateBlogContent(args as Record<string, unknown>, context)
        )
      }
    )

    server.registerTool(
      'update_category_seo',
      {
        title: 'Add, edit or clear category SEO content',
        description:
          'Write the SEO and editorial content of an existing product category at any level — ' +
          'category, subcategory or sub-subcategory. Covers every SEO field the admin panel ' +
          'exposes: pageHeading (the H1), seoTitle, seoDescription, contentTitle, seoContent, ' +
          'description and image.\n\n' +
          'Partial in both directions. Only the fields you name change, and within a field only ' +
          'the languages you name change: { "seoTitle": { "he": "..." } } rewrites the Hebrew ' +
          'meta title and leaves the English one untouched. To clear, pass "" or null for one ' +
          'language, or null as the whole field to remove it in both — a field with no text left ' +
          'in either language is removed from the category, which is what the admin panel does. ' +
          'Omitting a field or a language never changes it.\n\n' +
          'Call get_content first: it returns every editable field, its current value in both ' +
          'languages, what each one does on the page, what the page falls back to once it is ' +
          'cleared, and the updatedAt to pass back as expectedUpdatedAt. The response reports ' +
          'the saved values, which fields were cleared, and the new updatedAt.\n\n' +
          'Cannot create or delete a category, and cannot change its structure, visibility, ' +
          'ordering, slug, name, level, parent or product assignments — those fields are ' +
          'rejected by name.',
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
        inputSchema: z.looseObject({
          id: z.string().describe('Category id from search_content or get_content. Not the slug.'),
          expectedUpdatedAt: z
            .string()
            .optional()
            .describe(
              'The updatedAt from get_content. Optional, but pass it: with it, an edit somebody ' +
                'made in the admin panel since you read the category aborts the write with ' +
                'CONFLICT instead of being overwritten.'
            ),
          pageHeading: editableLocalized
            .optional()
            .describe(
              'The visible H1 of the collection page, overriding the heading composed from the ' +
                'category name. Plain text. Cleared, the composed heading returns ' +
                '("מגפיים לנשים") — which is also what the <title> falls back to when seoTitle ' +
                'is empty.'
            ),
          seoTitle: editableLocalized
            .optional()
            .describe(
              'Meta title (<title> and og:title). Aim for 45-60 characters including the ' +
                '" | SAKO-OR" suffix the site appends. Cleared, it falls back to the page ' +
                'heading plus that suffix.'
            ),
          seoDescription: editableLocalized
            .optional()
            .describe(
              'Meta description and og:description. Aim for 140-160 characters. Cleared, it ' +
                'falls back to `description` in the same language, then to a sentence composed ' +
                'from the heading. Never to the other language.'
            ),
          contentTitle: editableLocalized
            .optional()
            .describe(
              'H2 heading above the editorial block at the bottom of the collection page. ' +
                'Inline markup only. It renders only when seoContent in the same language has ' +
                'text — on its own it shows nothing.'
            ),
          seoContent: editableLocalized
            .optional()
            .describe(
              'Editorial HTML block at the bottom of the collection page: paragraphs, h2/h3, ' +
                'lists, links, tables, blockquote, images. Anything else is stripped. Clearing ' +
                'it removes the whole section for that language, its contentTitle heading ' +
                'included. Hebrew text is kept as-is; do not add dir attributes.'
            ),
          description: editableLocalized
            .optional()
            .describe(
              'Not rendered on the page. Only the meta-description fallback used when ' +
                'seoDescription is empty.'
            ),
          image: z
            .string()
            .nullable()
            .optional()
            .describe(
              'Social preview (og:image) for the collection page. Must be a URL returned by ' +
                'upload_article_image; no other host is accepted. One image serves both ' +
                'languages. Pass null or "" to remove it and fall back to the SAKO-OR logo.'
            ),
        }),
      },
      async (args, ctx) => {
        return runWriteTool('update_category_seo', ctx.http?.authInfo, (context) =>
          updateCategorySeo(args as Record<string, unknown>, context)
        )
      }
    )

    server.registerTool(
      'upload_article_image',
      {
        title: 'Upload an article image',
        description:
          'Store an image for use in an article or a category editorial block, and return its ' +
          'URL and the dimensions it was actually stored at. Supply either imageBase64 (up to ' +
          '3 MB of image) or sourceUrl (a publicly reachable https URL — a Google Drive link ' +
          'only works if the file is shared with "anyone with the link"). Hebrew and English ' +
          'alt text are both required. Identical images are stored once, so retrying is safe.\n\n' +
          `Featured and Open Graph images are stored at exactly ${BLOG_IMAGE_WIDTH}x` +
          `${BLOG_IMAGE_HEIGHT}. A larger source of the same proportions is scaled down; a ` +
          'source that is the wrong shape is refused with its measurements, unless you pass ' +
          'fit: "cover" to accept a centre crop; a source smaller than that is always refused, ' +
          'because enlarging it would publish a soft image. Nothing you supply is overwritten ' +
          '— a resized image is stored as a new object.',
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
        inputSchema: z.object({
          altHe: z.string().describe('What the image shows, in Hebrew. Required.'),
          altEn: z.string().describe('What the image shows, in English. Required.'),
          purpose: z
            .enum(['editorial', 'inline'])
            .optional()
            .describe(
              `Defaults to "editorial": the featured or Open Graph image, stored at exactly ` +
                `${BLOG_IMAGE_WIDTH}x${BLOG_IMAGE_HEIGHT}. Use "inline" for a picture that goes ` +
                'inside the article body — those keep their own proportions and are only ' +
                'scaled down if they are very large.'
            ),
          fit: z
            .enum(['strict', 'cover'])
            .optional()
            .describe(
              'Editorial images only. "strict" (the default) refuses a source whose ' +
                'proportions are wrong, and says by how much. "cover" takes the centre crop ' +
                'instead — use it only when you have decided the crop is acceptable.'
            ),
          imageBase64: z
            .string()
            .optional()
            .describe('Base64 image data, or a data: URL. Up to 3 MB decoded.'),
          mimeType: z
            .enum(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'])
            .optional()
            .describe('Required with imageBase64 unless a data: URL carries it. SVG is not accepted.'),
          sourceUrl: z
            .string()
            .optional()
            .describe('Public https URL to fetch instead. Private and internal addresses are refused.'),
        }),
      },
      async (args, ctx) => {
        return runWriteTool('upload_article_image', ctx.http?.authInfo, (context) =>
          uploadArticleImage(args as Record<string, unknown>, context)
        )
      }
    )

    server.registerTool(
      'schedule_blog_post',
      {
        title: 'Schedule a blog article',
        description:
          'Queue a draft to publish at a given time. publishAt is local Asia/Jerusalem time, ' +
          'e.g. "2026-11-05T09:00"; it is stored as UTC. The article is checked for required ' +
          'content first and is NOT scheduled if anything is missing — the response lists what. ' +
          'A past time publishes at the next check, within 15 minutes. ' +
          'This does not publish immediately and there is no tool that does: the site publishes ' +
          'scheduled articles on its own timer. Publication makes the URL live; it says nothing ' +
          'about whether or when a search engine will index it.',
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
        inputSchema: z.object({
          id: z.string(),
          publishAt: z
            .string()
            .describe('Local Asia/Jerusalem time, "YYYY-MM-DDTHH:mm", or a full ISO timestamp.'),
          expectedUpdatedAt: z.string().optional().describe('Optional conflict token from get_content.'),
        }),
      },
      async (args, ctx) => {
        return runWriteTool('schedule_blog_post', ctx.http?.authInfo, (context) =>
          scheduleBlogPost(args as Record<string, unknown>, context)
        )
      }
    )

    server.registerTool(
      'unschedule_blog_post',
      {
        title: 'Unschedule a blog article',
        description:
          'Return a scheduled article to a private draft so it will not publish. ' +
          'Refused for an article that is already published.',
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
        inputSchema: z.object({ id: z.string() }),
      },
      async (args, ctx) => {
        return runWriteTool('unschedule_blog_post', ctx.http?.authInfo, (context) =>
          unscheduleBlogPost(args as Record<string, unknown>, context)
        )
      }
    )
  },
  {
    serverInfo: { name: 'sako-or-seo-content', version: '1.0.0' },
    instructions:
      'SEO content tools for the SAKO-OR store. Scope: blog articles, the SEO and editorial ' +
      'content of existing product categories at all three levels, images for those, and which ' +
      'collection a blog article\'s product section draws from. Nothing else on the site is ' +
      'reachable: no product, price, stock level, category structure or collection membership ' +
      'can be changed by any tool here.\n\n' +
      'Workflow: search_content to find a record, get_content to read it and obtain its ' +
      'updatedAt, then create_blog_draft / update_blog_content / update_category_seo. Upload ' +
      'images with upload_article_image and use the URL it returns — no other image host is ' +
      'accepted. schedule_blog_post queues an article; the site publishes it on its own timer.\n\n' +
      'Category SEO: the editable fields are pageHeading (the H1), seoTitle, seoDescription, ' +
      'contentTitle, seoContent, description and image — the same set the admin panel exposes, ' +
      'for categories, subcategories and sub-subcategories alike. Category names repeat across ' +
      'the tree, so identify one by the breadcrumb or path in the search result, not by name. ' +
      'Writes are partial in both directions: only the fields you name change, and within a ' +
      'field only the languages you name change. Clear one language with "" or null, or a whole ' +
      'field with null; a field left with no text in either language is removed from the ' +
      'category, exactly as the admin panel removes it. A cleared field falls back to composed ' +
      'copy in its own language — never to the other language — and get_content states the ' +
      'fallback for each field before you clear it. Successful writes flush the two collection ' +
      'URLs, so the page, its metadata and its editorial block update immediately.\n\n' +
      `Blog featured and Open Graph images are ${BLOG_IMAGE_WIDTH}x${BLOG_IMAGE_HEIGHT}. Upload ` +
      'them at that size, or larger with the same proportions; upload_article_image reports the ' +
      'dimensions it actually stored, and refuses anything it would have to enlarge or crop ' +
      'without being told to. Pictures inside the article body use purpose: "inline" and keep ' +
      'their own shape.\n\n' +
      'To put products under an article: list_product_collections to find the collection id, ' +
      'then pass productCollection: { collectionId } to update_blog_content. One selection ' +
      'serves both languages. Pass productCollection: null to remove the section; omitting the ' +
      'field keeps whatever is already there.\n\n' +
      'Content is Hebrew-first. Write Hebrew into the `he` field and English into `en`; do not ' +
      'add dir or lang attributes, the page handles direction. Slugs must be latin lowercase, ' +
      'so a Hebrew headline needs an explicitly chosen slug.\n\n' +
      'Always pass expectedUpdatedAt on an update. If it comes back as a CONFLICT, somebody ' +
      'edited the record in the admin panel: re-read it, merge, and retry — do not force the write.',
  }
)

/**
 * withMcpAuth turns a failed verifyMcpToken into a 401 with the RFC 9728
 * `WWW-Authenticate` challenge pointing at our protected-resource metadata,
 * which is how ChatGPT discovers where to send the user to authorize.
 *
 * `resourceUrl` is the ORIGIN, not the resource identifier: withMcpAuth builds
 * the challenge as `${resourceUrl}${resourceMetadataPath}`. Passing the full
 * `.../api/mcp` identifier here produced
 * `/api/mcp/.well-known/oauth-protected-resource`, which nothing serves -- a
 * client that followed the challenge would 404 and never find the
 * authorization server.
 *
 * It is pinned to the configured issuer rather than inferred from proxy
 * headers because on Vercel the inferred origin is whichever deployment URL the
 * request arrived on, and a preview hostname in the challenge would send the
 * client to an authorization server that does not know its client id.
 */
const authenticated = withMcpAuth(handler, verifyMcpToken, {
  required: true,
  resourceMetadataPath: '/.well-known/oauth-protected-resource',
  resourceUrl: getIssuer(),
})

async function route(request: Request): Promise<Response> {
  if (!isMcpEnabled()) return mcpDisabled()
  return authenticated(request)
}

export { route as GET, route as POST, route as DELETE }

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
      'Access-Control-Max-Age': '86400',
    },
  })
}

/** Referenced so the consent-page path stays in one place if the route moves. */
export const CONSENT_PATH = MCP_PATHS.consentPage
