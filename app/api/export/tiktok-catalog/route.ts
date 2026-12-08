import { NextRequest, NextResponse } from 'next/server'
import { productService } from '@/lib/firebase'
import { getCachedCategoryById } from '@/lib/server/cached-category-data'
import type { Product } from '@/lib/product-types'
import { buildTikTokCatalogCsv, deepestCategoryId } from '@/lib/tiktok-catalog-feed'

/**
 * The TikTok product-catalogue feed, as CSV.
 *
 * Guarded by `x-api-key` exactly like the Meta feed beside it, so TikTok can be
 * pointed at this URL on a schedule as well as downloaded from the admin panel
 * (which goes through `/api/admin/export/tiktok-catalog`).
 *
 * Column semantics live in `lib/tiktok-catalog-feed.ts`; this route fetches the
 * products, resolves the localised category names that module cannot read for
 * itself, and serves the result.
 */

/**
 * Localised names for the deepest category of each product, resolved ONCE per
 * distinct category id. Products share categories heavily — 388 products sit in
 * roughly 26 leaf categories — so resolving per product would turn a 26-read
 * job into a 388-read one, slowly enough to matter.
 */
async function resolveLeafCategoryNames(
  products: readonly Product[]
): Promise<Record<string, string | undefined>> {
  const ids = new Set<string>()
  for (const product of products) {
    const id = deepestCategoryId(product)
    if (id) ids.add(id)
  }

  const entries = await Promise.all(
    [...ids].map(async id => {
      try {
        const category = (await getCachedCategoryById(id)) as {
          name?: Record<string, string>
        } | null
        return [id, category?.name?.he || category?.name?.en] as const
      } catch {
        // Best-effort: a product whose category cannot be resolved still gets a
        // row, it just loses the category keyword from its fallback title.
        return [id, undefined] as const
      }
    })
  )

  return Object.fromEntries(entries)
}

export async function GET(request: NextRequest) {
  // Server-side protection using API key
  const providedKey = request.headers.get('x-api-key')
  const validKey = process.env.ADMIN_API_KEY
  const isProd = process.env.NODE_ENV === 'production'
  // In production, always require a valid key.
  // In development, enforce only if a key is configured; otherwise allow.
  if ((isProd && providedKey !== validKey) || (!isProd && validKey && providedKey !== validKey)) {
    return new NextResponse('Unauthorized', { status: 401 })
  }

  const products: Product[] = await productService.getAllProducts()
  const categoryNameById = await resolveLeafCategoryNames(products)
  const csv = buildTikTokCatalogCsv(products, { categoryNameById })

  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="tiktok_catalog.csv"'
    }
  })
}
