import { getCollectionProducts, categoryService, VariantItem, type Category } from "@/lib/firebase";
import { getCachedCategoryIdsFromPath, getCachedCategoryById } from "@/lib/server/cached-category-data";
import { getCollectionProductsUpToPage } from "@/lib/collectionPageMerge";
import CollectionClient from "./CollectionClient";
import { searchProducts } from "@/lib/search-products";
import { buildMetadata, buildAbsoluteUrl } from "@/lib/seo";
import {
  buildCollectionHeading,
  buildCollectionDescriptionFallback,
} from "@/lib/collection-heading";
import { cmsHtmlToPlainText } from '@/lib/cms-html-cleanup';
import type { Metadata } from 'next';
import { languages } from '@/i18n/settings';
import { buildCollectionFilterKey } from '@/lib/collectionFilterUrl';
import { getCategoryGridBanners } from '@/lib/category-merchandising';
import type { CollectionBanner } from '@/lib/collection-banners';

// Helper to serialize Firestore timestamps or other complex objects
const serializeValue = (value: any): any => {
  if (value === null || value === undefined) return value;

  // Firestore Timestamp-like object
  if (
    typeof value === "object" &&
    "seconds" in value &&
    "nanoseconds" in value
  ) {
    const milliseconds =
      (value.seconds as number) * 1000 + (value.nanoseconds as number) / 1_000_000;
    return new Date(milliseconds).toISOString();
  }

  if (Array.isArray(value)) {
    return value.map(serializeValue);
  }

  if (typeof value === "object") {
    const serialized: Record<string, any> = {};
    for (const [key, nestedValue] of Object.entries(value)) {
      serialized[key] = serializeValue(nestedValue);
    }
    return serialized;
  }

  return value;
};

