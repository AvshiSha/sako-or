import test from 'node:test'
import assert from 'node:assert/strict'

import {
  TIKTOK_CATALOG_COLUMNS,
  buildProductType,
  buildTikTokCatalogCsv,
  buildTikTokCatalogRecords,
  deepestCategoryId,
  normalizeFeedBrand,
} from './tiktok-catalog-feed'
import type { Product } from './product-types'

/**
 * A live product with one black variant, the shape Firestore returns —
 * including the detail that matters most: `title_he` holds an internal code,
 * not a product name, and `shortTitle_he` holds the real one.
 */
function sampleProduct(overrides: Partial<Product> = {}): Product {
  return {
    sku: '1234-5678',
    title_he: 'SAKO CAT BOOT 4006',
    title_en: 'SAKO CAT BOOT 4006',
    shortTitle_he: 'מגפי זמש גבוהים',
    description_he: 'מגף עור איטלקי בעבודת יד.',
    description_en: 'Handmade Italian leather boot.',
    category: 'women',
    categories_path: ['women', 'shoes', 'low-boots'],
    categories_path_id: ['1', '2', '3'],
    brand: 'SAKO OR',
    price: 599.9,
    currency: 'ILS',
    colorVariants: {
      black: {
        colorSlug: 'black',
        stockBySize: { '37': 2, '38': 0, '39': 1 },
        images: ['https://img/black-1.jpg', 'https://img/black-2.jpg'],
        primaryImage: 'https://img/black-1.jpg',
      },
    },
    isEnabled: true,
    isDeleted: false,
    newProduct: false,
    featuredProduct: false,
    tags: [],
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  } as Product
}

// ── Required fields ──────────────────────────────────────────────────────────

test('emits one row per colour variant, keyed by the shared catalogue feed id', () => {
  const records = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        black: {
          colorSlug: 'black',
          stockBySize: { '37': 1 },
          images: ['https://img/b.jpg'],
          primaryImage: 'https://img/b.jpg',
        },
        'light-brown': {
          colorSlug: 'light-brown',
          stockBySize: { '38': 3 },
          images: ['https://img/lb.jpg'],
          primaryImage: 'https://img/lb.jpg',
        },
      },
    } as Partial<Product>),
  ])

  assert.equal(records.length, 2)
  // Must equal `${sku}-${colorSlug}` — the id the pixels report in contents[].
  assert.deepEqual(
    records.map(r => r.sku_id),
    ['1234-5678-black', '1234-5678-light-brown']
  )
  // item_group_id groups the colours back together.
  assert.ok(records.every(r => r.item_group_id === '1234-5678'))
})

test('every required column is non-empty', () => {
  const [record] = buildTikTokCatalogRecords([sampleProduct()])
  for (const column of [
    'sku_id',
    'title',
    'description',
    'availability',
    'condition',
    'price',
    'link',
    'image_link',
    'brand',
  ] as const) {
    assert.notEqual(record[column], '', `${column} must be filled`)
  }
})

test('link points at the colour variant page', () => {
  const [record] = buildTikTokCatalogRecords([sampleProduct()])
  assert.equal(record.link, 'https://www.sako-or.com/he/product/1234-5678/black')
})

// ── Title: the single most consequential column ──────────────────────────────

test('title is the landing page name, NOT the internal code in title_he', () => {
  // title_he holds an internal code on 380 of 381 live products. Shipping it
  // would fill TikTok's catalogue with SKUs.
  const [record] = buildTikTokCatalogRecords([sampleProduct()])
  assert.equal(record.title, 'מגפי זמש גבוהים')
  assert.ok(!record.title.includes('SAKO CAT BOOT'))
})

test('with no short title, the SEO override is used verbatim', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      shortTitle_he: undefined,
      seo: { title_he: 'מגפי זמש גבוהים לנשים' },
    } as Partial<Product>),
  ])
  assert.equal(record.title, 'מגפי זמש גבוהים לנשים')
})

test('with neither, the title is composed from category, colour and brand', () => {
  const [record] = buildTikTokCatalogRecords(
    [sampleProduct({ shortTitle_he: undefined, seo: undefined } as Partial<Product>)],
    { categoryNameById: { '3': 'מגפיים' } }
  )
  // Keyword-led, brand trailing — the same composition the product page uses.
  assert.equal(record.title, 'מגפיים שחור – SAKO CAT BOOT 4006')
})

test('the injected category name is keyed by the deepest category id', () => {
  assert.equal(deepestCategoryId(sampleProduct()), '3')
  assert.equal(
    deepestCategoryId(sampleProduct({ categories_path_id: [] } as Partial<Product>)),
    undefined
  )
})

