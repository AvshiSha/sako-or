import { CATEGORY_WRITABLE_FIELDS } from '@/lib/mcp/field-allowlist'

/**
 * What each editable category field does on the storefront, and what happens
 * when it is cleared.
 *
 * This exists because the field names alone are not self-explanatory and the
 * consequences of clearing them differ: clearing `pageHeading` restores a
 * composed H1, clearing `seoTitle` restores a composed `<title>`, and clearing
 * `seoContent` removes a whole section from the page -- including its heading,
 * even when `contentTitle` still holds text. A model that cannot see that
 * difference will clear the wrong one.
 *
 * `get_content` returns this table alongside the current values, so one read
 * tells a caller every field it may set, how to set it, how to clear it, and
 * what the page will do afterwards. It is also the single place those
 * statements live, so the tool schema, the docs and the response cannot drift.
 *
 * Every entry is checked against CATEGORY_WRITABLE_FIELDS by a test: a field
 * added to the allowlist without a description here fails the build's tests
 * rather than reaching a caller undocumented.
 */

export type CategoryFieldKind = 'localized-text' | 'localized-inline-html' | 'localized-html' | 'media-url'

export interface CategorySeoFieldDoc {
  field: string
  kind: CategoryFieldKind
  /** Where it shows up for a visitor or a crawler. */
  rendersAs: string
  /** What the page falls back to once the field is empty. */
  fallbackWhenEmpty: string
  /** Advisory only; never enforced as a refusal. */
  lengthGuidance?: string
}

export const CATEGORY_SEO_FIELD_DOCS: readonly CategorySeoFieldDoc[] = Object.freeze([
  {
    field: 'pageHeading',
    kind: 'localized-text',
    rendersAs:
      'The visible <h1> of the collection page, overriding the heading the site composes from ' +
      'the category name. Plain text.',
    fallbackWhenEmpty:
      'The composed heading: the category name plus a department suffix where it is needed ' +
      '("מגפיים לנשים", "Boots for Women"). That composition is also what the <title> falls ' +
      'back to, so clearing this changes both the H1 and the title of a category with no seoTitle.',
    lengthGuidance: 'One phrase. It is the H1, not a sentence.',
  },
  {
    field: 'seoTitle',
    kind: 'localized-text',
    rendersAs: 'The <title> tag and the og:title of the collection page. Plain text.',
    fallbackWhenEmpty:
      'The page heading plus " | SAKO-OR". On page 2 and beyond the page number is appended ' +
      'either way.',
    lengthGuidance: '45–60 characters including the " | SAKO-OR" suffix the site appends.',
  },
  {
    field: 'seoDescription',
    kind: 'localized-text',
    rendersAs: 'The meta description and og:description of the collection page. Plain text.',
    fallbackWhenEmpty:
      'The `description` field in the same language; failing that, a sentence composed from the ' +
      'page heading. There is no cross-language fallback — an empty Hebrew value is answered ' +
      'with Hebrew composed copy, never with the English text.',
    lengthGuidance: '140–160 characters.',
  },
  {
    field: 'contentTitle',
    kind: 'localized-inline-html',
    rendersAs:
      'The <h2> above the editorial block at the bottom of the collection page. Inline markup ' +
      'only (emphasis, links); block elements are unwrapped.',
    fallbackWhenEmpty:
      'The editorial block renders with no heading. It does not borrow the H1 or the other ' +
      'language.',
  },
  {
    field: 'seoContent',
    kind: 'localized-html',
    rendersAs:
      'The editorial HTML block at the bottom of the collection page, behind a "read more" ' +
      'control. Paragraphs, h2/h3, lists, links, tables, blockquote and images survive; ' +
      'anything else is stripped.',
    fallbackWhenEmpty:
      'The whole section disappears for that language, contentTitle included — the block is ' +
      'gated on seoContent alone. The other language is unaffected.',
  },
  {
    field: 'description',
    kind: 'localized-text',
    rendersAs:
      'Not rendered anywhere on the page. It is only the meta-description fallback used when ' +
      'seoDescription is empty.',
    fallbackWhenEmpty:
      'Nothing visible changes. If seoDescription is also empty the meta description becomes ' +
      'the composed sentence.',
  },
  {
    field: 'image',
    kind: 'media-url',
    rendersAs:
      'The og:image / social preview of the collection page. Must be a URL returned by ' +
      'upload_article_image. One image serves both languages.',
    fallbackWhenEmpty:
      'The SAKO-OR logo, at its real dimensions. Note that a handful of homepage category ' +
      'tiles fall back to this field when they have no hardcoded image of their own; those ' +
      'refresh within ten minutes.',
  },
])

export function categorySeoFieldDoc(field: string): CategorySeoFieldDoc | undefined {
  return CATEGORY_SEO_FIELD_DOCS.find((entry) => entry.field === field)
}

/** The writable set, in the order the docs table presents it. */
export const CATEGORY_SEO_FIELD_ORDER: readonly string[] = Object.freeze(
  CATEGORY_SEO_FIELD_DOCS.map((entry) => entry.field)
)

/**
 * The clearing contract, stated once and returned with every category read.
 *
 * Written out rather than left implicit because "unchanged" and "cleared" are
 * the two things a model confuses, and the cost of confusing them is a live
 * page losing its meta title.
 */
export const CATEGORY_WRITE_SEMANTICS = Object.freeze({
  omitField: 'Leaves the field exactly as it is, in both languages.',
  omitLanguage:
    'Leaves that language as it is. { "he": "..." } changes Hebrew only and never touches English.',
  clearLanguage:
    'Pass "" or null for one language to clear just that language: { "seoTitle": { "en": "" } }.',
  clearField:
    'Pass null as the whole field to remove it in both languages: { "seoTitle": null }. ' +
    'A field whose last remaining language is cleared is removed the same way, which is what ' +
    'the admin form does.',
  noCrossLanguageFallback:
    'Hebrew and English are independent. A cleared language falls back to composed copy in ' +
    'that same language, never to the other language.',
  writableFields: [...CATEGORY_WRITABLE_FIELDS],
})
