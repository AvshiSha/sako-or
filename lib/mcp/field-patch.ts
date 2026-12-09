import { isCmsHtmlEmpty } from '@/lib/cms-html-cleanup'
import { INLINE_HTML_FIELDS, RICH_HTML_FIELDS, isLocalizedField } from '@/lib/mcp/field-allowlist'

/**
 * How a partial write reaches the document, one language at a time.
 *
 * The problem this solves was a silent data loss. `parseFieldPayload` used to
 * emit a complete `{ he, en }` object for every localized field it was given,
 * filling the language the caller had not mentioned with `''`. A Firestore
 * `update()` replaces a map value wholesale, so
 *
 *     update_category_seo({ id, seoTitle: { he: 'מגפיים לנשים' } })
 *
 * wrote `{ he: 'מגפיים לנשים', en: '' }` and **erased the English meta title**,
 * while reporting success and listing `seoTitle` as the only field touched. The
 * tool description promised the opposite ("only the fields you pass are
 * touched"), and nothing in the response said a language had been blanked.
 *
 * So a localized field no longer carries a value through the pipeline; it
 * carries a *patch* -- only the languages the caller actually named. The patch
 * is merged against the stored document inside the write transaction, which is
 * also what makes the merge safe when `expectedUpdatedAt` is omitted: the
 * values being merged into are the ones the transaction read, not the ones a
 * tool handler read a moment earlier.
 *
 * Three states, kept deliberately distinct, because "unchanged" and "cleared"
 * are different intentions and a model will express both:
 *
 *   - **absent key** -> leave that language exactly as it is;
 *   - **`""` or `null` for one language** -> clear that language, keep the other;
 *   - **`null` for the whole field** -> remove the field from the document.
 *
 * This module is pure so it can be unit tested: the Firestore `FieldValue`
 * mapping lives in the mutation layer, which is the only part that needs the
 * Admin SDK.
 */

export const FIELD_PATCH_MARKER = '__mcpFieldPatch'

/** Only the languages the caller named. An absent key means "leave it alone". */
export interface LocalizedFieldPatch {
  readonly __mcpFieldPatch: 'localized'
  readonly he?: string
  readonly en?: string
}

/** Remove the field from the document (or blank it, where deletion is not used). */
export interface ClearFieldPatch {
  readonly __mcpFieldPatch: 'clear'
}

export type McpFieldPatch = LocalizedFieldPatch | ClearFieldPatch

export const CLEAR_FIELD_PATCH: ClearFieldPatch = Object.freeze({
  [FIELD_PATCH_MARKER]: 'clear',
} as ClearFieldPatch)

export function localizedFieldPatch(parts: { he?: string; en?: string }): LocalizedFieldPatch {
  const patch: Record<string, unknown> = { [FIELD_PATCH_MARKER]: 'localized' }
  if (parts.he !== undefined) patch.he = parts.he
  if (parts.en !== undefined) patch.en = parts.en
  return patch as unknown as LocalizedFieldPatch
}

export function isFieldPatch(value: unknown): value is McpFieldPatch {
  if (typeof value !== 'object' || value === null) return false
  const marker = (value as Record<string, unknown>)[FIELD_PATCH_MARKER]
  return marker === 'localized' || marker === 'clear'
}

export interface LocalizedValue {
  he: string
  en: string
}

/**
 * True when a field's value counts as "nothing was authored".
 *
 * HTML fields are judged on their visible text, not their markup, which is the
 * same rule the admin form applies (`isCmsHtmlEmpty` in
 * app/(unlocalized)/admin/categories/page.tsx). Otherwise a `<p></p>` left
 * behind by an editor would read as content and keep an empty editorial section
 * alive on the page.
 */
export function isFieldValueEmpty(field: string, value: string): boolean {
  if (!value || !value.trim()) return true
  if (
    (RICH_HTML_FIELDS as readonly string[]).includes(field) ||
    (INLINE_HTML_FIELDS as readonly string[]).includes(field)
  ) {
    return isCmsHtmlEmpty(value)
  }
  return false
}

