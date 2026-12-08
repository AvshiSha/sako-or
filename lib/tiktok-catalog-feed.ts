/**
 * The TikTok product-catalogue feed.
 *
 * Column names and order are TikTok's own CSV template, verbatim (44 columns,
 * including the twelve app-deep-link columns we never fill — TikTok maps by
 * header name, and shipping the full template is what lets the merchant diff
 * our file against theirs).
 *
 * ONE ROW PER COLOUR VARIANT, keyed by `buildCatalogFeedId` — the same id the
 * Meta/OpenAI/TikTok conversion events report in `contents[].content_id`. That
 * agreement is the whole point: a `Purchase` whose `content_id` matches no feed
 * row cannot be attributed to the product that was bought. Do not switch this
 * feed to one row per size without changing `lib/catalog-feed-id.ts` and every
 * pixel call site with it.
 *
 * ── Where TikTok differs from the Meta feed (`app/api/export/meta-catalog`) ──
 *
 * These are not stylistic choices; each is a value TikTok rejects or
 * misinterprets in the Meta spelling:
 *
 *   - `sku_id`, not `id`.
 *   - `age_group` must be one of Newborn/Infant/Toddler/Kids/Adult. Meta's
 *     `all ages` is not in TikTok's enum, so every row here says `adult`.
 *   - `sale_price` carries the currency (`499.9 ILS`). Meta's export writes a
 *     bare number.
 *   - `price` must equal the landing page's price, so the variant's
 *     `priceOverride` wins over `product.price` — the documented precedence
 *     (`variant.salePrice > product.salePrice > variant.priceOverride >
 *     product.price`, see getVariantPriceForSort in lib/firebase.ts). The Meta
 *     export ignores `priceOverride`.
 *   - Disabled products and inactive colour variants are EXCLUDED. The Meta
 *     export ships them, which advertises items whose page a shopper cannot
 *     buy from.
 *   - `google_product_category` is derived per product instead of hardcoded to
 *     Shoes, because this catalogue also sells bags, belts and scarves.
 *
 * The template's own instruction rows ("Remove rows 4 & 5 before uploading")
 * are not emitted: this is header + data only.
 *
 * Source: TikTok's catalogue CSV template, supplied 2026-12-08.
 * https://ads.tiktok.com/help/article?aid=10001006
 */

import type { Product } from '@/lib/product-types'
import { buildCatalogFeedId } from '@/lib/catalog-feed-id'
import { getColorName } from '@/lib/colors'
import { buildProductTitle } from '@/lib/product-seo'
import {
  UPPER_MATERIAL_OPTIONS,
  getCategoryFieldGroup,
  getOptionLabels,
} from '@/lib/product-enums'
import { buildCsvDocument } from '@/lib/catalog-feed-csv'

/** TikTok's template header, in its order. */
export const TIKTOK_CATALOG_COLUMNS = [
  'sku_id',
  'title',
  'description',
  'availability',
  'condition',
  'price',
  'link',
  'image_link',
  'brand',
  'video_link',
  'additional_image_link',
  'age_group',
  'color',
  'gender',
  'item_group_id',
  'google_product_category',
  'material',
  'pattern',
  'product_type',
  'sale_price',
  'sale_price_effective_date',
  'shipping',
  'shipping_weight',
  'gtin',
  'mpn',
  'size',
  'tax',
  'ios_url',
  'ios_app_store_id',
  'ios_app_name',
  'iPhone_url',
  'iPhone_app_store_id',
  'iPhone_app_name',
  'iPad_url',
  'iPad_app_store_id',
  'iPad_app_name',
  'android_url',
  'android_package',
  'android_app_name',
  'custom_label_0',
  'custom_label_1',
  'custom_label_2',
  'custom_label_3',
  'custom_label_4',
] as const

export type TikTokCatalogColumn = (typeof TIKTOK_CATALOG_COLUMNS)[number]
export type TikTokCatalogRecord = Record<TikTokCatalogColumn, string>

/** TikTok caps `additional_image_link` at 10 links. */
const MAX_ADDITIONAL_IMAGES = 10

const STOREFRONT_ORIGIN = 'https://www.sako-or.com'

/**
 * What the row builder cannot derive from the product document alone.
 *
 * The localised category name has to be injected because resolving it reads the
 * `categories` collection — `lib/server/product-category-trail.ts` is
 * `server-only`, and importing it here would both break the unit tests and
 * drag Firestore into a pure function. The route resolves the handful of
 * distinct leaf ids once and passes the map in.
 */
export interface TikTokCatalogContext {
  /** Localised (Hebrew) category name, keyed by `categories_path_id` leaf. */
  categoryNameById?: Readonly<Record<string, string | undefined>>
}