test('an unresolvable category still yields a title rather than dropping the row', () => {
  const records = buildTikTokCatalogRecords(
    [sampleProduct({ shortTitle_he: undefined, seo: undefined } as Partial<Product>)],
    { categoryNameById: {} }
  )
  assert.equal(records.length, 1)
  assert.notEqual(records[0].title, '')
})

test('short title wins over the SEO override, matching the page heading', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({ seo: { title_he: 'כותרת סEO' } } as Partial<Product>),
  ])
  assert.equal(record.title, 'מגפי זמש גבוהים')
})

// ── Enum values TikTok rejects in the Meta spelling ─────────────────────────

test('age_group is adult, never Meta\'s "all ages"', () => {
  // TikTok accepts only Newborn/Infant/Toddler/Kids/Adult.
  const [record] = buildTikTokCatalogRecords([sampleProduct()])
  assert.equal(record.age_group, 'adult')
  assert.notEqual(record.age_group, 'all ages')
})

test('availability follows aggregate stock', () => {
  const inStock = buildTikTokCatalogRecords([sampleProduct()])[0]
  assert.equal(inStock.availability, 'in stock')

  const soldOut = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        black: {
          colorSlug: 'black',
          stockBySize: { '37': 0, '38': 0 },
          images: ['https://img/b.jpg'],
          primaryImage: 'https://img/b.jpg',
        },
      },
    } as Partial<Product>),
  ])[0]
  assert.equal(soldOut.availability, 'out of stock')
})

test('gender maps from the top category path segment', () => {
  assert.equal(buildTikTokCatalogRecords([sampleProduct()])[0].gender, 'female')
  assert.equal(
    buildTikTokCatalogRecords([
      sampleProduct({ categories_path: ['men', 'shoes', 'moccasins'] }),
    ])[0].gender,
    'male'
  )
  assert.equal(
    buildTikTokCatalogRecords([
      sampleProduct({ categories_path: ['kids', 'shoes', 'sneakers'], category: 'kids' }),
    ])[0].gender,
    'unisex'
  )
})

// ── Money ────────────────────────────────────────────────────────────────────

test('price and sale_price both carry the currency', () => {
  // Meta's feed writes a bare number for sale_price; TikTok requires the unit.
  const [record] = buildTikTokCatalogRecords([sampleProduct({ salePrice: 449.9 })])
  assert.equal(record.price, '599.9 ILS')
  assert.equal(record.sale_price, '449.9 ILS')
})

test('price honours the variant priceOverride', () => {
  // TikTok requires price to equal the landing page's, and the storefront
  // prefers priceOverride over product.price.
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        black: {
          colorSlug: 'black',
          priceOverride: 720,
          stockBySize: { '37': 1 },
          images: ['https://img/b.jpg'],
          primaryImage: 'https://img/b.jpg',
        },
      },
    } as Partial<Product>),
  ])
  assert.equal(record.price, '720 ILS')
})

test('a variant sale price wins over the product sale price', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      salePrice: 500,
      colorVariants: {
        black: {
          colorSlug: 'black',
          salePrice: 399,
          stockBySize: { '37': 1 },
          images: ['https://img/b.jpg'],
          primaryImage: 'https://img/b.jpg',
        },
      },
    } as Partial<Product>),
  ])
  assert.equal(record.sale_price, '399 ILS')
})

test('a sale price that is not cheaper is dropped, not sent', () => {
  const equal = buildTikTokCatalogRecords([sampleProduct({ salePrice: 599.9 })])[0]
  assert.equal(equal.sale_price, '')
  const higher = buildTikTokCatalogRecords([sampleProduct({ salePrice: 700 })])[0]
  assert.equal(higher.sale_price, '')
})

test('sale_price_effective_date stays empty so the sale always applies', () => {
  const [record] = buildTikTokCatalogRecords([sampleProduct({ salePrice: 449.9 })])
  assert.equal(record.sale_price_effective_date, '')
})

test('money is not padded to two decimals', () => {
  const [record] = buildTikTokCatalogRecords([sampleProduct({ price: 500 })])
  assert.equal(record.price, '500 ILS')
})

// ── Exclusions ───────────────────────────────────────────────────────────────

test('disabled and deleted products are excluded', () => {
  assert.equal(buildTikTokCatalogRecords([sampleProduct({ isEnabled: false })]).length, 0)
  assert.equal(buildTikTokCatalogRecords([sampleProduct({ isDeleted: true })]).length, 0)
})

