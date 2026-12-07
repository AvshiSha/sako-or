/**
 * The one definition of a product-feed item id.
 *
 * Every ad platform that ingests our catalogue is fed by the same export
 * (`app/api/export/meta-catalog/route.ts`), which emits ONE ROW PER COLOUR
 * VARIANT keyed `${sku}-${colorSlug}`, with `item_group_id` set to the bare
 * `sku`. That is the only id a conversion event can carry and still match a
 * catalogue row, so it is also the id the OpenAI Measurement Pixel sends in
 * `contents[].id`.
 *
 * It is deliberately NOT any of the three ids the site already uses in GA4:
 *
 *   - the PDP sends `${baseSku}-${colorSlug}-${size}` as `item_id`
 *   - the checkout page sends the bare `sku`
 *   - /Success sends `OrderItem.productSku`, which is the bare base SKU
 *
 * None of those three matches a feed row: the first is finer than the feed
 * (the feed has no size dimension — it exports `size: 'One Size'`), the other
 * two are coarser. Rather than change what GA4 and Meta have been reporting
 * for years, the OpenAI payload is built from this function and the GA4 ids are
 * left exactly as they were.
 *
 * Colour slugs are lower-cased here because that is how the admin generates
 * them (`generateColorSlug`) and therefore how both `colorVariants` keys and
 * the feed's `id` column are spelled. `OrderItem.colorName` stores the cart's
 * raw `color` value, so normalising on the way in is what keeps an order-side
 * id byte-identical to the feed row.
 */
export function buildCatalogFeedId(
  baseSku: string | null | undefined,
  colorSlug?: string | null
): string | undefined {
  const sku = (baseSku || '').trim()
  if (!sku) return undefined

  const color = (colorSlug || '').trim().toLowerCase()
  if (!color) {
    // A product with no colour dimension has no per-variant feed row to match,
    // so the group id is the closest honest answer.
    return sku
  }

  return `${sku}-${color}`
}