/** The leaf of `categories_path_id` — the deepest, most specific category. */
export function deepestCategoryId(product: Product): string | undefined {
  const ids = product.categories_path_id
  if (!Array.isArray(ids) || ids.length === 0) return undefined
  return ids[ids.length - 1]
}

/**
 * Google taxonomy strings per product family, using the project's own
 * classifier so the feed agrees with how the admin groups its fields.
 * `getCategoryFieldGroup` keyword-matches the category path, which means the
 * `outlet-*` buckets (over half the live catalogue) classify on their leaf
 * just like their full-price twins.
 */
const GOOGLE_CATEGORY_BY_GROUP: Record<string, string> = {
  shoes: 'Apparel & Accessories > Shoes',
  bags: 'Apparel & Accessories > Handbags, Wallets & Cases > Handbags',
  belts: 'Apparel & Accessories > Clothing Accessories > Belts',
  other: 'Apparel & Accessories > Clothing Accessories',
}

const SCARF_CATEGORY = 'Apparel & Accessories > Clothing Accessories > Scarves & Shawls'

/**
 * Brands are entered free-text in the admin and have drifted into 18 spellings
 * for 11 real brands — `SAKO OR` / `SAKO-OR` / `SAKO-OR Italy`, and
 * `STELIO MALORI` in three casings. Casing is folded here so TikTok's catalogue
 * doesn't show the same brand several times; the house brand is mapped
 * explicitly because a hyphen is not a casing difference. Spellings that differ
 * by punctuation (`IL-BORGO FIRENZE` vs `IL-BORGO-FIRENZE`) still come through
 * as two brands — that is admin data to fix, not something to guess at here.
 */
export function normalizeFeedBrand(brand: string | null | undefined): string {
  const collapsed = (brand || '').replace(/\s+/g, ' ').trim()
  if (!collapsed) return 'SAKO-OR'
  if (/^sako[\s-]?or\b/i.test(collapsed)) return 'SAKO-OR'
  return collapsed.toUpperCase()
}

/** `women > outlet > outlet-sandals` → `Women > Outlet > Sandals`. */
export function buildProductType(categoriesPath: readonly string[] | undefined): string {
  if (!categoriesPath?.length) return ''
  return categoriesPath
    .map(segment =>
      segment
        // The outlet buckets are named `outlet-<leaf>`; repeating "Outlet"
        // inside its own branch reads as a different product type.
        .replace(/^outlet-/, '')
        .split('-')
        .filter(Boolean)
        .map(word => (word === '&' ? '&' : word.charAt(0).toUpperCase() + word.slice(1)))
        .join(' ')
    )
    .filter(Boolean)
    .join(' > ')
}

function resolveGoogleCategory(product: Product): string {
  const path = product.categories_path || []
  const leaf = (path[path.length - 1] || '').toLowerCase()
  if (/scarf|shawl/.test(leaf)) return SCARF_CATEGORY
  const group = getCategoryFieldGroup(...path, product.category)
  return GOOGLE_CATEGORY_BY_GROUP[group] ?? GOOGLE_CATEGORY_BY_GROUP.other
}

