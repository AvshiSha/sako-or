import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildCollectionHeading,
  buildCollectionDescriptionFallback,
} from '../collection-heading'

/**
 * The regression these guard: every collection page shipped the literal
 * `Sako's {slug} Collection` in both locales, so a Hebrew page carried an
 * English H1 and Google generated English titles for Hebrew queries.
 */
describe('buildCollectionHeading', () => {
  it('names the root listing in the page language', () => {
    assert.equal(buildCollectionHeading({ locale: 'he' }), 'כל המוצרים')
    assert.equal(buildCollectionHeading({ locale: 'en' }), 'All Products')
  })

  it('wraps a department in a collection phrase', () => {
    assert.equal(
      buildCollectionHeading({ locale: 'he', categoryName: 'נשים', categoryPath: 'women', level: 0 }),
      'קולקציית נשים'
    )
    assert.equal(
      buildCollectionHeading({ locale: 'en', categoryName: 'Women', categoryPath: 'women', level: 0 }),
      "Women's Collection"
    )
  })

  it('says who a sub-category is for', () => {
    assert.equal(
      buildCollectionHeading({ locale: 'he', categoryName: 'נעליים', categoryPath: 'women/shoes', level: 1 }),
      'נעליים לנשים'
    )
    assert.equal(
      buildCollectionHeading({ locale: 'he', categoryName: 'חגורות', categoryPath: 'men/accessories/belts', level: 2 }),
      'חגורות לגברים'
    )
    assert.equal(
      buildCollectionHeading({ locale: 'en', categoryName: 'Boots', categoryPath: 'women/shoes/boots', level: 2 }),
      'Boots for Women'
    )
  })

  it('distinguishes the two belts pages, which shared one title before', () => {
    const women = buildCollectionHeading({
      locale: 'he', categoryName: 'חגורות', categoryPath: 'women/accessories/belts', level: 2,
    })
    const men = buildCollectionHeading({
      locale: 'he', categoryName: 'חגורות', categoryPath: 'men/accessories/belts', level: 2,
    })
    assert.notEqual(women, men)
  })

  it('does not repeat an audience the name already carries', () => {
    assert.equal(
      buildCollectionHeading({ locale: 'he', categoryName: 'נעלי נשים', categoryPath: 'women/shoes', level: 1 }),
      'נעלי נשים'
    )
    assert.equal(
      buildCollectionHeading({ locale: 'en', categoryName: "Women's Boots", categoryPath: 'women/shoes/boots', level: 2 }),
      "Women's Boots"
    )
  })

  it('keeps the outlet qualifier, so a page is not its full-price twin', () => {
    const outlet = buildCollectionHeading({
      locale: 'he',
      categoryName: 'מגפיים',
      categoryPath: 'women/outlet/outlet-boots',
      level: 2,
      parentName: 'אאוטלט',
    })
    const fullPrice = buildCollectionHeading({
      locale: 'he',
      categoryName: 'מגפיים',
      categoryPath: 'women/shoes/boots',
      level: 2,
      parentName: 'נעליים',
    })
    assert.equal(outlet, 'אאוטלט מגפיים לנשים')
    assert.equal(fullPrice, 'מגפיים לנשים')
  })

  it('does not prefix a parent that merely contains the child', () => {
    assert.equal(
      buildCollectionHeading({
        locale: 'en',
        categoryName: 'Bags',
        categoryPath: 'women/accessories/bags',
        level: 2,
        parentName: 'Accessories',
      }),
      'Bags for Women'
    )
  })

  it('capitalizes a lower-case English name, and only its first letter', () => {
    assert.equal(
      buildCollectionHeading({ locale: 'en', categoryName: 'moccasin', categoryPath: 'women/shoes/moccasin', level: 2 }),
      'Moccasin for Women'
    )
    assert.equal(
      buildCollectionHeading({ locale: 'en', categoryName: 'discounts', categoryPath: 'discounts', level: 0 }),
      'Discounts'
    )
  })

  it('leaves a non-department tree alone', () => {
    assert.equal(
      buildCollectionHeading({ locale: 'he', categoryName: 'מבצעים', categoryPath: 'discounts', level: 0 }),
      'מבצעים'
    )
  })

  it('prefers the editor-authored heading over anything composed', () => {
    assert.equal(
      buildCollectionHeading({
        locale: 'he',
        categoryName: 'נעליים',
        categoryPath: 'women/shoes',
        level: 1,
        override: '  נעלי נשים  ',
      }),
      'נעלי נשים'
    )
  })

  it('falls back to the path when a category document has no level', () => {
    assert.equal(
      buildCollectionHeading({ locale: 'he', categoryName: 'נשים', categoryPath: 'women' }),
      'קולקציית נשים'
    )
    assert.equal(
      buildCollectionHeading({ locale: 'he', categoryName: 'מגפיים', categoryPath: 'women/shoes/boots' }),
      'מגפיים לנשים'
    )
  })
})

describe('buildCollectionDescriptionFallback', () => {
  it('names the page, so categories without copy are no longer duplicates', () => {
    const boots = buildCollectionDescriptionFallback('מגפיים לנשים', 'he')
    const bags = buildCollectionDescriptionFallback('תיקים לנשים', 'he')
    assert.notEqual(boots, bags)
    assert.ok(boots.startsWith('מגפיים לנשים'))
  })

  it('writes the fallback in the page language', () => {
    assert.match(buildCollectionDescriptionFallback('Boots for Women', 'en'), /SAKO-OR/)
    assert.doesNotMatch(buildCollectionDescriptionFallback('מגפיים לנשים', 'he'), /[A-Za-z]{4,}/)
  })
})