interface CollectionPageProps {
  params: Promise<{
    lng: string;
    slug?: string[];
  }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

/**
 * The localized H1 for a collection path, plus a hook for the resolved category
 * document so a caller that also needs its SEO fields does not re-walk the tree.
 *
 * generateMetadata and the page body both want the heading — the <title> and
 * the H1 have to agree, and Google asks that they do — and both already resolve
 * the same category. getCached* dedupes the Firestore reads per request, so the
 * second call costs nothing.
 */
async function resolveCollectionHeading(
  categoryPath: string | undefined,
  locale: 'en' | 'he',
  onCategory?: (category: Category) => void
): Promise<string> {
  if (!categoryPath) return buildCollectionHeading({ locale });

  try {
    const categoryIdsResult = await getCachedCategoryIdsFromPath(categoryPath, locale);
    const ids = categoryIdsResult?.categoryIds ?? [];
    const targetCategoryId = ids[ids.length - 1];
    if (!targetCategoryId) return buildCollectionHeading({ locale });

    const category = await getCachedCategoryById(targetCategoryId);
    if (!category) return buildCollectionHeading({ locale });

    onCategory?.(category);

    // Only needed when the parent qualifies the child (the outlet sub-tree);
    // fetched unconditionally at depth because getCachedCategoryById is
    // per-request memoized and the parent is already in cache from the walk.
    let parentName: string | undefined;
    if (ids.length >= 2) {
      const parent = await getCachedCategoryById(ids[ids.length - 2]);
      parentName = parent?.name?.[locale] || parent?.name?.en;
    }

    return buildCollectionHeading({
      locale,
      categoryName: category.name?.[locale] || category.name?.en,
      // The stored path, not the URL: it is the department ("women"/"men") that
      // decides whether the heading needs to say who the page is for.
      categoryPath: category.path || categoryPath,
      level: category.level,
      parentName,
      override: category.pageHeading?.[locale],
    });
  } catch (error) {
    console.error('Error resolving collection heading:', error);
    return buildCollectionHeading({ locale });
  }
}

// Generate metadata for collection pages
export async function generateMetadata({
  params,
  searchParams,
}: CollectionPageProps): Promise<Metadata> {
  const resolvedParams = await params;
  const resolvedSearchParams = await searchParams;
  const { lng, slug } = resolvedParams;
  const locale = lng as 'en' | 'he';

  // Parse page parameter for URL building
  let page = 1;
  if (typeof resolvedSearchParams.page === 'string') {
    const parsedPage = parseInt(resolvedSearchParams.page, 10);
    if (!isNaN(parsedPage) && parsedPage > 0 && Number.isInteger(parsedPage)) {
      page = parsedPage;
    }
  }

  // Build query string with page param
  const buildQueryString = (includePage: boolean) => {
    const params = new URLSearchParams();
    if (includePage && page > 1) {
      params.set('page', page.toString());
    }
    // Add other search params if needed (search, filters, etc.)
    if (typeof resolvedSearchParams.search === 'string') {
      params.set('search', resolvedSearchParams.search);
    }
    const queryString = params.toString();
    return queryString ? `?${queryString}` : '';
  };

  // Check for search query - if searching, use default collection metadata
  const searchQuery = typeof resolvedSearchParams.search === 'string'
    ? resolvedSearchParams.search.trim()
    : undefined;

  if (searchQuery) {
    // Internal search results are noindex, follow.
    //
    // `?search=` is an unbounded URL space in which every page carries the
    // same title and description and self-canonicalises - a duplicate-title
    // generator over infinitely many thin pages. robots.txt is the wrong tool
    // here (a blocked URL can still be indexed URL-only, and Google can never
    // read a noindex it is not allowed to crawl); the meta directive is the
    // right one. `follow` keeps the product links on the page passing value.
    //
    // No alternateLocales either: an hreflang cluster is only valid when every
    // member is indexable, and a Hebrew query string pointed at the English
    // page matches nothing anyway.
    const title = locale === 'he' ? 'חיפוש מוצרים' : 'Search Products';
    const description = locale === 'he'
      ? 'חפשו מוצרים באיכות גבוהה מבית סכו עור'
      : 'Search for high-quality products from SAKO-OR';

    return buildMetadata({
      title,
      description,
      url: `/${lng}/collection${buildQueryString(true)}`,
      locale,
      robots: 'noindex, follow',
    });
  }

  // Build category path from slug
  let categoryPath: string | undefined;
  if (slug && slug.length > 0) {
    categoryPath = slug.map(s => decodeURIComponent(s)).join('/');
  }

  // Get category information
  let categoryImage: string | undefined;
  let categorySeoTitle: string | undefined;
  // Authored copy only. An empty value here means "nobody wrote one", which is
  // answered below with a heading-specific fallback rather than with the one
  // site-wide sentence 20 Hebrew collection URLs used to share.
  let authoredDescription: string | undefined;

  const heading = await resolveCollectionHeading(categoryPath, locale, (category) => {
    // No cross-locale fallback on either field. Today every category that has
    // copy in one language has it in Hebrew, so `|| .en` never fires; the day a
    // category is written in English first, the composed heading below is a
    // better Hebrew title than an English one, and the fallback description is
    // a better Hebrew description than an English one.
    categorySeoTitle = category.seoTitle?.[locale];
    authoredDescription = category.seoDescription?.[locale] || category.description?.[locale];
    categoryImage = category.image;
  });

  // The root listing keeps its own hand-written copy; every category falls back
  // to one built from its heading, so the set stays unique and in-locale.
  const rootDescription = locale === 'he'
    ? 'גלה את כל המוצרים שלנו - נעליים, תיקים ואביזרי אופנה באיכות גבוהה'
    : 'Discover all our products - shoes, bags, and fashion accessories of the highest quality';
  const categoryDescription =
    authoredDescription?.trim() ||
    (categoryPath ? buildCollectionDescriptionFallback(heading, locale) : rootDescription);

  // Build base URL with category path
  const baseUrl = `/${lng}/collection${categoryPath ? `/${categoryPath}` : ''}`;
  
  // Build query string with page param
  const queryString = page > 1 ? `?page=${page}` : '';
  const url = `${baseUrl}${queryString}`;

  // The heading is the title's fallback, so the <title> Google is offered and
  // the H1 it reads say the same thing. It also replaces the old parent-prefix
  // concatenation, which produced "אקססוריז חגורות" — and produced it
  // identically for the women's and the men's belts pages, because a parent
  // name carries no audience and the heading does.
  const authoredTitle = cmsHtmlToPlainText(categorySeoTitle || '').trim();
  const baseTitle = authoredTitle || `${heading} | SAKO-OR`;

  // Page 2+ must say so in the title. Duplicate titles are otherwise not
  // allowed anywhere on the site, and a paginated series is the single
  // exception - but only when the page number is actually appended. Without
  // it, every page of a category ships byte-identical metadata.
  const pageSuffix = page > 1 ? (locale === 'he' ? ` – עמוד ${page}` : ` – Page ${page}`) : '';
  const title = pageSuffix ? `${authoredTitle || heading}${pageSuffix}` : baseTitle;
  const description = categoryDescription;

  // Build alternate locales with page param
  const alternateLocales = languages
    .filter(l => l !== locale)
    .map(altLng => ({
      locale: altLng,
      url: `/${altLng}/collection${categoryPath ? `/${categoryPath}` : ''}${queryString}`,
    }));

  // No rel="prev"/"next": Google stopped using them as an indexing signal in
  // 2019. The URLs used to be built here and then thrown away.

  return buildMetadata({
    title,
    description,
    url,
    image: categoryImage,
    type: 'website',
    locale,
    alternateLocales,
  });
}

export default async function CollectionSlugPage({
  params,
  searchParams,
}: CollectionPageProps) {
  const resolvedParams = await params;
  const resolvedSearchParams = await searchParams;

  const { lng, slug } = resolvedParams;

  // Check for search query parameter
  const searchQuery = typeof resolvedSearchParams.search === 'string'
    ? resolvedSearchParams.search.trim()
    : undefined;

  let products: any[] = [];
  let searchTotal = 0;
  let searchPage = 1;
  let searchHasMore = false;
  let categoryPath: string | undefined;
  let selectedCategory = "All Products";
  let selectedSubcategory: string | null = null;
  let collectionTotal = 0;
  let collectionPage = 1;
  let collectionHasMore = false;
  let collectionVariantItems: VariantItem[] | undefined = undefined;
  let collectionAvailableFilterOptions: { colors: string[]; sizes: string[] } | undefined = undefined;

  // Parse page parameter (used for both search and collection)
  let page = 1;
  if (typeof resolvedSearchParams.page === 'string') {
    const parsedPage = parseInt(resolvedSearchParams.page, 10);
    // Validate that parsing resulted in a valid positive integer
    if (!isNaN(parsedPage) && parsedPage > 0 && Number.isInteger(parsedPage)) {
      page = parsedPage;
    }
  }

  // If search query exists, call search function directly (avoids HTTP request and Vercel protection issues)
  if (searchQuery) {
    try {
      // Call search function directly instead of making HTTP request
      // This avoids Vercel Deployment Protection issues
      const searchData = await searchProducts(searchQuery, page, 24);
      products = searchData.items || [];
      searchTotal = searchData.total || 0;
      searchPage = searchData.page || 1;
      searchHasMore = (searchPage * 24) < searchTotal;
    } catch (error) {
      console.error('Error searching products:', error);
    }
  } else {
    // Build category path from slug
    if (slug && slug.length > 0) {
      categoryPath = slug.map(s => decodeURIComponent(s)).join('/');

      if (slug.length === 1) {
        // URL: /en/collection/women
        selectedCategory = decodeURIComponent(slug[0]);
      } else if (slug.length === 2) {
        // URL: /en/collection/women/shoes
        selectedCategory = decodeURIComponent(slug[0]);
        selectedSubcategory = decodeURIComponent(slug[1]);
      } else if (slug.length === 3) {
        // URL: /en/collection/women/shoes/boots
        selectedCategory = decodeURIComponent(slug[0]);
        selectedSubcategory = decodeURIComponent(slug[2]); // The deepest category
      } else {
        // For deeper paths, use the full path
        selectedCategory = categoryPath;
      }
    }

    // Fetch filtered products server-side with pagination.
    // For ?page=N (N >= 2), SSR pages 1..N so client hydration does not expand the grid.
    if (page >= 2) {
      const merged = await getCollectionProductsUpToPage(
        categoryPath,
        resolvedSearchParams,
        lng as "en" | "he",
        page
      );
      products = merged.products;
      collectionTotal = merged.total;
      collectionPage = merged.page;
      collectionHasMore = merged.hasMore;
      collectionVariantItems = merged.variantItems;
      collectionAvailableFilterOptions = merged.availableFilterOptions;
    } else {
      const collectionData = await getCollectionProducts(
        categoryPath,
        resolvedSearchParams,
        lng as "en" | "he"
      );
      products = collectionData.products;
      collectionTotal = collectionData.total || 0;
      collectionPage = collectionData.page || 1;
      collectionHasMore = collectionData.hasMore || false;
      collectionVariantItems = collectionData.variantItems;
      collectionAvailableFilterOptions = collectionData.availableFilterOptions;
    }
  }

  // Fetch categories for the client component (needed for breadcrumbs and other UI)
  const categories = await categoryService.getAllCategories();

  // Serialize Firestore timestamps before passing to client component
  const serializedProducts = products.map((product) => serializeValue(product));
  const serializedCategories = categories.map((category) => serializeValue(category));
  
  // Serialize variant items if available (for collection pages, not search)
  let serializedVariantItems = undefined;
  if (collectionVariantItems) {
    serializedVariantItems = collectionVariantItems.map((item) => ({
      product: serializeValue(item.product),
      variant: serializeValue(item.variant),
      variantKey: item.variantKey
    }));
  }

  // Pass initial filter values from server so client initial state matches (fixes hydration on static pages e.g. women/accessories/bags on mobile).
  const initialSort =
    typeof resolvedSearchParams.sort === "string" ? resolvedSearchParams.sort : "relevance";
  const initialMinPrice =
    typeof resolvedSearchParams.minPrice === "string" ? resolvedSearchParams.minPrice : undefined;
  const initialMaxPrice =
    typeof resolvedSearchParams.maxPrice === "string" ? resolvedSearchParams.maxPrice : undefined;

  const filterSearchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(resolvedSearchParams)) {
    if (key === "page" || key === "search") continue;
    if (typeof value === "string") filterSearchParams.set(key, value);
    else if (Array.isArray(value)) filterSearchParams.set(key, value.join(","));
  }
  const collectionFilterKey = buildCollectionFilterKey(filterSearchParams, {
    categoryPath: searchQuery ? undefined : categoryPath,
    searchQuery,
  });

