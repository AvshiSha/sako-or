import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CATEGORY_WRITABLE_FIELDS,
  BLOG_WRITABLE_FIELDS,
} from '@/lib/mcp/field-allowlist'
import {
  CLEAR_FIELD_PATCH,
  auditShapeOf,
  isFieldPatch,
  isFieldValueEmpty,
  localizedFieldPatch,
  readLocalizedValue,
  resolveFieldPatches,
} from '@/lib/mcp/field-patch'
import { parseFieldPayload } from '@/lib/mcp/validation'

/**
 * Hebrew and English are independent, and "unchanged" is not "cleared".
 *
 * These are regression tests for a real data-loss bug: a localized field used
 * to reach Firestore as a complete `{ he, en }` pair, with the language the
 * caller had not mentioned filled in as `''`. Since an `update()` replaces a
 * map wholesale, a Hebrew-only edit erased the English value and reported
 * success. Every assertion below is about that pair of distinctions.
 */

const SITE = 'https://www.sako-or.com'
const MEDIA = (path: string) =>
  `https://firebasestorage.googleapis.com/v0/b/sako-or.firebasestorage.app/o/${encodeURIComponent(
    path
  )}?alt=media&token=abc`

/** The category contract: an emptied field is removed, as the admin form does. */
const CATEGORY = { deleteWhenEmpty: true }
/** The blog contract: an emptied field is stored as an empty pair. */
const BLOG = { deleteWhenEmpty: false }

function patchFor(payload: Record<string, unknown>) {
  return parseFieldPayload(payload, CATEGORY_WRITABLE_FIELDS, 'test', SITE).fields
}

// ── Patch shape ────────────────────────────────────────────────────────────

test('a localized field reaches the writer as a patch, not a value', () => {
  const fields = patchFor({ seoTitle: { he: 'מגפיים לנשים' } })
  assert.ok(isFieldPatch(fields.seoTitle), 'seoTitle must be a patch')
  assert.deepEqual(
    Object.keys(fields.seoTitle as object).sort(),
    ['__mcpFieldPatch', 'he'],
    'only the language the caller named may be present'
  )
})

test('an unnamed language is absent from the patch rather than empty', () => {
  const fields = patchFor({ seoDescription: { en: 'Boots for women' } })
  assert.equal('he' in (fields.seoDescription as object), false)
})

test('a plain value is not mistaken for a patch', () => {
  for (const value of [null, undefined, 'text', 42, [], {}, { he: 'x' }]) {
    assert.equal(isFieldPatch(value), false, `${JSON.stringify(value)} is not a patch`)
  }
})

// ── Hebrew and English independently ──────────────────────────────────────

test('a Hebrew-only update leaves English exactly as it was', () => {
  const current = { seoTitle: { he: 'ישן', en: 'Old English title' } }
  const { writes, deletes } = resolveFieldPatches(current, patchFor({ seoTitle: { he: 'חדש' } }), CATEGORY)

  assert.deepEqual(writes.seoTitle, { he: 'חדש', en: 'Old English title' })
  assert.deepEqual(deletes, [])
})

test('an English-only update leaves Hebrew exactly as it was', () => {
  const current = { seoDescription: { he: 'תיאור בעברית', en: 'old' } }
  const { writes } = resolveFieldPatches(
    current,
    patchFor({ seoDescription: { en: 'new description' } }),
    CATEGORY
  )

  assert.deepEqual(writes.seoDescription, { he: 'תיאור בעברית', en: 'new description' })
})

test('fields omitted from the request are not written at all', () => {
  const current = {
    seoTitle: { he: 'כותרת', en: 'Title' },
    seoContent: { he: '<p>תוכן</p>', en: '<p>Content</p>' },
    image: MEDIA('content/news/a.webp'),
  }
  const { writes, deletes } = resolveFieldPatches(
    current,
    patchFor({ pageHeading: { he: 'מגפיים לנשים' } }),
    CATEGORY
  )

  assert.deepEqual(Object.keys(writes), ['pageHeading'])
  assert.deepEqual(deletes, [])
})

test('the same field can be set in one language and cleared in the other, in one call', () => {
  const current = { seoTitle: { he: 'עברית', en: 'English' } }
  const { writes } = resolveFieldPatches(
    current,
    patchFor({ seoTitle: { he: 'עברית חדשה', en: '' } }),
    CATEGORY
  )

  assert.deepEqual(writes.seoTitle, { he: 'עברית חדשה', en: '' })
})

// ── Clearing: one language ────────────────────────────────────────────────

test('an empty string clears one language and keeps the other', () => {
  const current = { seoTitle: { he: 'עברית', en: 'English' } }
  const { writes, deletes } = resolveFieldPatches(current, patchFor({ seoTitle: { en: '' } }), CATEGORY)

  assert.deepEqual(writes.seoTitle, { he: 'עברית', en: '' })
  assert.deepEqual(deletes, [], 'the field still holds Hebrew, so it is not removed')
})

test('null clears one language, the same as an empty string', () => {
  const current = { seoTitle: { he: 'עברית', en: 'English' } }
  const { writes } = resolveFieldPatches(current, patchFor({ seoTitle: { en: null } }), CATEGORY)

  assert.deepEqual(writes.seoTitle, { he: 'עברית', en: '' })
})

// ── Clearing: the whole field ─────────────────────────────────────────────

test('null for the whole field removes it from the category document', () => {
  const current = { seoTitle: { he: 'עברית', en: 'English' } }
  const { writes, deletes, saved } = resolveFieldPatches(current, patchFor({ seoTitle: null }), CATEGORY)

  assert.deepEqual(deletes, ['seoTitle'])
  assert.equal('seoTitle' in writes, false)
  assert.equal(saved.seoTitle, null)
})