/** Plain text for a field that may hold markup or hard line breaks. */
function toPlainText(value: string | null | undefined): string {
  return (value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Trailing zeroes off, so 499.90 reads as `499.9` like the rest of the feed. */
function formatMoney(amount: number, currency: string): string {
  return `${Number(amount.toFixed(2))} ${currency}`
}

function isLiveProduct(product: Product): boolean {
  return product.isEnabled === true && product.isDeleted !== true
}

/**
 * The feed rows for one product's colour variants. Exported for the tests and
 * for anything that needs to inspect a single product's rows.
 */
export function buildTikTokCatalogRecordsForProduct(
  product: Product,
  context: TikTokCatalogContext = {}
): TikTokCatalogRecord[] {
  if (!isLiveProduct(product)) return []

  const records: TikTokCatalogRecord[] = []
  const currency = product.currency || 'ILS'
  const leafId = deepestCategoryId(product)
  const categoryName = leafId ? context.categoryNameById?.[leafId] : undefined
  const primaryCategory = (product.categories_path?.[0] || product.category || '').toLowerCase()
  const gender =
    primaryCategory === 'women' ? 'female' : primaryCategory === 'men' ? 'male' : 'unisex'
  const googleCategory = resolveGoogleCategory(product)
  const productType = buildProductType(product.categories_path)
  const material = getOptionLabels(UPPER_MATERIAL_OPTIONS, product.materialCare?.upperMaterial, 'en') || ''
  const brand = normalizeFeedBrand(product.brand)
  const shortTitle = product.shortTitle_he?.trim()
  const description = toPlainText(product.description_he)

  for (const variant of Object.values(product.colorVariants || {})) {
    if (!variant) continue
    // An inactive colour has no buyable page; shipping it earns a disapproval.
    if (variant.isActive === false) continue

    const skuId = buildCatalogFeedId(product.sku, variant.colorSlug)
    if (!skuId) continue

    const images = (variant.images || []).filter(Boolean)
    const primaryImage = variant.primaryImage || images[0] || ''
    // `image_link` is required, and a row without it is rejected outright.
    if (!primaryImage) continue

    const additionalImages = images
      .filter(url => url !== primaryImage)
      .slice(0, MAX_ADDITIONAL_IMAGES)

    const colorName = getColorName(variant.colorSlug, 'he') || variant.colorSlug

    // The name the landing page actually shows, which is what TikTok asks for
    // ("Matches the product title on the product's landing page"), composed the
    // same way app/(site)/[lng]/product/[baseSku]/[colorSlug]/page.tsx composes
    // it. `title_he` is NOT a product name — it holds an internal code
    // ("CHRM SCHS 1008", "SAKO CAT BOOT 4006") on 380 of 381 live products, so
    // sending it would fill the catalogue with SKUs instead of titles. See the
    // same warning in lib/product-seo.ts and lib/server/product-category-trail.ts.
    const title = toPlainText(
      shortTitle ||
        buildProductTitle({
          seoTitleOverride: product.seo?.title_he,
          productTitle: product.title_he,
          categoryName,
          colorName,
        })
    )
    if (!title) continue

    const totalQuantity = Object.values(variant.stockBySize || {}).reduce(
      (sum, quantity) => (typeof quantity === 'number' && quantity > 0 ? sum + quantity : sum),
      0
    )

    const listPrice = variant.priceOverride && variant.priceOverride > 0
      ? variant.priceOverride
      : product.price
    const saleCandidate = variant.salePrice && variant.salePrice > 0
      ? variant.salePrice
      : product.salePrice && product.salePrice > 0
        ? product.salePrice
        : 0
    // A "sale" that is not cheaper than the list price is a data error, not a
    // promotion; sending it makes TikTok show a struck-through equal price.
    const salePrice = saleCandidate > 0 && saleCandidate < listPrice ? saleCandidate : 0

    records.push({
      sku_id: skuId,
      title,
      description,
      availability: totalQuantity > 0 ? 'in stock' : 'out of stock',
      condition: 'new',
      price: formatMoney(listPrice, currency),
      link: `${STOREFRONT_ORIGIN}/he/product/${product.sku}/${variant.colorSlug}`,
      image_link: primaryImage,
      brand,
      // Always empty today: no variant carries `videos` and no product carries
      // `videoUrl`. Wired anyway so the column fills itself once they do.
      video_link: variant.videos?.[0] || product.videoUrl || '',
      additional_image_link: additionalImages.join(','),
      // TikTok's enum has no "all ages" (what the Meta feed sends).
      age_group: 'adult',
      color: colorName,
      gender,
      item_group_id: product.sku,
      google_product_category: googleCategory,
      material,
      pattern: '',
      product_type: productType,
      sale_price: salePrice > 0 ? formatMoney(salePrice, currency) : '',
      // Left empty deliberately: TikTok treats an absent effective date as
      // "the sale price always applies", which is what our sale prices mean.
      sale_price_effective_date: '',
      shipping: '',
      shipping_weight: '',
      gtin: '',
      mpn: '',
      // One row per colour, so there is no single size to name. The Meta feed
      // writes a literal "One Size", which is false for shoes; TikTok lists the
      // column as optional, so it stays empty.
      size: '',
      tax: '',
      ios_url: '',
      ios_app_store_id: '',
      ios_app_name: '',
      iPhone_url: '',
      iPhone_app_store_id: '',
      iPhone_app_name: '',
      iPad_url: '',
      iPad_app_store_id: '',
      iPad_app_name: '',
      android_url: '',
      android_package: '',
      android_app_name: '',
      custom_label_0: '',
      custom_label_1: '',
      custom_label_2: '',
      custom_label_3: '',
      custom_label_4: '',
    })
  }

  return records
}

export function buildTikTokCatalogRecords(
  products: readonly Product[],
  context: TikTokCatalogContext = {}
): TikTokCatalogRecord[] {
  return products.flatMap(product => buildTikTokCatalogRecordsForProduct(product, context))
}

export function buildTikTokCatalogCsv(
  products: readonly Product[],
  context: TikTokCatalogContext = {}
): string {
  const records = buildTikTokCatalogRecords(products, context)
  return buildCsvDocument(
    TIKTOK_CATALOG_COLUMNS,
    records.map(record => TIKTOK_CATALOG_COLUMNS.map(column => record[column]))
  )
}