  let categorySeoContentTitle: string | undefined;
  let categorySeoContentHtml: string | undefined;
  // Grid banners are merchandising, not search results: the same !searchQuery
  // guard that gates the SEO block keeps them off search and off any view that
  // did not resolve to a real category.
  let gridBanners: CollectionBanner[] = [];

  // The H1 is resolved here rather than in the client: it is the same string
  // generateMetadata puts in the <title>, it comes from the category's Firestore
  // name in the page's own language, and it has to be in the server-rendered
  // HTML for a crawler that never runs the component.
  const collectionHeading = searchQuery
    ? ''
    : await resolveCollectionHeading(categoryPath, lng as 'en' | 'he');

  if (!searchQuery && categoryPath) {
    try {
      const locale = lng as 'en' | 'he';
      const categoryIdsResult = await getCachedCategoryIdsFromPath(categoryPath, locale);
      if (categoryIdsResult?.categoryIds.length) {
        const targetId = categoryIdsResult.categoryIds[categoryIdsResult.categoryIds.length - 1];
        const targetCategory = await getCachedCategoryById(targetId);
        if (targetCategory) {
          // No cross-locale fallback: a Hebrew page must never render the
          // English guide, and vice versa. An empty slot renders no section,
          // which is the correct outcome until someone authors that language.
          categorySeoContentTitle = targetCategory.contentTitle?.[locale] || undefined;
          categorySeoContentHtml = targetCategory.seoContent?.[locale] || undefined;
        }
        gridBanners = await getCategoryGridBanners(targetId);
      }
    } catch (error) {
      console.error('Error fetching category SEO content:', error);
    }
  }

  return (
    <CollectionClient
      key={collectionFilterKey}
      initialProducts={serializedProducts}
      initialVariantItems={serializedVariantItems}
      initialAvailableFilterOptions={collectionAvailableFilterOptions}
      categories={serializedCategories}
      categoryPath={searchQuery ? undefined : categoryPath}
      selectedCategory={searchQuery ? "All Products" : selectedCategory}
      selectedSubcategory={searchQuery ? null : selectedSubcategory}
      collectionHeading={collectionHeading}
      lng={lng}
      searchQuery={searchQuery}
      searchTotal={searchQuery ? searchTotal : collectionTotal}
      searchPage={searchQuery ? searchPage : collectionPage}
      hasMore={searchQuery ? searchHasMore : collectionHasMore}
      initialSort={initialSort}
      initialMinPrice={initialMinPrice}
      initialMaxPrice={initialMaxPrice}
      categorySeoContentTitle={categorySeoContentTitle}
      categorySeoContentHtml={categorySeoContentHtml}
      gridBanners={gridBanners}
      initialPagesBootstrapped={!searchQuery && page >= 2}
    />
  );
}