test('clearing the last remaining language removes the field, as the admin form does', () => {
  // The admin category form sends deleteField() once both languages are blank.
  // Two writers that disagree here would leave two different documents behind
  // for the same editorial decision.
  const current = { seoTitle: { he: '', en: 'English' } }
  const { deletes } = resolveFieldPatches(current, patchFor({ seoTitle: { en: '' } }), CATEGORY)

  assert.deepEqual(deletes, ['seoTitle'])
})

test('an HTML field holding only empty markup counts as cleared', () => {
  // isCmsHtmlEmpty, the same rule the admin form applies: a leftover <p></p> is
  // not content, and treating it as content would keep an empty editorial
  // section alive on the page.
  const current = { seoContent: { he: '<p>תוכן</p>', en: '' } }
  const { deletes } = resolveFieldPatches(
    current,
    patchFor({ seoContent: { he: '<p>  </p>' } }),
    CATEGORY
  )

  assert.deepEqual(deletes, ['seoContent'])
})

test('clearing a field that was never set writes nothing and removes nothing', () => {
  const { writes, deletes, saved } = resolveFieldPatches({}, patchFor({ seoTitle: null }), CATEGORY)

  assert.deepEqual(writes, {})
  assert.deepEqual(deletes, [], 'there is no field to delete')
  assert.equal(saved.seoTitle, null)
})

test('an image is cleared by null or by an empty string', () => {
  for (const value of [null, '']) {
    const current = { image: MEDIA('content/news/a.webp') }
    const { deletes } = resolveFieldPatches(current, patchFor({ image: value }), CATEGORY)
    assert.deepEqual(deletes, ['image'], `image: ${JSON.stringify(value)} must clear it`)
  }
})

test('a blog field is blanked rather than removed', () => {
  // Article documents are seeded with empty pairs by createArticleAdmin and the
  // admin editor reads that shape; removing the key would be a different
  // document shape for other readers.
  const current = { seoTitle: { he: 'עברית', en: 'English' } }
  const { fields } = parseFieldPayload({ seoTitle: null }, BLOG_WRITABLE_FIELDS, 'blog', SITE)
  const { writes, deletes } = resolveFieldPatches(current, fields, BLOG)

  assert.deepEqual(writes.seoTitle, { he: '', en: '' })
  assert.deepEqual(deletes, [])
})

// ── Values returned to the caller ─────────────────────────────────────────

test('the saved map reports the merged value, including the language not supplied', () => {
  const current = { seoTitle: { he: 'עברית', en: 'English' } }
  const { saved } = resolveFieldPatches(current, patchFor({ seoTitle: { he: 'חדש' } }), CATEGORY)

  // This is what the tool returns as `data.saved`, so a caller can see that the
  // language it did not mention survived rather than take it on trust.
  assert.deepEqual(saved.seoTitle, { he: 'חדש', en: 'English' })
})

test('the audit shape records a removal as a change, and a no-op as nothing', () => {
  const current = { seoTitle: { he: 'עברית', en: 'English' } }

  const removed = resolveFieldPatches(current, patchFor({ seoTitle: null }), CATEGORY)
  assert.deepEqual(auditShapeOf(current, removed), { seoTitle: null })

  const noop = resolveFieldPatches({}, patchFor({ seoTitle: null }), CATEGORY)
  assert.deepEqual(auditShapeOf({}, noop), {})
})

// ── Legacy and malformed stored values ────────────────────────────────────

test('a stored value with no language attached is reported rather than silently adopted', () => {
  // A legacy document may hold a bare string. There is no way to tell which
  // language it is, so it is not quietly moved into one — the caller is told.
  const current = { description: 'נעלי נשים איכותיות' }
  const { writes, warnings } = resolveFieldPatches(
    current,
    patchFor({ description: { en: 'Quality women shoes' } }),
    CATEGORY
  )

  assert.deepEqual(writes.description, { he: '', en: 'Quality women shoes' })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /single string/)
})

test('a stored value of the wrong type merges as empty rather than throwing', () => {
  for (const stored of [42, true, [], null]) {
    const { value, legacyString } = readLocalizedValue(stored)
    assert.deepEqual(value, { he: '', en: '' })
    assert.equal(legacyString, null)
  }
})

// ── Emptiness ─────────────────────────────────────────────────────────────

test('whitespace is empty, in text and in markup', () => {
  assert.equal(isFieldValueEmpty('seoTitle', '   '), true)
  assert.equal(isFieldValueEmpty('seoContent', '<p>&nbsp;</p>'), true)
  assert.equal(isFieldValueEmpty('contentTitle', '<p></p>'), true)
  assert.equal(isFieldValueEmpty('seoTitle', 'מגפיים'), false)
  assert.equal(isFieldValueEmpty('seoContent', '<p>טקסט</p>'), false)
})

// ── The clear sentinel ────────────────────────────────────────────────────

test('the clear sentinel is frozen and recognised', () => {
  assert.ok(isFieldPatch(CLEAR_FIELD_PATCH))
  assert.ok(Object.isFrozen(CLEAR_FIELD_PATCH))
})

test('a patch carrying no language is still a patch', () => {
  // localizedFieldPatch({}) can only come from a payload the schema already
  // refused, but it must not resolve into a wipe if it ever got through.
  const current = { seoTitle: { he: 'עברית', en: 'English' } }
  const { writes } = resolveFieldPatches(current, { seoTitle: localizedFieldPatch({}) }, CATEGORY)
  assert.deepEqual(writes.seoTitle, { he: 'עברית', en: 'English' })
})
