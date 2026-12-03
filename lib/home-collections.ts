import {
  getHomeBannerAccessoriesImageUrl,
  getHomeBannerBootsImageUrl,
  getHomeBannerPlatformLoafersImageUrl,
} from '@/lib/image-urls'

export interface HomeCollectionBanner {
  id: string
  title: { en: string; he: string }
  href: string
  image: string
  /**
   * The small link label over the banner (438:3257, "SHOP BAGS"). Not localised:
   * the Hebrew frame sets these in Latin too, alongside Latin headings. Deriving
   * it from `href` would be guesswork, so it is stated per banner.
   */
  cta: string
}

export const HOME_COLLECTION_BANNERS: HomeCollectionBanner[] = [
  // Order matters: the first entry fills the frame's tall slot (438:3271, index
  // 01) and the next two stack beside it. Hebrew names are the collection
  // catalogue's own (lib/chatbase/collection-catalog.ts) rather than fresh
  // translations, so the banner and the search aliases agree.
  {
    id: 'platform-loafers',
    title: { en: 'Platform Loafers', he: 'לואפרים פלטפורמה' },
    href: '/collection/women/shoes/platform-loafers',
    image: getHomeBannerPlatformLoafersImageUrl(),
    cta: 'SHOP LOAFERS',
  },
  // December 2026: these two moved up a level and across a section with the new
  // artwork. `bags` -> `accessories`, because the shot is a bag styled with a
  // scarf rather than a bag on its own, and `low-boots` -> `boots`, because the
  // shot is a mid-calf boot and low-boots is the ankle-boot category. Both
  // destinations are pre-rendered by the collection route's generateStaticParams
  // ('accessories' is in its `subcategories`, 'boots' in its `productTypes`), so
  // neither is a cold dynamic path.
  {
    id: 'accessories',
    title: { en: 'Accessories', he: 'אקססוריז' },
    href: '/collection/women/accessories',
    image: getHomeBannerAccessoriesImageUrl(),
    cta: 'SHOP ACCESSORIES',
  },
  {
    id: 'boots',
    title: { en: 'Boots', he: 'מגפיים' },
    href: '/collection/women/shoes/boots',
    image: getHomeBannerBootsImageUrl(),
    cta: 'SHOP BOOTS',
  },
]