/**
 * Read a stored localized value, tolerating the legacy plain-string shape.
 *
 * A handful of category documents predate `LocalizedString` and may hold a bare
 * string. There is no way to tell which language such a value is in, so it is
 * not silently adopted into one: the merge treats it as empty and the caller is
 * warned, which turns an invisible loss into one more call.
 */
export function readLocalizedValue(stored: unknown): {
  value: LocalizedValue
  legacyString: string | null
} {
  if (typeof stored === 'string') {
    return { value: { he: '', en: '' }, legacyString: stored }
  }
  if (typeof stored === 'object' && stored !== null) {
    const pair = stored as { he?: unknown; en?: unknown }
    return {
      value: {
        he: typeof pair.he === 'string' ? pair.he : '',
        en: typeof pair.en === 'string' ? pair.en : '',
      },
      legacyString: null,
    }
  }
  return { value: { he: '', en: '' }, legacyString: null }
}

export interface ResolvedPatches {
  /** Field values to write as-is. */
  writes: Record<string, unknown>
  /** Fields to remove from the document. */
  deletes: string[]
  /**
   * What the document holds for each named field after the write -- `null`
   * where the field was removed. Returned to the caller so a successful write
   * reports the saved values without a second read.
   */
  saved: Record<string, unknown>
  warnings: string[]
}

export interface ResolveOptions {
  /**
   * Whether an emptied field is removed from the document or stored as an empty
   * pair.
   *
   * `true` for categories, matching the admin form, which sends
   * `deleteField()` once both languages of a field are blank. Keeping the two
   * writers in agreement is what makes "cleared through ChatGPT" and "cleared
   * in the admin panel" produce the same document, and the storefront treats an
   * absent field and an empty one identically either way.
   *
   * `false` for blog articles, whose fields are stored as empty pairs by the
   * existing editor; removing them there would be a change to a shape other
   * code reads.
   */
  deleteWhenEmpty: boolean
}

/**
 * Merge patches against the current document.
 *
 * Call this *inside* the write transaction with the snapshot it read.
 */
export function resolveFieldPatches(
  current: Record<string, unknown> | null | undefined,
  fields: Record<string, unknown>,
  options: ResolveOptions
): ResolvedPatches {
  const writes: Record<string, unknown> = {}
  const deletes: string[] = []
  const saved: Record<string, unknown> = {}
  const warnings: string[] = []

  for (const [field, value] of Object.entries(fields)) {
    if (!isFieldPatch(value)) {
      writes[field] = value
      saved[field] = value
      continue
    }

    if (value[FIELD_PATCH_MARKER] === 'clear') {
      if (options.deleteWhenEmpty) {
        if (current && current[field] !== undefined) deletes.push(field)
        saved[field] = null
      } else {
        const blank = isLocalizedField(field) ? { he: '', en: '' } : ''
        writes[field] = blank
        saved[field] = blank
      }
      continue
    }

    const { value: stored, legacyString } = readLocalizedValue(current?.[field])
    if (legacyString !== null) {
      warnings.push(
        `${field} was stored as a single string ("${legacyString.slice(0, 40)}${
          legacyString.length > 40 ? '…' : ''
        }") with no language attached, so it could not be kept as the language you did not ` +
          'supply. Set both he and en on this field to restore it.'
      )
    }

    const next: LocalizedValue = {
      he: value.he !== undefined ? value.he : stored.he,
      en: value.en !== undefined ? value.en : stored.en,
    }

    if (
      options.deleteWhenEmpty &&
      isFieldValueEmpty(field, next.he) &&
      isFieldValueEmpty(field, next.en)
    ) {
      if (current && current[field] !== undefined) deletes.push(field)
      saved[field] = null
      continue
    }

    writes[field] = next
    saved[field] = next
  }

  return { writes, deletes, saved, warnings }
}

/**
 * The "after" picture for the audit diff.
 *
 * A removal is recorded as `null` so `changedFieldNames` sees a difference
 * against the stored pair; a removal of a field that was not there is left out
 * entirely, because nothing changed.
 */
export function auditShapeOf(
  current: Record<string, unknown> | null | undefined,
  resolved: ResolvedPatches
): Record<string, unknown> {
  const after: Record<string, unknown> = { ...resolved.writes }
  for (const field of resolved.deletes) {
    if (current && current[field] !== undefined) after[field] = null
  }
  return after
}
