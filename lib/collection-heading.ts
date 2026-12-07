/**
 * The visible heading of a collection page, and the metadata derived from it.
 *
 * Every collection page used to render one hardcoded English string —
 * `Sako's {slug} Collection` — on both locales. On the Hebrew pages that put an
 * English H1 on a Hebrew page, and it is the strongest on-page signal Google
 * has for the title it generates, which is why Hebrew searches were coming back
 * with "Sako's Women Collection" sitelinks. The name below the first branch is
 * the editor's own text; the rest is a localized composition of the category's
 * Firestore name, never the URL slug.
 *
 * Shared by generateMetadata and the page body on purpose: the H1 a crawler
 * reads and the <title> it is offered are built from one string here, so they
 * cannot drift apart.
 */

export type CollectionLocale = 'en' | 'he'

/**
 * The two top-level departments that read as an audience rather than a product
 * type. A category under one of them is named for the thing ("מגפיים",
 * "Boots"), so the heading has to say who it is for; a category under any other
 * root ("מבצעים", "Discounts") already reads as a complete label and is left
 * alone.
 */
const DEPARTMENT_SUFFIX: Record<string, Record<CollectionLocale, string>> = {
  women: { he: 'לנשים', en: 'for Women' },
  men: { he: 'לגברים', en: 'for Men' },
}

/**
 * Words that already carry the audience. "נעלי נשים" must not become
 * "נעלי נשים לנשים" when an editor has named the category properly, so a name
 * that already says who it is for skips the suffix.
 */
const DEPARTMENT_WORDS: Record<string, string[]> = {
  women: ['נשים', 'women', "women's", 'womens'],
  men: ['גברים', 'men', "men's", 'mens'],
}

const ALL_PRODUCTS: Record<CollectionLocale, string> = {
  he: 'כל המוצרים',
  en: 'All Products',
}

export interface CollectionHeadingInput {
  locale: CollectionLocale
  /** Category name in the current locale, from Firestore. Absent on /collection. */
  categoryName?: string | null
  /** Firestore `path`, e.g. "women/shoes/boots". Its first segment is the department. */
  categoryPath?: string | null
  /** Firestore `level`: 0 = department, 1 = sub, 2 = sub-sub. */
  level?: number | null
  /** The parent category's name in this locale. Only used when it qualifies the child — see `parentQualifies`. */
  parentName?: string | null
  /** Editor-authored heading for this category and locale; wins outright. */
  override?: string | null
}

/** True when `name` already names the department, so the suffix would repeat it. */
function namesDepartment(name: string, department: string): boolean {
  const words = DEPARTMENT_WORDS[department]
  if (!words) return false
  const haystack = name.toLowerCase()
  return words.some((word) => haystack.includes(word))
}

/**
 * True when the parent qualifies the child rather than merely containing it.
 *
 * The signal is in the slugs the editors wrote: the outlet sub-tree names its
 * children `outlet-boots`, `outlet-bags`, `outlet-sneakers` — each one prefixed
 * with its parent's slug — while a product-type sub-tree names them plainly
 * (`shoes/boots`, `accessories/bags`). That prefix is the editors saying the
 * parent is part of what the page is, and it matters: nine outlet categories
 * carry exactly the same `name` as their full-price twin ("מגפיים" lives under
 * both `shoes` and `outlet`), so without the qualifier nine pairs of pages would
 * share one heading, and `shoes/moccasin` and `outlet/outlet-moccasin` would
 * share a <title> as well.
 */
function parentQualifies(segments: string[]): boolean {
  if (segments.length < 2) return false
  const parent = segments[segments.length - 2]
  const child = segments[segments.length - 1]
  return Boolean(parent) && child.startsWith(`${parent}-`)
}