test('inactive colour variants are excluded', () => {
  const records = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        black: {
          colorSlug: 'black',
          isActive: false,
          stockBySize: { '37': 1 },
          images: ['https://img/b.jpg'],
          primaryImage: 'https://img/b.jpg',
        },
        beige: {
          colorSlug: 'beige',
          isActive: true,
          stockBySize: { '37': 1 },
          images: ['https://img/be.jpg'],
          primaryImage: 'https://img/be.jpg',
        },
      },
    } as Partial<Product>),
  ])
  assert.deepEqual(
    records.map(r => r.sku_id),
    ['1234-5678-beige']
  )
})

test('a variant with no image is skipped rather than sent incomplete', () => {
  const records = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        black: { colorSlug: 'black', stockBySize: { '37': 1 }, images: [] },
      },
    } as Partial<Product>),
  ])
  assert.equal(records.length, 0)
})

// ── Images ───────────────────────────────────────────────────────────────────

test('additional_image_link excludes the primary and caps at ten', () => {
  const images = Array.from({ length: 14 }, (_, i) => `https://img/${i}.jpg`)
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        black: {
          colorSlug: 'black',
          stockBySize: { '37': 1 },
          images,
          primaryImage: images[0],
        },
      },
    } as Partial<Product>),
  ])
  const additional = record.additional_image_link.split(',')
  assert.equal(additional.length, 10)
  assert.ok(!additional.includes(images[0]), 'primary must not repeat')
})

test('primaryImage falls back to the first image', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        black: {
          colorSlug: 'black',
          stockBySize: { '37': 1 },
          images: ['https://img/first.jpg', 'https://img/second.jpg'],
        },
      },
    } as Partial<Product>),
  ])
  assert.equal(record.image_link, 'https://img/first.jpg')
  assert.equal(record.additional_image_link, 'https://img/second.jpg')
})

// ── Descriptive columns ──────────────────────────────────────────────────────

test('colour is the readable Hebrew name, not the slug', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        'light-brown': {
          colorSlug: 'light-brown',
          stockBySize: { '37': 1 },
          images: ['https://img/lb.jpg'],
          primaryImage: 'https://img/lb.jpg',
        },
      },
    } as Partial<Product>),
  ])
  assert.equal(record.color, 'חום בהיר')
})

test('an unknown colour slug falls back to the slug itself', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      colorVariants: {
        'not-a-colour': {
          colorSlug: 'not-a-colour',
          stockBySize: { '37': 1 },
          images: ['https://img/x.jpg'],
          primaryImage: 'https://img/x.jpg',
        },
      },
    } as Partial<Product>),
  ])
  assert.equal(record.color, 'not-a-colour')
})

test('google_product_category is per family, not hardcoded to Shoes', () => {
  const category = (path: string[]) =>
    buildTikTokCatalogRecords([sampleProduct({ categories_path: path })])[0]
      .google_product_category

  assert.equal(category(['women', 'shoes', 'low-boots']), 'Apparel & Accessories > Shoes')
  assert.equal(
    category(['women', 'accessories', 'bags']),
    'Apparel & Accessories > Handbags, Wallets & Cases > Handbags'
  )
  assert.equal(
    category(['women', 'accessories', 'belts']),
    'Apparel & Accessories > Clothing Accessories > Belts'
  )
  assert.equal(
    category(['women', 'accessories', 'scarfs']),
    'Apparel & Accessories > Clothing Accessories > Scarves & Shawls'
  )
})

test('the outlet buckets classify on their leaf, like their full-price twins', () => {
  const outlet = buildTikTokCatalogRecords([
    sampleProduct({ categories_path: ['women', 'outlet', 'outlet-sandals'] }),
  ])[0]
  assert.equal(outlet.google_product_category, 'Apparel & Accessories > Shoes')
  // And "Outlet" is not repeated inside its own branch.
  assert.equal(outlet.product_type, 'Women > Outlet > Sandals')
})

test('product_type title-cases the real category path', () => {
  assert.equal(buildProductType(['women', 'shoes', 'low-boots']), 'Women > Shoes > Low Boots')
  assert.equal(
    buildProductType(['women', 'outlet', 'outlet-ballerina-&-flats']),
    'Women > Outlet > Ballerina & Flats'
  )
  assert.equal(buildProductType([]), '')
  assert.equal(buildProductType(undefined), '')
})

test('material resolves the upper-material enum to English labels', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({
      materialCare: { upperMaterial: ['nappa_leather', 'suede'] },
    } as Partial<Product>),
  ])
  assert.equal(record.material, 'Nappa Leather, Suede Leather')
})