/**
 * The H1 for a collection page.
 *
 * Returns the editor's `pageHeading` when one is set, and otherwise composes
 * the category's localized name:
 *
 *   /he/collection                            → כל המוצרים
 *   /he/collection/women                      → קולקציית נשים
 *   /he/collection/women/shoes                → נעליים לנשים
 *   /he/collection/women/shoes/boots          → מגפיים לנשים
 *   /he/collection/women/outlet/outlet-boots  → אאוטלט מגפיים לנשים
 *   /he/collection/discounts                  → מבצעים
 *   /en/collection/women                      → Women's Collection
 *   /en/collection/women/shoes/boots          → Boots for Women
 *
 * `pageHeading` remains the way to say something this cannot compose — the
 * suggested "נעלי נשים" for women/shoes, say, rather than "נעליים לנשים".
 */
export function buildCollectionHeading({
  locale,
  categoryName,
  categoryPath,
  level,
  parentName,
  override,
}: CollectionHeadingInput): string {
  const authored = override?.trim()
  if (authored) return authored

  const name = categoryName?.trim()
  if (!name) return ALL_PRODUCTS[locale]

  // Some English category names are stored lower-case ("boots", "discounts"),
  // which is fine in a nav row and wrong in an H1. Only the leading character,
  // and only on a composed heading: an authored one is left exactly as written,
  // and title-casing the rest would be rewriting the editor's words.
  const present = (heading: string) =>
    locale === 'en' ? heading.charAt(0).toUpperCase() + heading.slice(1) : heading

  const segments = (categoryPath || '').split('/').filter(Boolean)
  const department = segments[0]?.trim().toLowerCase() || ''
  const suffix = DEPARTMENT_SUFFIX[department]?.[locale]

  // Not a department tree ("מבצעים", "Discounts"): the name is already a
  // complete label and adding to it only makes it worse.
  if (!suffix) return present(name)

  // `level` is the stored depth; the path is the fallback for a category
  // document that predates it.
  const isDepartment = typeof level === 'number' ? level === 0 : segments.length <= 1

  // The department page itself: "נשים" on its own is an audience, not a page,
  // so it is the one case that takes a "collection" wrapper.
  if (isDepartment) {
    return present(locale === 'he' ? `קולקציית ${name}` : `${name}'s Collection`)
  }

  // "מגפיים" under the outlet branch is "אאוטלט מגפיים": without it, it is the
  // same page as the full-price one as far as a heading or a title can tell.
  const qualifier = parentName?.trim()
  const qualified =
    qualifier && parentQualifies(segments) && !name.toLowerCase().includes(qualifier.toLowerCase())
      ? `${qualifier} ${name}`
      : name

  if (namesDepartment(qualified, department)) return present(qualified)
  return present(`${qualified} ${suffix}`)
}

/**
 * The <title> for a collection page that has no authored `seoTitle`.
 *
 * Same string as the H1, which is both what Google asks for and what stops the
 * old parent-prefix concatenation from producing "אקססוריז חגורות" — and from
 * producing it identically for the women's and the men's belts pages, since the
 * parent prefix carried no audience. buildMetadata appends "| SAKO-OR".
 */
export function buildCollectionTitle(input: CollectionHeadingInput): string {
  return buildCollectionHeading(input)
}

/**
 * A last-resort meta description, used only where a category has neither
 * `seoDescription` nor `description` in this locale.
 *
 * The previous fallback was one site-wide sentence, which 20 of the 38 Hebrew
 * collection URLs shipped byte-identically. This is still boilerplate, but it
 * is boilerplate that names the page, so the set is no longer duplicate — and
 * it is written in the page's own language. Real copy from the CMS always wins.
 */
export function buildCollectionDescriptionFallback(
  heading: string,
  locale: CollectionLocale
): string {
  return locale === 'he'
    ? `${heading} מבית סכו עור – מבחר דגמים נבחרים מתוך הקולקציה המתחדשת. משלוחים מהירים לכל הארץ.`
    : `${heading} from SAKO-OR — a curated selection from our latest collection. Fast delivery across Israel.`
}