test('material is empty when the product has no upper material', () => {
  const [record] = buildTikTokCatalogRecords([sampleProduct()])
  assert.equal(record.material, '')
})

test('markup and hard line breaks are flattened out of text fields', () => {
  const [record] = buildTikTokCatalogRecords([
    sampleProduct({ description_he: '<p>שורה ראשונה</p>\n<br/>  שורה שנייה &amp; עוד' }),
  ])
  assert.equal(record.description, 'שורה ראשונה שורה שנייה & עוד')
})

// ── Brand normalization ──────────────────────────────────────────────────────

test('the house brand collapses to one spelling', () => {
  for (const input of ['SAKO OR', 'SAKO-OR', 'sako or', 'SAKO-OR Italy', 'Sako-Or']) {
    assert.equal(normalizeFeedBrand(input), 'SAKO-OR', input)
  }
})

test('case-only duplicates of a reseller brand fold together', () => {
  assert.equal(normalizeFeedBrand('STELIO MALORI ITALY'), 'STELIO MALORI ITALY')
  assert.equal(normalizeFeedBrand('STELIO MALORI Italy'), 'STELIO MALORI ITALY')
  assert.equal(normalizeFeedBrand('STELIO MALORI italy'), 'STELIO MALORI ITALY')
})

test('an empty brand falls back to the house brand, since brand is required', () => {
  assert.equal(normalizeFeedBrand(''), 'SAKO-OR')
  assert.equal(normalizeFeedBrand(undefined), 'SAKO-OR')
  assert.equal(normalizeFeedBrand('   '), 'SAKO-OR')
})

test('punctuation differences are left alone rather than guessed at', () => {
  assert.notEqual(
    normalizeFeedBrand('IL-BORGO FIRENZE'),
    normalizeFeedBrand('IL-BORGO-FIRENZE')
  )
})

// ── CSV document ─────────────────────────────────────────────────────────────

test('the CSV header is TikTok\'s template, in order', () => {
  const csv = buildTikTokCatalogCsv([])
  const header = csv.replace(/^﻿/, '').split('\n')[0]
  assert.equal(header, TIKTOK_CATALOG_COLUMNS.join(','))
  assert.equal(TIKTOK_CATALOG_COLUMNS.length, 44)
})

test('the CSV starts with a BOM so Excel reads Hebrew', () => {
  assert.ok(buildTikTokCatalogCsv([]).startsWith('﻿'))
})

test('every row has exactly as many fields as the header', () => {
  const csv = buildTikTokCatalogCsv([sampleProduct({ salePrice: 449.9 })])
  const [header, ...rows] = csv.replace(/^﻿/, '').split('\n')
  const headerCount = header.split(',').length
  assert.equal(rows.length, 1)
  for (const row of rows) {
    // Count commas outside quotes, which is what a CSV parser sees.
    let fields = 1
    let inQuotes = false
    for (const char of row) {
      if (char === '"') inQuotes = !inQuotes
      else if (char === ',' && !inQuotes) fields++
    }
    assert.equal(fields, headerCount)
  }
})

test('a comma-bearing field is quoted, not left to split the row', () => {
  const csv = buildTikTokCatalogCsv([
    sampleProduct({
      materialCare: { upperMaterial: ['nappa_leather', 'suede'] },
      colorVariants: {
        black: {
          colorSlug: 'black',
          stockBySize: { '37': 1 },
          images: ['https://img/a.jpg', 'https://img/b.jpg'],
          primaryImage: 'https://img/a.jpg',
        },
      },
    } as Partial<Product>),
  ])
  // Both the multi-value material and the multi-link image column hold commas.
  assert.ok(csv.includes('"Nappa Leather, Suede Leather"'))
  assert.ok(csv.includes('"https://img/b.jpg"') || csv.includes('https://img/b.jpg'))
})

test('the instruction rows from the template are not emitted', () => {
  const csv = buildTikTokCatalogCsv([sampleProduct()])
  assert.ok(!csv.includes('Remove rows 4 & 5'))
  assert.ok(!csv.includes('Required.'))
  assert.equal(csv.replace(/^﻿/, '').split('\n').length, 2)
})

test('the app deep-link columns exist but stay empty', () => {
  const [record] = buildTikTokCatalogRecords([sampleProduct()])
  for (const column of [
    'ios_url',
    'ios_app_store_id',
    'iPhone_url',
    'iPad_url',
    'android_url',
    'android_package',
  ] as const) {
    assert.equal(record[column], '')
  }
})
